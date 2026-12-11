---
title: 第 13 章 · Ingress 与 Gateway API 实战
module: 熟练篇
summary: 掌握多域名路径、TLS 与注解调优，看懂网关三层模型及 404、502 排查指向。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **集群**：有一个能用的集群（本地 kind / minikube，或云上托管 K8s），`kubectl get nodes` 能看到 `Ready`
- **kubectl**：已配置好 context，`kubectl config current-context` 有输出
- **前置章节**：[第 1 章](/wild-think/learn/kubernetes/01-what-is-kubernetes/) 已用 kind 起过集群

**还没有集群？** 两种方式：

- **本机（推荐练习）**：装 Docker 后 `kind create cluster --name lab`，5 分钟起一个。
- **云上**：用云厂商托管 K8s，把 kubeconfig 放到 `~/.kube/config`。

> 本章命令在 kind 单节点集群上验证；多节点集群的差异会在小节里注明。

## 一、先弄懂它是什么

把入口网关想成园区大门：外面的请求先到大门，按域名、路径、标签分到对应楼栋（后端服务）。Ingress 是第一代入口规则对象，靠注解扩展能力；Gateway API 是新一代标准，把网关实例、路由规则与流量切分拆成独立资源。本章站在演进视角看两者分工与迁移映射，对象基础用法另有章节。

一句话定义：本章讲 Ingress 注解能力边界（重写、限流、灰度）、IngressClass 隔离、Gateway API 三层模型与角色分工、Ingress 到 HTTPRoute 的映射，以及按 header 与权重的流量切分。不讲外部访问排查链路与 Service 对象基础。

### Ingress 与网关在链路中的位置

请求先到入口控制器（Nginx、Traefik、Envoy 等），控制器按规则把流量转给集群内 Service，再到 Pod。Ingress 规则描述"哪个域名路径转发到哪个 Service"，控制器才是跑数据面的组件。一个集群可并存多个控制器，各自接管不同 IngressClass；Ingress 对象本身不转发流量，只提供配置。规则不生效先查控制器是否在跑、规则是否绑对 class。

### Ingress 注解的能力边界

标准 Ingress 只规定 host/path/后端的基本模型，重写路径、限流、超时、灰度权重这些能力靠控制器特定注解实现。注解是厂商绑定的：Nginx 的注解换到 Traefik 不生效，不同控制器同名注解语义也可能不同。边界要认清：注解能做的是数据面策略调优，不能替代 Service 发现、健康检查与服务版本管理。把关键策略写进注解后要在对应控制器上验证，跨控制器迁移时注解需要重写。

### 多控制器并存与 IngressClass 隔离

多个入口控制器可并存，各自通过 IngressClass 声明接管哪类规则。Ingress 用 `ingressClassName` 绑定 class，未指定时落到默认 class。隔离意义：一套规则不被两个控制器同时解析，避免重复转发或策略冲突。新增控制器核对其注册的 class 名称；现有 Ingress 指向旧 class 时流量不会自动切走。排障先确认规则被哪个控制器监听，再看数据面策略。

### Gateway API 三层模型与角色分工

Gateway API 把入口拆成三层：`GatewayClass` 是网关类型模板，由平台团队提供；`Gateway` 是实际网关实例，监听端口与 TLS 归它管；`HTTPRoute` 是路由规则，把 host/path/header 映射到后端 Service。平台管 class 与 Gateway，业务管自己的 HTTPRoute，规则与实例解耦。一个 Gateway 可挂多条 HTTPRoute，一条 HTTPRoute 也可被多个 Gateway 引用。

### Ingress 到 HTTPRoute 的映射

Ingress 的 host/path 后端映射到 HTTPRoute 的 `hostnames` 与 `rules.matches`；注解里的重写、权重、超时对应 HTTPRoute 过滤器与流量拆分字段。TLS 证书在 Ingress 挂规则上，在 Gateway API 挂 Gateway 监听器上。迁移是把"控制器私有注解"翻译成"标准过滤器"；旧 Ingress 与新 HTTPRoute 过渡期可并存，按 class 与网关分别接管。

### 按 header 与权重的流量切分

流量切分两类：按请求特征（header、cookie、路径）定向特定版本，用于灰度与租户分流；按权重比例在多后端分配，用于金丝雀放量。HTTPRoute 的 `matches` 配 header 与路径条件，`backendRefs` 配权重列表。切分前确认后端版本可并存、健康检查覆盖新版本；权重按观察窗口逐步放大。header 路由依赖请求真实携带该头，反代要透传自定义头。

## 二、动手：配好多域名路由、TLS 与 Gateway API 规则

1. 配多域名 Ingress 与 TLS：

Ingress 按 host 分站点，TLS 证书挂在规则上，后端指向对应 Service。

```yaml
# ingress-site.yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: site
  annotations:
    nginx.ingress.kubernetes.io/rewrite-target: /
spec:
  ingressClassName: nginx
  tls:
  - hosts: [shop.example.com]
    secretName: shop-tls
  rules:
  - host: shop.example.com
    http:
      paths:
      - path: /api
        pathType: Prefix
        backend:
          service: { name: api, port: { number: 8080 } }
```

```bash
kubectl apply -f ingress-site.yaml
kubectl get ingress site
# 预期：ADDRESS 已分配；规则被对应 class 控制器监听
```

注解重写是控制器私有能力；换控制器要核对对应过滤器写法。

2. 核对注解能力边界与限流灰度：

确认重写、限流、灰度依赖具体控制器，不把厂商注解当成跨平台标准。

```text
# 注解对照（以 Nginx 控制器为例）：rewrite-target 重写、limit-rps 限流、灰度权重仅该控制器生效
```

```bash
kubectl describe ingress site
# 预期：注解被解析；不生效先确认控制器与 class
```

标准 Ingress 不保证注解跨控制器一致；关键策略在目标控制器验证。

3. 建 Gateway 与 HTTPRoute：

Gateway 管监听与 TLS，HTTPRoute 管 host/path 到后端的映射。

```yaml
# gateway.yaml
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata: { name: edge }
spec:
  gatewayClassName: nginx
  listeners:
  - name: http
    port: 80
    protocol: HTTP
    hostname: app.example.com
```

```yaml
# httproute.yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata: { name: api-route }
spec:
  parentRefs: [{ name: edge }]
  hostnames: [app.example.com]
  rules:
  - matches:
    - path: { type: Prefix, value: /api }
    backendRefs:
    - { name: api, port: 8080 }
```

```bash
kubectl apply -f gateway.yaml -f httproute.yaml
kubectl get gateway,httproute   # 预期：Gateway 分配地址，HTTPRoute 状态 Accepted
```

4. 按 header 与权重切分流量：

header 匹配定向版本，backendRefs 权重做金丝雀放量。

```yaml
# httproute-canary.yaml
spec:
  rules:
  - matches:
    - headers:
      - name: X-Version
        value: canary
    backendRefs:
    - { name: api-canary, port: 8080, weight: 10 }
    - { name: api-stable, port: 8080, weight: 90 }
```

```bash
kubectl apply -f httproute-canary.yaml
# 预期：带 X-Version: canary 走灰度，其余按 10/90 分配
```

权重按观察窗口逐步放大；新版本健康检查通过后再提高比例。

5. 排查 404 与 502 指向：

404 多为规则没匹配上 host/path，502 多为后端不健康或 Service 选不到 Pod。

```bash
kubectl describe httproute api-route
# 预期：规则匹配与后端引用状态；未 Accepted 查 parentRef 与 listener
kubectl get endpoints api
# 预期：后端有就绪 Pod；Endpoints 为空先查探针与标签
```

控制器日志看实际命中的路由；反代要透传灰度用的自定义 header。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Ingress 规则不转发 | 绑定了错误 class，或控制器未监听 | 核对 ingressClassName 与控制器注册的 class |
| 注解限流/重写不生效 | 注解属另一控制器，语义不通用 | 确认当前控制器支持该注解，查 describe Events |
| 多控制器重复解析规则 | IngressClass 隔离缺失 | 核对规则 class，避免两个控制器同时接管 |
| HTTPRoute 状态不 Accepted | parentRef 指向的 Gateway 不存在或不兼容 | describe HTTPRoute 看父引用与监听器状态 |
| 灰度流量没按比例走 | header 未透传，或权重后端名/端口错 | 查反代头透传与 backendRefs 后端选择 |
| 访问域名 404 | host/path 规则没匹配上 | 对照路由 hostnames 与 path 规则，看控制器命中日志 |
| 转发后 502 | Service 无就绪后端或后端不健康 | get endpoints，查后端探针与容器状态 |

## 四、五个坑

1. **把控制器私有注解当成标准能力**
   现象：换网关后注解失效，重写限流行为丢失。
   原因：注解与控制器绑定，跨平台不通用。
   怎么避免：认清注解边界，迁移时翻译成标准过滤器并在目标控制器验证。

2. **多控制器并存却不做 class 隔离**
   现象：规则被重复解析，流量出现冲突或双发。
   原因：未用 IngressClass 划分接管范围。
   怎么避免：每个控制器注册独立 class，规则显式绑定对应 class。

3. **Gateway 与 HTTPRoute 职责混写**
   现象：业务改动去动网关实例，平台与业务边界不清。
   原因：没按三层分工，监听 TLS 与路由规则放错对象。
   怎么避免：平台管 class 与 Gateway，业务只管自己的 HTTPRoute。

4. **灰度不看健康就放大权重**
   现象：新版本有问题，放量后错误率随比例上升。
   原因：跳过观察窗口，权重一次性拉高。
   怎么避免：先小比例观察新版本指标，健康后逐步提高权重。

5. **header 路由不透传自定义头**
   现象：按版本分流失效，灰度请求落到稳定版本。
   原因：反代或网关剥离了自定义请求头。
   怎么避免：核对反代头透传配置，确认灰度 header 到达后端与路由匹配层。

## 五、检查清单

```text
[ ] 说清 Ingress 规则对象与入口控制器数据面的分层关系
[ ] Ingress 绑定正确 ingressClassName，多控制器按 class 隔离
[ ] 认清重写、限流、灰度注解的控制器私有边界
[ ] 理解 GatewayClass、Gateway、HTTPRoute 三层与平台/业务分工
[ ] 旧 Ingress 与新 HTTPRoute 过渡期可并存，分别按 class/网关接管
[ ] TLS 证书在 Ingress 规则或 Gateway 监听器上正确挂载
[ ] HTTPRoute 规则覆盖 host、path 与必要的 header 匹配条件
[ ] 金丝雀 backendRefs 权重清晰，新版本健康检查通过再放量
[ ] 404 先查规则匹配，502 先查 Service Endpoints 与后端探针
[ ] 灰度自定义 header 在反代与网关链路中完整透传
```
