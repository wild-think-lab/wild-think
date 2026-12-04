---
title: Istio mTLS 与服务间认证：从"网格内互信"到"零信任"
description: Istio mTLS：认证策略三种模式与覆盖，出站 TLS 模式，证书轮换验证，迁移期明文窗口风险与收紧步骤。
date: 2025-02-02
tags: [服务网格,TLS,安全]
---

### 起因：网格内仍有明文访问或证书不被信任，认证策略落在哪层、由谁强制并不清楚

服务网格要做到零信任，前提是服务间流量默认加密并双向认证。mTLS 不会随 sidecar 自动生效：服务端是否强制校验证书、客户端是否发起 TLS、策略按命名空间还是工作负载覆盖，都要显式配置。不少团队配了认证策略却忽略客户端侧目标规则，服务端允许明文、客户端仍用 http，加密只做了一半。

### 网格内互信与 mTLS 在解决什么

传统内网默认信任所有接入机器，服务间只靠网络位置区分身份。mTLS 给每个工作负载颁发身份证书，调用方与被调方在握手时互相校验证书，连接建立前先完成认证。这样即使网络层面可达，没有合法身份的工作负载也无法建立连接。身份由网格根证书签发，sidecar 负责收发与轮换，业务代码一般不直接处理证书。

排查时先分清目标：是要开启加密、要强制双向认证，还是要允许老版本在过渡期同时接受明文和加密。三种目标对应不同策略，不能用一个全局开关解决全部问题。

### PeerAuthentication 的三种模式与层级覆盖

`PeerAuthentication` 管服务端是否对入站连接校验，常见模式有 `STRICT`、`PERMISSIVE` 和 `DISABLE`。`STRICT` 只接受 mTLS，明文连接被拒绝；`PERMISSIVE` 同时接受明文与 mTLS，用于迁移过渡；`DISABLE` 关闭该工作负载的入站认证。策略可绑定命名空间或具体工作负载，工作负载级配置覆盖命名空间级，命名空间级覆盖网格默认。

```yaml
apiVersion: security.istio.io/v1beta1
kind: PeerAuthentication
metadata:
  name: default
  namespace: order
spec:
  mtls:
    mode: STRICT
```

```yaml
apiVersion: security.istio.io/v1beta1
kind: PeerAuthentication
metadata:
  name: legacy-api
  namespace: order
spec:
  selector:
    matchLabels:
      app: legacy-api
  mtls:
    mode: PERMISSIVE
```

层级覆盖容易踩的坑是：命名空间设了 `STRICT`，某个未注入 sidecar 或老版本工作负载没被覆盖，单独实例仍走明文。调整策略时要先列出命名空间内所有工作负载的标签选择结果，确认规则命中范围。

### DestinationRule 客户端侧 tls.mode

`PeerAuthentication` 只约束入站，出站是否主动用 mTLS 由 `DestinationRule` 的 `tls.mode` 控制。客户端侧配 `ISTIO_MUTUAL` 时，sidecar 用网格身份证书发起双向 TLS；配 `DISABLE` 则走明文。只服务端强制、客户端不加密，握手仍可能退回明文，因此两端要成对配置。

```yaml
apiVersion: networking.istio.io/v1beta1
kind: DestinationRule
metadata:
  name: order-api
  namespace: order
spec:
  host: order-api.order.svc.cluster.local
  trafficPolicy:
    tls:
      mode: ISTIO_MUTUAL
```

同一主机上可能有多套目标规则，合并以最具体匹配为准。排查不通时分别确认：服务端策略是否允许该模式，客户端规则是否指向正确主机，服务名与命名空间是否一致。

### 证书轮换与 authn tls-check 验证

证书由 `istiod` 自动签发并周期性轮换，工作负载启动后从控制面获取身份证书，到期前自动续期。业务不需要手工维护证书文件，但要确认 sidecar 与 `istiod` 之间通信正常，证书发放不会因注入异常或配置错误而卡住。

验证某条服务间链路的认证状态，用网格命令行检查目标工作负载与策略是否匹配：

```bash
istioctl authn tls-check order-api.order.svc.cluster.local
```

输出会显示目标端口、认证模式与证书来源。若某条链路显示明文或不匹配，回到对应 `PeerAuthentication` 与 `DestinationRule` 核对层级和主机。轮换异常时先看 sidecar 日志里证书获取失败的原因，再检查控制面地址与网络连通性。

### 迁移期 PERMISSIVE 的窗口与风险

把存量服务逐步接入网格时，常先在命名空间用 `PERMISSIVE`：已注入的服务走 mTLS，未注入或不支持 TLS 的老服务仍走明文，避免一次性切断业务。这个阶段的风险是明文长期保留，策略看起来已开启，实际强制并未生效，安全基线被高估。

过渡窗口应设定明确清单：哪些工作负载还没注入、哪些客户端需要补目标规则、计划何时切到 `STRICT`。切换前先盘点明文链路数量与调用方，再逐个服务收紧。`PERMISSIVE` 状态下监控明文连接占比，占比降到零并稳定一段时间后，再全局改 `STRICT`。

### 常见认证问题的排查顺序

先确认工作负载是否都注入了 sidecar，未注入的实例不受策略约束。再核对 `PeerAuthentication` 命中的是命名空间还是具体工作负载，选择标签是否正确。接着检查客户端 `DestinationRule` 的 TLS 模式与主机名。最后用认证检查命令读出站链路的实际模式，结合 sidecar 日志判断是握手失败、证书不被信任还是策略拒绝。

| 现象 | 先查位置 | 典型原因 |
| --- | --- | --- |
| 明文连接仍能访问 | PeerAuthentication 模式 | 策略为 PERMISSIVE 或未命中目标工作负载 |
| 客户端握手失败 | DestinationRule 出站模式 | 未配 ISTIO_MUTUAL 或主机名写错 |
| 证书获取异常 | sidecar 与 istiod 通信 | 注入缺失、控制面地址不可达 |
| 切换 STRICT 后报错 | 未覆盖的老服务 | 存量实例仍依赖明文，未先完成迁移 |

网格外的入口与跨集群调用另有认证方式，本篇只覆盖网格内部服务间。未注入 sidecar 的工作负载不受策略约束，排查 mTLS 时第一件事是确认注入状态。策略层级调整后滚动生效，引用证书与身份的工作负载需要重新加载才能拿到新配置。

证书过期或轮换异常会表现为握手失败、调用偶发中断。检查 sidecar 日志里证书获取与到期记录，确认 istiod 可达。认证检查命令输出的模式与实际配置对照，不一致时回到策略与目标规则逐项核对，而不是直接放宽到 DISABLE。

服务端与客户端配置要成对核对：只改一端会导致握手退回或被拒。策略选择工作负载级还是命名空间级，取决于是否需要单独放宽个别老服务。变更前列出受影响的工作负载清单，切换后用认证检查命令逐条确认链路状态。

日常巡检可周期性核对认证模式与链路状态，确认迁移后明文占比为零。工作负载标签变更后复核策略选择是否仍命中。新增服务接入网格时默认纳入严格模式，有特殊需求再单独放宽。

配置变更后观察一段时间链路状态，确认没有回退到明文。

### 本章要点

- mTLS 双向认证由服务端 `PeerAuthentication` 与客户端 `DestinationRule` 两端配合，缺一端都不算完整加密。
- STRICT 只接受加密，PERMISSIVE 过渡期同时接受明文与加密，DISABLE 关闭入站认证；工作负载级覆盖命名空间级。
- 身份证书由 istiod 自动签发轮换，用 `istioctl authn tls-check` 逐链路核对实际认证模式。
- 迁移期要盘点明文链路与未注入实例，设定切 STRICT 的时间点，避免 PERMISSIVE 长期悬挂。
- 排查按注入状态、策略命中、出站规则、握手日志的顺序推进，先确认规则生效范围再看证书细节。
