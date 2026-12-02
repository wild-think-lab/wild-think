---
title: 第 11 章 · 服务网格：Istio 的用处与代价
module: 进阶篇
summary: 理清网格在加密、治理、路由与遥测上的作用，看懂代理注入与劫持，评估代价与不上网格的情形。
minutes: 50
---

## 一、先弄懂它是什么

把服务间通信想成写字楼里各部门找人办事：没有门禁时谁都能敲谁的门，线路出问题也查不到是谁绕了路。服务网格相当于在每层楼配一个接待台（sidecar 代理），部门间往来先经过接待台，由它统一验身份、控路线、记台账；楼里设一个调度中心（控制面）下发规则和证件。接待台越多，流程越规范，但每层都要养接待台的成本也越高。

一句话定义：服务网格把服务间的加密、重试超时、灰度路由和遥测从业务代码里抽出来，交给与应用同处的代理边车承担；控制面负责配置分发与证书签发。边界：网格不改造业务逻辑，不解决服务自身的慢查询与错误；它是通信层治理方案，不是上了就自动更安全的开关。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 服务网格 | 以代理边车治理服务间通信的一层基础设施，覆盖安全、流量与观测 |
| sidecar | 与业务容器同 Pod 的代理容器，接管进出该 Pod 的网络流量 |
| 控制面 | 集中管理规则、证书并下发给各代理的组件，Istio 中为 istiod |
| 数据面 | 实际转发流量的一组代理，Istio 中代理程序为 envoy |
| iptables 劫持 | 在节点或 Pod 内写防火墙规则，把进出流量转交给代理端口 |
| mTLS | 双向证书加密，通信双方互验身份，比共享令牌更难伪造 |
| PeerAuthentication | 网格里配置 mTLS 模式的资源，可设强制、宽松或关闭 |
| VirtualService | 定义路由规则的资源，按头、权重等把流量分到不同版本 |
| 灰度路由 | 按比例或按请求特征把一小部分流量导到新版本观察 |
| 遥测 | 每跳的指标、日志与链路追踪数据，用于看清服务间调用 |
| ambient | 无 sidecar 的节点级部署形态，用节点代理接管流量，资源更省 |
| NetworkPolicy | 集群原生网络策略，与网格代理可能叠加或互相影响 |

## 二、动手：看懂注入、劫持与规则落地

**Step 1｜先对照需求，判断是否真的需要网格**

为什么：网格收益集中在四类治理问题，先逐条核对诉求，避免为单一功能背上整套基础设施。

```bash
kubectl get deployments -n app
# 预期：列出现有服务；先数清服务数量与调用关系，再判断治理复杂度
kubectl get networkpolicy -n app
# 预期：看集群原生策略是否已覆盖部分访问控制需求
```

四类核心收益：服务间身份与加密（mTLS）；细粒度流量治理（重试、超时、熔断、灰度）；统一遥测（每跳指标与链路）；访问策略即代码（谁能调谁）。若诉求只是按比例灰度，Ingress 规则或发布工具通常已够；若没有跨团队信任与加密刚需，先不上网格。

偏差排查：列不出明确收益时，把问题写下来再选型，不要先装控制面再找用途。

**Step 2｜确认注入方式，看代理是否随 Pod 起来**

为什么：网格规则只对被注入 sidecar 的 Pod 生效；命名空间没开注入，装了控制面也不会有代理接管流量。

```bash
kubectl get namespace app --show-labels
# 预期：看到标签 istio-injection=enabled 才会自动注入 sidecar
kubectl get pods -n app -o wide
# 预期：每个 Pod 内除业务容器外还有 envoy 代理容器
istioctl proxy-status
# 预期：列出各代理与控制面的同步状态；缺失或过期说明代理未连上控制面
```

注入形态：sidecar 模式每个 Pod 加一个 envoy 容器，兼容性好但资源占用高；ambient 模式在节点级用代理接管，省资源，属于较新的部署形态。

偏差排查：Pod 里只有业务容器，先查命名空间注入标签；已有标签但新 Pod 没注入，重建 Pod 让注入生效。

**Step 3｜理解流量劫持：进出流量怎么走到代理**

为什么：不理解劫持机制，就无法判断规则为什么没生效，也说不清代理出问题时影响哪一段流量。

```bash
kubectl exec -n app deploy/order-api -c envoy -- netstat -lntp | grep 15001
# 预期：代理在 15001 端口监听出站流量
kubectl exec -n app deploy/order-api -c order-api -- iptables -t nat -L -n
# 预期：看到把出站、入站流量转交代理端口的 NAT 规则
```

劫持链路：Pod 内 iptables 规则把出站流量转给 envoy 的 15001 端口，代理按 VirtualService 等规则决定转发到哪个后端；入站流量同样先经代理再进业务容器。业务容器感知不到代理，但每一跳都多了一次转发。

偏差排查：规则不生效时先用 `istioctl analyze -n app` 看配置校验报错，再核对代理是否拿到了对应路由。

**Step 4｜配 mTLS 强制模式与按权重灰度**

为什么：身份加密与流量切分是网格最常用的两项能力，规则写成资源后由控制面下发到代理。

```yaml
# peer-auth.yaml
# security.istio.io 是 Istio 安全资源的 API 组，不是网址
apiVersion: security.istio.io/v1
kind: PeerAuthentication
metadata: { name: default, namespace: app }
spec:
  mtls: { mode: STRICT }
```

```yaml
# virtual-service.yaml
# networking.istio.io 是 Istio 路由资源的 API 组，不是网址
apiVersion: networking.istio.io/v1
kind: VirtualService
metadata: { name: order, namespace: app }
spec:
  hosts: ["order.example.com"]
  http:
  - route:
    - { destination: { host: order-v1, port: { number: 80 } }, weight: 90 }
    - { destination: { host: order-v2, port: { number: 80 } }, weight: 10 }
```

```bash
kubectl apply -f peer-auth.yaml
kubectl apply -f virtual-service.yaml
istioctl proxy-config route order-api-0 -n app
# 预期：代理路由表里能看到 v1、v2 两个目的地与权重
```

mTLS 模式：STRICT 强制双向证书；PERMISSIVE 允许明文，用于迁移期过渡；DISABLE 关闭。灰度按权重或请求头把少量流量导到新版本，观察指标与错误后再放大比例。

偏差排查：STRICT 后未注入网格的服务调用失败，是因为对方没有代理和证书；迁移期先用 PERMISSIVE，全部纳入后再切 STRICT。

**Step 5｜评估代价与退出条件**

为什么：网格的成本要在选型前算清，包括资源、延迟、运维与版本复杂度；同时要保留能摘掉网格的退路。

```bash
istioctl proxy-status
# 预期：代理全部同步；控制面不可用时证书续期与规则下发都会受影响
kubectl top pods -n app
# 预期：对比注入前后代理容器的 CPU 与内存占用，估算每 Pod 的额外开销
```

代价：每个 Pod 多一个代理，内存与 CPU 上涨，小集群尤其明显；多一跳代理增加延迟，日志与排障链路多一层；控制面版本升级、证书轮换、与 CNI 和 NetworkPolicy 的兼容都需要专人维护。退出条件要提前想好：规则可移除、业务不依赖网格专有接口，必要时能把流量切回直连。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 装了网格但 Pod 里没有代理容器 | 命名空间未开注入标签，或 Pod 未重建 | 查 namespace 的 istio-injection 标签；重建 Pod 后再看容器列表 |
| 代理与控制面状态过期 | 代理连不上 istiod，或证书与配置未同步 | `istioctl proxy-status`；查控制面 Pod 状态与网络 |
| STRICT 后部分调用被拒 | 对端未注入网格，没有证书参与 mTLS | 核对对端 Pod 是否有 sidecar；迁移期先用 PERMISSIVE |
| 灰度权重不生效 | VirtualService 目的地名或端口写错 | `istioctl proxy-config route` 看代理路由表与权重 |
| 调用延迟比直连高一段 | 多一跳代理转发，或代理资源不足 | 对比注入前后 top 与延迟基线；核对代理 CPU 内存 |
| 规则与 NetworkPolicy 互相打架 | 原生策略与网格劫持叠加，规则冲突 | 分别列出 NetworkPolicy 与网格规则，核对放行方向 |
| 只有部分服务在网格内 | 未注入服务走明文直连，mTLS 看似失效 | 列出各 Pod 注入状态；明确网格内边界与直连例外 |

## 四、五个坑

1. **为了做灰度发布就上网格**：按比例分流在 Ingress 规则或发布工具里通常就能完成。错了会怎样：为一个路由功能背上控制面、代理资源和整套运维复杂度，收益覆盖不了成本。先列清除灰度外是否还有加密、治理、遥测刚需，单一诉求用轻量方案。
2. **以为装上控制面规则就自动生效**：规则只下发给被注入 sidecar 的 Pod，命名空间没打注入标签，代理根本不存在。错了会怎样：排查半天路由不生效，实际流量从没经过代理。先确认注入标签与代理容器，再调 VirtualService。
3. **忽视 sidecar 的资源与延迟开销**：每个 Pod 多一个代理，长期运行的内存 CPU 与每跳延迟都要计入容量。错了会怎样：小集群被代理占走大量资源，接口延迟基线被抬高却归因给业务。选型前按 Pod 数量估算代理开销，压测对比注入前后延迟。
4. **半注入状态下以为 mTLS 全覆盖**：一部分服务有代理，另一部分仍是明文直连，跨边界调用不经过加密。错了会怎样：以为服务间已双向认证，实际未纳入的链路仍是明文。先盘点服务注入清单，迁移期用 PERMISSIVE 过渡，全部纳入后再切 STRICT。
5. **没规划证书轮换与控制面高可用**：证书由 istiod 签发续期，控制面单点故障会让续期中断、规则下发停滞。错了会怎样：控制面抖动后大面积 mTLS 失败，恢复时间被拉长。部署时规划控制面副本与监控，把证书到期、代理同步状态纳入告警。

## 五、检查清单

```text
[ ] 能说清网格在 mTLS、流量治理、灰度路由、遥测四类问题上各自解决什么
[ ] 会查命名空间注入标签与 Pod 内代理容器，用 proxy-status 确认代理同步
[ ] 能解释 iptables 劫持把流量转交代理端口的基本链路
[ ] 会写 PeerAuthentication 与按权重的 VirtualService 规则并核对代理路由表
[ ] 算过 sidecar 带来的 CPU、内存与每跳延迟开销
[ ] 能列出不该上网格的情形：服务少且通信简单、只需灰度、团队无运维能力、延迟预算极紧
[ ] 知道网格与 NetworkPolicy 叠加时要核对规则方向，避免互相拦截
[ ] 练习目录里保留 mTLS 与灰度两份规则副本，并写好摘除网格的退路步骤
```
