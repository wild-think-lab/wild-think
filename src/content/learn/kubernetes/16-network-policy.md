---
title: 第 16 章 · NetworkPolicy 与多租户隔离（手把手）
module: 进阶篇
summary: 从"同集群里两个业务 Pod 能随便互访"讲起，先确认 CNI 是否支持策略，再逐条写默认拒绝、按标签放行、按命名空间隔离、按端口限流，最后用多租户场景做验证与排错。
minutes: 110
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；k8s 侧差异在 **CNI**：Calico/Cilium 支持 NetworkPolicy，Flannel 默认**不支持**。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| 集群 | 已就绪，**CNI 支持 NetworkPolicy** | Calico / Cilium / Antrea |
| kubectl | 可用 | 需要建 ns 与 policy |
| 测试镜像 | `busybox`、`nginx` | 用来验证连通性 |

```bash
kubectl get nodes
kubectl -n kube-system get pods | grep -Ei "calico|cilium|flannel|antrea"
# 预期：能看到 CNI 组件；若是 flannel，请先换 Calico，否则策略不生效
```

```bash
kubectl api-resources | grep -i networkpolicies
# 预期：networkpolicies networking.k8s.io/v1
```

**只是 API 存在不代表生效**：`kubectl get networkpolicy` 能建成功，但 Flannel 环境下流量照样通——这就是"策略写了没用"的最常见原因。

## 一、先弄懂：默认全通，策略是白名单

Kubernetes 网络模型默认是**所有 Pod 可互访**。NetworkPolicy 是**白名单**：

- 一旦某个 Pod 被**任一**策略选中（`podSelector` 命中），它对该方向的流量就变成"默认拒绝，只放行规则里写的"；
- 没被任何策略选中的 Pod，行为不变（全通）。

### 四个关键字段

| 字段 | 作用 |
| --- | --- |
| `podSelector` | 策略作用于**哪些 Pod**（空 `{}` = 本命名空间全部） |
| `policyTypes` | 管哪个方向：`Ingress`（入）、`Egress`（出） |
| `ingress.from` | 允许**谁**进来（podSelector / namespaceSelector / ipBlock） |
| `egress.to` | 允许**出去到哪** |

**`from` 里的 `podSelector` 与 `namespaceSelector` 写在同一个数组元素里是"与"，分开写是"或"**：

```yaml
# 与：只在 prod 命名空间里、且带 role=db 的 Pod
- from:
  - namespaceSelector: {matchLabels: {env: prod}}
    podSelector: {matchLabels: {role: db}}

# 或：prod 空间的所有 Pod，或者本空间 role=db 的 Pod
- from:
  - namespaceSelector: {matchLabels: {env: prod}}
  - podSelector: {matchLabels: {role: db}}
```

**这一条是 NetworkPolicy 最容易写错的地方。**

### 策略是"叠加放行"的

多条策略对同一 Pod 生效时，是**并集**（任一规则允许即允许），不存在"后写的覆盖前面的"。

## 二、动手 A：先造一个"全通"的环境

### 第 1 步：建两个命名空间与测试 Pod

```bash
kubectl create ns tenant-a
kubectl create ns tenant-b

kubectl -n tenant-a run web --image=nginx:1.27-alpine --labels app=web --port=80 --expose
kubectl -n tenant-a run client --image=busybox:1.36 --labels app=client -- sleep 3600
kubectl -n tenant-b run client --image=busybox:1.36 --labels app=client -- sleep 3600

kubectl -n tenant-a get pod,svc
# 预期：web Running、client Running、service/web 存在
```

### 第 2 步：确认"默认全通"

```bash
kubectl -n tenant-a exec client -- wget -qO- --timeout=3 http://web | head -3
# 预期：nginx 欢迎页 HTML

kubectl -n tenant-b exec client -- wget -qO- --timeout=3 http://web.tenant-a.svc.cluster.local | head -3
# 预期：也能访问（跨命名空间默认通）—— 这就是隐患
```

**记下这个"通"的结果**，后面每加一条策略都对比一次。

## 三、动手 B：逐条加策略

### 第 1 步：默认拒绝入站

```bash
cat > deny-all-ingress.yaml <<'EOF'
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny-ingress
  namespace: tenant-a
spec:
  podSelector: {}
  policyTypes: ["Ingress"]
EOF

kubectl apply -f deny-all-ingress.yaml
```

```bash
kubectl -n tenant-a exec client -- wget -qO- --timeout=3 http://web || echo "已拒绝"
# 预期：已拒绝（超时）

kubectl -n tenant-b exec client -- wget -qO- --timeout=3 http://web.tenant-a.svc.cluster.local || echo "已拒绝"
# 预期：已拒绝
```

**`podSelector: {}` 选中本命名空间所有 Pod**，所以连 client 自己的入站也被拒（但出站不受影响）。

### 第 2 步：只允许同命名空间的 client 访问 web

```bash
cat > allow-client.yaml <<'EOF'
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-client-to-web
  namespace: tenant-a
spec:
  podSelector:
    matchLabels:
      app: web
  policyTypes: ["Ingress"]
  ingress:
    - from:
        - podSelector:
            matchLabels:
              app: client
      ports:
        - protocol: TCP
          port: 80
EOF

kubectl apply -f allow-client.yaml
```

```bash
kubectl -n tenant-a exec client -- wget -qO- --timeout=3 http://web | head -2
# 预期：能访问（返回 HTML）

kubectl -n tenant-b exec client -- wget -qO- --timeout=3 http://web.tenant-a.svc.cluster.local || echo "跨空间仍拒绝"
# 预期：跨空间仍拒绝
```

**关键点：`podSelector` 单独写只匹配"本命名空间"的 Pod**，这是天然的租户隔离。

### 第 3 步：允许 ingress-controller 进来（按命名空间放行）

```bash
cat > allow-ingress-controller.yaml <<'EOF'
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-ingress-controller
  namespace: tenant-a
spec:
  podSelector:
    matchLabels:
      app: web
  policyTypes: ["Ingress"]
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: ingress-nginx
      ports:
        - protocol: TCP
          port: 80
EOF

kubectl apply -f allow-ingress-controller.yaml
```

**`kubernetes.io/metadata.name` 是 k8s 自动给每个 ns 打的标签**（1.21+），不用手工打标签就能按空间名匹配。

```bash
kubectl get ns ingress-nginx --show-labels
# 预期：能看到 kubernetes.io/metadata.name=ingress-nginx
```

### 第 4 步：加出站限制（DNS 必须放行）

```bash
cat > egress.yaml <<'EOF'
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: web-egress
  namespace: tenant-a
spec:
  podSelector:
    matchLabels:
      app: web
  policyTypes: ["Egress"]
  egress:
    - to:
        - namespaceSelector: {}
          podSelector:
            matchLabels:
              k8s-app: kube-dns
      ports:
        - protocol: UDP
          port: 53
        - protocol: TCP
          port: 53
    - to:
        - ipBlock:
            cidr: 10.0.0.0/8
      ports:
        - protocol: TCP
          port: 443
EOF

kubectl apply -f egress.yaml
```

**最常见的坑：加了 Egress 策略却忘了放行 DNS**，结果 Pod 里所有域名解析都超时，看起来像"网络全断"。

```bash
kubectl -n tenant-a exec web -- nslookup kubernetes.default 2>&1 | head -3
# 预期：能解析，说明 DNS 放行生效
```

### 第 5 步：验证端口粒度

```bash
kubectl -n tenant-a exec client -- wget -qO- --timeout=3 http://web:80 | head -1
# 预期：成功

kubectl -n tenant-a exec client -- sh -c 'nc -z -w2 web 81; echo rc=$?' 2>/dev/null || \
kubectl -n tenant-a exec client -- sh -c 'wget -qO- --timeout=3 http://web:81 || echo "端口 81 被拒"'
# 预期：端口 81 被拒
```

## 四、动手 C：多租户隔离的完整套路

### 第 1 步：租户模板（三件套）

```yaml
# tenant-template.yaml
apiVersion: v1
kind: Namespace
metadata:
  name: tenant-x
  labels:
    tenant: x
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny-all
  namespace: tenant-x
spec:
  podSelector: {}
  policyTypes: ["Ingress", "Egress"]
  egress:
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: kube-system
      ports:
        - protocol: UDP
          port: 53
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-same-tenant
  namespace: tenant-x
spec:
  podSelector: {}
  policyTypes: ["Ingress"]
  ingress:
    - from:
        - podSelector: {}
EOF

kubectl apply -f tenant-template.yaml
# 预期：namespace 与两条 policy created
```

**这套组合的效果**：租户内部自由通信，跨租户全拒，只放行 DNS。

### 第 2 步：验证隔离

```bash
kubectl -n tenant-b exec client -- wget -qO- --timeout=3 http://web.tenant-a.svc.cluster.local || echo "跨租户被拒"
# 预期：跨租户被拒

kubectl -n tenant-a exec client -- wget -qO- --timeout=3 http://web | head -1
# 预期：同租户正常
```

### 第 3 步：紧急放行与审计

```bash
# 临时放行某来源（记进变更单，事后删）
kubectl -n tenant-a get networkpolicy
kubectl -n tenant-a describe networkpolicy allow-client-to-web
# 预期：能看到 Allowing ingress traffic 的具体规则

# 删除某条策略立即生效
kubectl -n tenant-a delete networkpolicy web-egress
```

**排查"到底哪条策略挡了"**，用 describe 逐条看，或用 Cilium 的 `hubble observe --verdict DROPPED`。

```bash
# Calico 环境下看策略命中
kubectl -n kube-system exec -it ds/calico-node -- calico-node -felix-live 2>/dev/null | head -3 || true
```

### 第 4 步：把策略纳入版本管理

```bash
mkdir -p policies/tenant-a && cp deny-all-ingress.yaml allow-client.yaml allow-ingress-controller.yaml egress.yaml policies/tenant-a/
ls policies/tenant-a
# 预期：四个 yaml

# 差异检查（上线前）
kubectl diff -f policies/tenant-a/
```

**策略是安全边界，必须和代码一样走 Git 与评审**，不能只在集群里手改。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 策略建了但流量照通 | CNI 不支持（Flannel） | `kubectl -n kube-system get pods` |
| 加了策略后全断 | 默认拒绝 + 没放行 DNS/必要端口 | 先放行 53，再加业务端口 |
| 跨命名空间仍能访问 | `podSelector` 与 `namespaceSelector` 写在同一项 | 拆成两个数组元素 |
| 同命名空间访问不到 | `podSelector` 标签写错 | `kubectl get pod --show-labels` |
| Ingress 访问 502/超时 | 没放行 ingress-nginx 命名空间 | 加 `namespaceSelector` |
| 出站全断 | Egress 默认拒绝后未放行任何目标 | 补 `to` |
| 策略不生效但无报错 | 命名空间不一致 | `kubectl get netpol -A` |

## 六、五个坑

1. **在 Flannel 集群上写 NetworkPolicy**
   现象：YAML 建成功，但一点作用没有。
   怎么避免：先确认 CNI 支持（Calico/Cilium/Antrea）。

2. **忘了放行 DNS**
   现象：Pod 内一切域名解析超时。
   怎么避免：Egress 策略里永远加 53 端口的放行。

3. **`podSelector` 与 `namespaceSelector` 混写**
   现象：以为放行了整个空间，实际要求"空间标签 + Pod 标签"同时命中。
   怎么避免：明确"与"和"或"的写法差异。

4. **只加 Ingress 不管 Egress**
   现象：以为隔离了，实际内部 Pod 能任意外联。
   怎么避免：两个方向都建默认拒绝 + 白名单。

5. **策略不版本化**
   现象：谁改的、为什么改，无从追溯。
   怎么避免：Git 管理 + `kubectl diff` 评审。

## 七、本章要点与练习

**要点**

- NetworkPolicy 是白名单，被选中即"默认拒绝该方向"；
- 多条策略是并集，不是覆盖；
- `podSelector` 默认只匹配本命名空间，跨空间要 `namespaceSelector`；
- 同一数组元素内是"与"，分开是"或"；
- Egress 默认拒绝后必须放行 DNS。

**练习**

1. 确认你的 CNI 是否支持策略，用"加一条 deny-all 后是否真的不通"验证。
2. 建两个命名空间，实现"同空间通、跨空间不通"。
3. 给 web 加 Egress 策略，只放行 DNS 与 443，验证域名可解析但 HTTP 不通。
4. 放行 ingress-nginx 空间访问 web，通过 Ingress 验证。
5. 用 `kubectl describe networkpolicy` 读懂每条规则的匹配对象，写一份策略变更单。
