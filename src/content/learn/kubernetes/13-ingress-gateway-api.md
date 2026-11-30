---
title: Ingress 与 Gateway API 实战
module: 熟练篇
summary: Ingress 的局限、nginx-ingress 与 traefik 的取舍、Gateway API 的模型、灰度与 TLS，五个"入口配好还是不通"的原因。
minutes: 50
---

## 一、先弄懂它是什么

**"入口"要解决的问题只有一个：让集群外的请求，按域名和路径找到集群里的某个 Service。**

三种做法，层次不同：

| 做法 | 怎么暴露 | 能力 | 代价 |
| --- | --- | --- | --- |
| NodePort | 每个节点开一个高端口 | 只有端口转发 | 端口零散、无域名、无 TLS |
| Service（LoadBalancer） | 云厂商给一个 LB IP | 一个服务一个 IP | 每个服务都要 IP/证书，贵 |
| Ingress / Gateway | 一个 IP + 域名 + 路径规则 | 多域名、TLS、路径路由 | 需要入口控制器 |

**判据**：对外只暴露 80/443、要按域名分流 → 用 Ingress；只用内网临时端口 → NodePort 就够。

### 核心原理：Ingress 只是一份"声明"

```
你写 Ingress 资源（声明式）
      ↓ 监听
入口控制器（nginx-ingress / traefik / envoy）读取它
      ↓ 生成
控制器自己的配置（nginx.conf / 路由表）
      ↓ 生效
外部流量 → 控制器 Pod（hostPort 80/443 或云 LB）→ Service → Pod
```

**这就是"配好了却 404"的根源**：真正干活的是控制器，Ingress 写错、控制器没认领（class 不对）、后端 Service 没 Endpoints，三者任一断链都不通。

### 关键概念

| 概念 | 含义 | 容易搞错 |
| --- | --- | --- |
| IngressClass | 由哪个控制器处理 | 集群可能有多个，必须显式指定 |
| host / path / pathType | 路由规则 | `Exact` 与 `Prefix` 匹配行为不同 |
| backend | 目标 Service + 端口 | 端口要写 Service 的 port，不是容器端口 |
| TLS Secret | 证书与私钥 | 必须与 Ingress 同命名空间 |
| annotations | 控制器私有扩展（限流/重写/超时） | 换控制器就失效，不可移植 |

### 为什么还要 Gateway API

```
① 角色分离：GatewayClass（厂商）→ Gateway（集群运维）→ HTTPRoute（应用开发者）
② 表达力：权重灰度、header/method 匹配、跨命名空间引用，不再靠注解
③ 可移植：核心语义标准化，注解只用于厂商扩展
```

**判据**：需要按 header 灰度、按权重切流、多团队分权 → Gateway API；只要域名+路径 → Ingress 够用。

### 边界

```
Ingress/Gateway 只管 HTTP(S)
TCP/UDP 需要额外资源（如 nginx-ingress 的 TCP 服务、Gateway 的 TCPRoute）
它不做：服务发现（那是 Service/DNS 的事）、业务鉴权（除非用 ext-auth）
```

### Ingress 解决什么

```
外部流量 → 入口控制器 → Service → Pod
（一个 IP + 域名 + 路径路由）
```

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: app
  annotations:
    nginx.ingress.kubernetes.io/ssl-redirect: "true"
spec:
  ingressClassName: nginx
  tls:
    - hosts: [app.example.com]
      secretName: app-tls
  rules:
    - host: app.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service: { name: app, port: { number: 80 } }
```

**要点**：必须有 `ingressClassName`（新版集群默认类可能为空）。

### Ingress 的局限

```
① 只有 HTTP 语义（TCP/UDP 要额外 CRD）
② 路由能力弱（无权重、无 header 匹配、无流量切分）
③ 注解各家不一（可移植性差）
```

**"要在入口做灰度 5%"** → Ingress 注解能做，但很脆；Gateway API 更规范。

### Gateway API 三个角色

```
GatewayClass：控制器类型（nginx/traefik/istio）
Gateway：具体入口（监听端口、TLS）
HTTPRoute：路由规则（host/path/header/权重）
```

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata: { name: app }
spec:
  parentRefs: [{ name: main-gateway }]
  hostnames: ["app.example.com"]
  rules:
    - matches:
        - path: { type: PathPrefix, value: / }
      backendRefs:
        - name: app-v1
          port: 80
          weight: 90
        - name: app-v2
          port: 80
          weight: 10
```

**灰度 10%** 就是权重的事，不用靠注解。

### TLS

```bash
kubectl create secret tls app-tls --cert=tls.crt --key=tls.key
# 或 cert-manager 自动签发
```

```yaml
apiVersion: cert-manager.io/v1
kind: Certificate
metadata: { name: app }
spec:
  secretName: app-tls
  dnsNames: ["app.example.com"]
  issuerRef: { name: letsencrypt, kind: ClusterIssuer }
```

**"证书过期没人知道"** → 加 `CertificateExpired` 告警。

### 五个"入口配好还是不通"

**① 没有 ingressClassName**

```
Ingress 存在但无人认领（ADDRESS 为空）
```

**② Service 的 targetPort 错**

```
Service 指向 8080，容器监听 80
```

**③ pathType 写错**

```
Exact 匹配 / 但实际请求 /api → 404
```

**④ 控制器没监听对应地址**

```
LoadBalancer 类型未分配外部 IP（裸机集群）
```

**⑤ TLS Secret 命名空间不对**

```
Ingress 在同 ns，Secret 在别处
```

### 排查命令

```bash
kubectl get ingress -A
kubectl describe ingress app
kubectl get svc app -o wide
kubectl get endpoints app       # 为空 = 选择器不匹配
kubectl logs -n ingress-nginx deploy/ingress-nginx-controller | tail -50
```

**`Endpoints` 为空**是最常见的"入口通但后端没有"。

### 检查清单

```
□ 明确 ingressClassName
□ 后端 Service endpoints 非空
□ pathType 与业务路径一致
□ TLS Secret 在同命名空间
□ 证书自动续期 + 到期告警
□ 有请求日志（入口层）
□ 限流/超时在入口配置
□ 灰度用权重/header（Gateway API）
□ 有 TCP/UDP 需求时的独立方案
□ 入口自身高可用（多副本）
```
