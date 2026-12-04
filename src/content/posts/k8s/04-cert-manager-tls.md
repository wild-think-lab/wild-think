---
title: cert-manager：让证书不再过期
description: 证书自动管理：签发者范围与两种挑战选择，续期窗口与密钥轮换，状态排错链路，内部 CA 与公网证书两套用法。
date: 2022-05-25
tags: [TLS,Kubernetes,安全]
---

### 起因：证书过期事故，本质是没人自动管续期

业务域名证书到期后访问报 TLS 错误，根因往往不是没申请证书，而是续期靠手工、忘了换。cert-manager 在集群内把签发、续期、Secret 维护自动化：声明想要的证书资源，控制器向签发者发起 ACME 或内部 CA 请求，到期前自动轮换。本篇讲清命名空间与集群级签发者区别、两种 ACME 挑战怎么选、证书与 Secret 的续期窗口，以及常见签发失败的排错路径。

### Issuer 与 ClusterIssuer：作用范围

Issuer 是命名空间级签发者，只在所在命名空间签发证书；ClusterIssuer 是集群级资源，可被各命名空间引用。业务多命名空间复用同一套 CA 或 ACME 账号时用 ClusterIssuer，不同团队隔离签发能力时用命名空间级 Issuer。两类资源都要就绪状态为 Ready 才能签发，配置错误时先看 Issuer 自身状态。

```yaml
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: letsencrypt-prod
spec:
  acme:
    email: ops@example.com
    server: https://acme-v02.api.letsencrypt.org/directory
    privateKeySecretRef:
      name: le-account-key
    solvers:
      - http01:
          ingress:
            class: nginx
```

Issuer 引用的账号密钥、CA 证书与密钥都存成 Secret，权限只给控制器读取。集群级 Issuer 的变更影响面更大，模板化前先在单命名空间验证。`kubectl get issuer,clusterissuer` 查看就绪状态与报错原因。签发者自身引用的 Secret 被删除或权限不足，会直接导致所有证书签发失败，属于优先检查项。

### ACME HTTP-01 与 DNS-01 挑战怎么选

ACME 签发要证明域名归你控制，两种挑战方式各有适用面。HTTP-01 在域名路径下放置验证文件，要求 80 端口可从公网经 Ingress 访问，适合公网 Web 服务；DNS-01 在域名解析里加 TXT 记录，适合没有公网入口的内部服务、通配符证书，以及 HTTP 入口不便开放的场景。DNS-01 依赖 DNS Provider 的 API 凭据，轮换与权限要管好。

```yaml
# DNS-01 solver 片段（以 Route53 为例）
solvers:
  - dns01:
      route53:
        region: cn-north-1
        accessKeyIDSecretRef:
          name: dns-credentials
          key: access-key
```

挑战失败常见原因：Ingress 路由没覆盖验证路径、防火墙拦截 80 端口、DNS 授权区域不对、Provider 凭据权限不足。切换挑战方式前确认域名解析与入口都可达。

| 挑战方式 | 适用场景 | 前置条件 |
| --- | --- | --- |
| HTTP-01 | 公网 Web 单域名 | Ingress 可被 ACME 访问 |
| DNS-01 | 通配符、内网服务 | DNS Provider API 凭据 |
| 内部 CA | 内网互通签发 | CA 证书与签发密钥 |
| 通配符证书 | 多子域名统一覆盖 | 必须走 DNS-01 挑战 |

### Certificate 与 Secret：续期窗口与轮换

Certificate 资源声明域名、密钥算法、有效期与目标 Secret；控制器签发后把证书链写入指定 Secret，到期前按 `renewBefore` 设定的窗口自动续期。续期不是到期当天才开始，通常提前 30 天左右触发；Secret 内证书轮换后，引用该 Secret 的网关或负载均衡需要重新加载才能拿到新证书。证书与私钥的生命周期跟着 Secret 走，不要手工改 Secret 内容，否则会被控制器覆盖。

```yaml
apiVersion: cert-manager.io/v1
kind: Certificate
metadata:
  name: example-tls
  namespace: app
spec:
  secretName: example-tls-secret
  issuerRef:
    name: letsencrypt-prod
    kind: ClusterIssuer
  dnsNames:
    - app.example.com
  renewBefore: 720h
```

续期失败会在 Certificate 状态里反映出原因；新证书签发成功后旧 Secret 更新，注意灰度滚动是否把新密钥分发到所有副本。通配符证书续期同样走 DNS-01，记录 TXT 清理由控制器按 Provider 完成。密钥算法与轮换策略在证书资源里固定，避免手工轮换后与控制器管理口径冲突。

证书轮换后注意引用同一 Secret 的多个工作负载：网关、Ingress、反向代理可能各自缓存了旧证书，需要滚动重启或触发重载才能加载新链。密钥算法与私钥留存位置在证书资源里固定，不要在 Secret 里手工补写字段，否则控制器下一次同步会覆盖。多域名证书核对 SAN 列表，遗漏域名会导致对应域名访问告警。

### 排错：状态、事件与命令定位

签发卡住时按三层排查：先看 Issuer/ClusterIssuer 是否 Ready，再看 Certificate 的状态条件与事件，最后看对应 ACME 订单与挑战记录。`cert-manager` 自带 CLI 状态命令查看证书详情，控制器日志打印挑战与交互过程。常见断点：Issuer 引用的 Secret 缺失、域名不在证书 DNS 列表里、Secret 已被占用且内容冲突、ACME 速率限制。

```bash
# 查看证书状态与事件
kubectl get certificate -n app
kubectl describe certificate example-tls -n app
# 查看签发订单与挑战
kubectl get order,challenge -n app
# cert-manager 状态视图
kubectl cert-manager status certificate example-tls -n app
```

排错时把时间线对齐：Certificate 报错指向 Order，Order 指向 Challenge，Challenge 再关联 Solver 与网络可达性。控制器日志单独过滤 `cert-manager` 与 `acme` 相关条目，区分是账号问题、挑战问题还是内部 CA 签发问题。速率限制触发后需要等待冷却，短期内反复申请会延长锁定，排错时不要连续重试签发。

证书续期窗口按证书有效期设定：有效期短的证书提前量相应缩短，临期窗口内留出签发与分发时间。续期失败的证书要有告警，避免到期后才发现。证书与私钥 Secret 权限收紧，只允许控制器与引用工作负载读取，不在仓库里留存私钥副本。

### 内部 CA 与 Let's Encrypt 两套用法

公网服务用 ACME 对接 Let's Encrypt，证书链由公网信任；内网服务不便走公网挑战时，用内部私有 CA：Issuer 配置 CA 根证书与签发密钥，签发的证书在内网客户端信任根后使用。两套体系不要混用：内部 CA 签发的证书公网客户端不信任，公网 ACME 证书也不适合当内部根。私有 CA 自身根证书要分发给内网机器与容器信任库，轮换根时规划过渡方案。内部 CA 签发有效期按内部信任策略设定，与公网 CA 的有效期限制互不影响。

### 本章要点

- 命名空间级 Issuer 与集群级 ClusterIssuer 按隔离与复用选择，签发前先确认 Issuer 处于 Ready。
- HTTP-01 靠公网 80 入口，DNS-01 靠 TXT 记录；通配符与内网服务优先 DNS-01，管好 Provider 凭据。
- Certificate 声明域名与 renewBefore，控制器自动续期并写 Secret，轮换后确认网关重新加载新证书。
- 排错沿 Certificate → Order → Challenge → Solver 链路定位，结合控制器日志区分账号、挑战与可达性问题。
- 内部 CA 与公网 ACME 两套体系分开使用，私有根证书分发到内网信任库，轮换预留过渡。
