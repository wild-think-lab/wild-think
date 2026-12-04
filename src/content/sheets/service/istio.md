---
title: Istio 速查
summary: istioctl 检查注入与代理配置、排查顺序、路由样例与 mTLS 判读，附探针改写与流量捕获五个坑。
group: 中间件与服务
order: 1
tags: [Istio, 服务网格]
---

### 安装与基础命令

```bash
istioctl install --set profile=default -y     # 按默认 profile 安装到集群
istioctl verify-install                        # 校验安装状态与组件健康
istioctl analyze -n app                        # 静态分析命名空间内配置问题
kubectl get pods -n istio-system               # 看控制面组件是否就绪
kubectl get pods -n app                       # 看业务 Pod 是否带 istio 代理容器
```

```bash
istioctl proxy-status                          # 各 sidecar 与控制面的同步状态
kubectl get pod -l app=x -o jsonpath='{.items[*].spec.containers[*].name}'
```

判断有没有被注入侧车：上面 jsonpath 输出里除了业务容器，还应出现 `istio-proxy`；只有业务容器说明命名空间没开自动注入，或 Pod 缺 `sidecar.istio.io/inject: "true"` 注解。自动注入在 Pod 创建时才生效，新建命名空间后要先打注解、再重建 Pod，旧 Pod 不会被补注。

### 常用组合

```bash
# ① 排查请求 503：先看后端有没有健康端点，再顺着代理配置往下查
istioctl proxy-status
istioctl proxy-config endpoint <pod>.<ns>      # 后端健康实例列表
istioctl proxy-config cluster <pod>.<ns>
istioctl proxy-config route <pod>.<ns>

# ② 流量没按预期分流：核对路由匹配的 host、端口和路由目标
istioctl proxy-config route <pod>.<ns>
istioctl proxy-config listener <pod>.<ns>
kubectl get virtualservice -n app
kubectl get destinationrule -n app

# ③ mTLS 握手失败：检查两端是否要求一致
istioctl authn tls-check <pod>.<ns> <host>
kubectl get peerauthentication -n app
kubectl get requestauthentication -n app

# ④ 灰度发布：按权重把流量切到 v1/v2，subset 在 DR 里定义
kubectl apply -f vs-canary.yaml
istioctl proxy-config route <pod>.<ns> | grep v2
kubectl rollout restart deployment/app

# ⑤ 侧车资源吃紧：看代理 CPU/内存，再决定 requests/limits
kubectl top pod -n app | grep istio-proxy
kubectl get deploy/app -o jsonpath='{.spec.template.spec.containers[?(@.name=="istio-proxy")].resources}'
```

### 代理配置排查顺序

一条请求从进来到出去，代理内部依次经过监听、路由、集群、端点四层，排查也按这个顺序逐层定位：

```text
listener（这个端口有没有监听）
  → route（匹配到哪条路由规则、去哪组 subset）
    → cluster（对应哪个后端集群）
      → endpoint（后端有几个健康实例、各自地址）
```

```bash
istioctl proxy-config listener <pod>.<ns>
istioctl proxy-config route    <pod>.<ns>
istioctl proxy-config cluster <pod>.<ns>
istioctl proxy-config endpoint <pod>.<ns>
```

路由对不上看 listener 和 route；后端连不上看 cluster 和 endpoint；endpoint 为空往往是后端健康检查失败、标签选择器没匹配上，或服务端口名缺 `http` 前缀导致协议识别错误。

### 输出怎么读

`istioctl proxy-status` 里每行对应一个代理，`SYNCED` 表示与控制面配置同步完成；`STALE` 表示配置没同步上，先查控制面连通性和版本差异。缺少 sidecar 的 Pod 不会出现在这个列表里。

`authn tls-check` 输出几列关键状态：`STATUS` 为 `OK` 表示两端策略一致，`CONFLICT` 表示一端要求 mTLS、另一端没开；`SERVER` 和 `CLIENT` 分别标注 `istio-mtls` 或 `none`，哪一侧不匹配一眼可见。

| 现象 | 常见原因 |
| --- | --- |
| 503 UF | 无可用后端：endpoint 为空或健康检查失败 |
| 503 NR | 路由未匹配：host、端口或 subset 对不上 |
| 504 超时 | `timeout` 过小，或后端确实慢 |
| 连接重置 | mTLS 策略不一致，或协议探测失败 |
| 延迟突增 | 侧车 CPU 被限流，需要补 requests |

### 核心 CR 与样例

| 资源 | 作用 |
| --- | --- |
| VirtualService | 路由、重试、超时、灰度权重 |
| DestinationRule | 负载均衡、熔断、subset 定义 |
| Gateway | 入口流量网关（新版 API） |
| PeerAuthentication | 命名空间/工作负载 mTLS 模式 |
| RequestAuthentication | JWT 校验 |
| AuthorizationPolicy | 四层/七层授权 |

```yaml
apiVersion: networking.istio.io/v1
kind: VirtualService
metadata: { name: app }
spec:
  hosts: [app.example.com]
  gateways: [mesh]
  http:
  - match: [{ uri: { prefix: /api } }]
    route:
    - destination: { host: app, port: { number: 8080 } }
    timeout: 30s
    retries: { attempts: 3, perTryTimeout: 5s }
```

```yaml
apiVersion: networking.istio.io/v1
kind: DestinationRule
metadata: { name: app }
spec:
  host: app
  trafficPolicy:
    loadBalancer: { simple: LEAST_REQUEST }
    outlierDetection:
      consecutive5xxErrors: 5
      interval: 30s
      baseEjectionTime: 5m
```

灰度权重依赖 DestinationRule 里定义的 `subsets`，按 `version` 标签区分；只在 VS 里写 `subset: v2` 而 DR 没定义该子集，流量会路由失败。重试要配 `perTryTimeout`，否则一次大请求被反复重试会把后端打更忙。

### 五个坑

1. **探针失败没改写**：注入 sidecar 后，liveness/readiness 请求经过代理，旧探针路径或协议对不上会一直失败；必要时用 `rewriteAppHTTPProbe` 或在 Pod 注解里配置探针改写，不要只重启 Pod。
2. **命名空间开启注入后旧 Pod 不补注**：自动注入只在创建 Pod 时生效，改了命名空间标签或注解后必须重建工作负载，否则老 Pod 仍然没有代理。
3. **PeerAuthentication 模式不一致**：命名空间 `STRICT` 而个别工作负载仍是 `PERMISSIVE`，跨 workload 调用会握手冲突；用 `authn tls-check` 逐端核对两端模式。
4. **侧车没设资源请求**：大流量下代理被 CPU 限流，表现为整体延迟升高、连接排队；给 `istio-proxy` 配 `requests`，必要时调大 limit，不要只盯业务容器。
5. **权重切分缺 subset 或端口名不对**：灰度路由指向未定义的 subset，或 Service 端口名不是 `http`/`http-*` 导致协议识别错误，流量进不了预期后端；先核对 DR 子集和服务端口命名。
