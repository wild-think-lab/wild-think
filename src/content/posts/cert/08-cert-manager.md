---
title: cert-manager：K8s 里证书全自动续期的正确姿势
description: 四类证书 CRD，HTTP-01 与 DNS-01 取舍，证书字段与自动续期，校验卡住排查和过期告警。
date: 2025-09-28
tags: [Kubernetes,TLS,安全]
---

### 起因：手工续期证书总有一次会忘

集群证书靠人工申请续期，到期没人处理就会全站 HTTPS 报错。cert-manager 把申请、校验、签发、续期做成 K8s 资源：声明域名与签发者，控制器自动完成 ACME 挑战并把证书写进 Secret，到期前自动轮换。本文讲四类核心 CRD、两种校验方式适用场景、证书关键字段、challenge 排查链与过期告警；入口接入证书在 Ingress 专文展开。

### 四类 CRD：Issuer、ClusterIssuer、Certificate、Order

cert-manager 的对象分签发者与证书两类。`Issuer` 作用范围限单个命名空间，适合团队内部隔离；`ClusterIssuer` 全集群可用，平台统一签发公共证书时用它。`Certificate` 是证书声明：描述要哪些域名、写入哪个 Secret、引用哪个签发者，控制器据此创建申请。`Order` 是 ACME 流程中的订单对象，记录一次申请的挑战进展；再往下还有 `Challenge` 完成具体校验。排查时沿 Certificate → Order → Challenge 逐层看状态。

```yaml
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: letsencrypt-prod
spec:
  acme:
    server: https://acme-v02.api.letsencrypt.org/directory
    email: ops@example.com
    privateKeySecretRef:
      name: letsencrypt-account-key
    solvers:
    - http01:
        ingress:
          ingressClassName: nginx
```

### HTTP-01 与 DNS-01 的适用场景

ACME 校验回答"你是否控制这个域名"。HTTP-01 在 `/.well-known/acme-challenge/` 路径下放校验文件，靠公网 80 端口可达完成验证，适合有公网入口的单域名；前提是 Ingress 能把该路径路由到 cert-manager 临时服务，且没被应用路由拦截。DNS-01 在域名解析里加一条 TXT 记录，适合泛域名、内网域名或没有公网 HTTP 入口的场景；需要 DNS 提供商 API 凭证或 webhook，记录要等 TTL 生效后才能通过。TLS-ALPN-01 走 443 特殊握手，使用面较窄。

| 校验方式 | 验证原理与适用 | 主要约束 |
| --- | --- | --- |
| HTTP-01 | 公网访问挑战路径取文件，普通公网域名 | 80 可达，路径不被后端拦截 |
| DNS-01 | 写入 TXT 记录验权属，泛域名/内网/无公网端口 | DNS API 权限，等记录生效 |
| TLS-ALPN-01 | 443 特殊握手校验，受限网络补充 | 支持的客户端与环境有限 |
| ACME staging | 测试环境验证签发流程 | 证书浏览器不信任，不用于生产 |

### Certificate 字段：secretName、dnsNames、renewBefore

`Certificate` 声明里三个字段最关键。`secretName` 是证书与私钥写入的 Secret 名称，Ingress 或应用引用这个 Secret；`dnsNames` 列出覆盖域名，可含多个名字，泛域名以 `*.example.com` 表示；`renewBefore` 定义到期前多久开始续期，默认按证书有效期前 1/3 计算，90 天证书约提前 30 天，可按业务调整。签发者通过 `issuerRef` 引用，写明 name 与 kind（Issuer 或 ClusterIssuer）。续期时 Secret 内容被刷新，Ingress 控制器通常会监听 Secret 变化并重载；以卷挂载证书的 Pod，文件虽更新但进程不一定重读，需要支持重载或滚动重启。证书私钥与签发账号密钥都存在对应 Secret 中，按 RBAC 限制可读取这些 Secret 的账号。

```yaml
apiVersion: cert-manager.io/v1
kind: Certificate
metadata:
  name: app-tls
  namespace: prod
spec:
  secretName: app-tls
  dnsNames:
  - app.example.com
  renewBefore: 720h
  issuerRef:
    name: letsencrypt-prod
    kind: ClusterIssuer
```

### challenge 卡住：按顺序定位 DNS、Ingress 与限流

证书一直 NotReady 时，先用 `kubectl cert-manager status certificate` 或 describe 看 Certificate 的 Conditions，再向下看 Order 与 Challenge。HTTP-01 卡住常见三类：Ingress 不通（80 端口被防火墙挡、路由没匹配、IngressClass 不对）、挑战路径被应用后端接管、临时 Pod 没起来。DNS-01 卡住多为 DNS API 权限不足、凭证 Secret 键名不对，或 TXT 记录还没 across 全球生效，需等 TTL 再重试。另有 ACME 速率限制：同一域名每周签发次数有上限，反复失败会被限流，测试应先接 staging endpoint，不要把生产额度耗尽。

```bash
kubectl -n prod get certificate app-tls
kubectl -n prod describe certificate app-tls
kubectl -n prod get order
kubectl -n prod get challenge
kubectl -n prod describe challenge <name>
```

排查要点：Challenge 的状态事件会写明是等待 DNS 传播、连接被拒还是校验返回非法内容；对照对应 Solver 配置的 ingress 类、DNS 凭证与网络策略。webhook 或 cainjector Pod 异常时，签发流程也会停滞，先确认 cert-manager 自身组件 Running。

### 过期告警与监控

自动续期不等于不用监控：要为证书剩余有效期设告警，例如剩余少于 14 天即通知值班。监控可基于 Certificate 状态字段或读取 Secret 证书的有效期，覆盖所有命名空间；同时关注续期失败事件、Order 反复重试与 ACME 限流。staging 签发的证书浏览器不信任，只用于流程验证；生产切回 prod endpoint 前确认挑战链路在 staging 已跑通。内部 CA 场景则自建根证书并通过 ca 签发者下发，客户端需信任该内部根。

### 落地检查清单

平台侧用 ClusterIssuer 统一签发，团队隔离用 Issuer；普通公网域名优先 HTTP-01，泛域名与内网用 DNS-01；Certificate 写清 secretName、dnsNames 与 renewBefore，issuerRef 指向正确签发者。排障沿 Certificate → Order → Challenge 递进，分别核对 Ingress 连通、路径放行、DNS 传播与 API 权限；测试用 staging 避免触发生产限流。监控证书剩余天数、续期失败与组件健康，续期后确认引用方会重载证书，避免 Secret 已更新而进程仍用旧证书。

### 本章要点

- Issuer 限命名空间、ClusterIssuer 全集群，Certificate 声明证书，Order/Challenge 记录 ACME 流程。
- HTTP-01 靠公网 80 挑战路径，DNS-01 靠 TXT 记录，泛域名与内网选 DNS-01。
- secretName 定证书 Secret，dnsNames 列域名，renewBefore 控制提前续期，issuerRef 绑定签发者。
- challenge 卡住按 Ingress 连通、路径拦截、DNS 生效、凭证权限与限流逐项排查。
- 测试走 staging 避免耗尽生产额度，组件异常先查 cert-manager Pod 状态。
- 监控证书剩余天数与续期失败，确认引用方在 Secret 更新后重载证书。
