---
title: NetworkPolicy 与多租户隔离
module: 进阶篇
summary: 默认拒绝的前提、Pod 选择器与端口规则、DNS 例外、命名空间隔离，五个"策略写了却没生效"的原因。
minutes: 45
---

## 一、先弄懂它是什么

**K8s 的默认网络是"全通"的：同集群内任何 Pod 都能访问任何 Pod。NetworkPolicy 是给这张网加"允许清单"。**

```
默认：A → B 通，B → A 通，A → 外网 通
加了策略：只要某个 Pod 被任一策略选中，
        它未明确允许的方向就默认拒绝（白名单语义）
```

**这是最容易误解的一点**：策略不是"加规则"，而是"改变默认"。所以"加了默认拒绝后全断"，是正常现象——DNS 要单独放行。

### 谁在执行策略

```
K8s 自己不做网络执行，它只存对象
真正拦包的是 CNI：
  Calico → iptables/eBPF 规则
  Cilium → eBPF
  Flannel（默认）→ 不支持，策略被静默忽略
```

**判据**：策略写了没效果，第一步查 CNI，而不是查规则。

### 策略的四个零件

| 零件 | 作用 | 注意事项 |
| --- | --- | --- |
| podSelector | 选中"谁被约束" | 空 `{}` = 本命名空间所有 Pod |
| policyTypes | 约束 Ingress 还是 Egress | 只写 Ingress，出方向仍全通 |
| ingress/egress.from/to | 允许谁进来/出去 | namespaceSelector 与 podSelector 同条目是"与"，不同条目是"或" |
| ports | 允许的端口 | 不写端口 = 该来源所有端口 |

### 为什么 DNS 必须单独放行

```
Pod 解析服务名要走 CoreDNS（kube-system 的 UDP/TCP 53）
Egress 一拒绝，DNS 先挂 → 所有跨服务调用都超时
```

**这解释了"策略生效后全线 502/超时"** 的经典现象。

### 与 Service Mesh / 代理的关系

```
sidecar 代理劫持流量后，源 IP 变成代理的 IP
→ 按 ipBlock 写的策略失效
→ 网格内要用网格自己的授权（AuthorizationPolicy），不要混用两套
```

### 边界

```
能做：命名空间/标签级的网络隔离、最小端口
不能做：L7 内容过滤（那是网格/网关）、按用户身份授权、加密
```

### 前提：CNI 必须支持

```
Calico / Cilium：支持
Flannel（默认）：不支持 → 策略静默无效
```

```bash
kubectl get pods -n kube-system | grep -E "calico|cilium|flannel"
```

**"策略写了但流量照通"** 首先要确认 CNI。

### 默认拒绝（推荐起点）

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: default-deny, namespace: app }
spec:
  podSelector: {}
  policyTypes: [Ingress, Egress]
```

**注意**：Egress 全拒绝会连 DNS 都断，要单独放行。

### 放行 DNS

```yaml
  egress:
    - to:
        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: kube-system } }
      ports:
        - { protocol: UDP, port: 53 }
        - { protocol: TCP, port: 53 }
```

**"加了 default-deny 后全部超时"** → 基本是 DNS 没放行。

### 服务间放行

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: allow-from-gateway, namespace: app }
spec:
  podSelector: { matchLabels: { app: order } }
  policyTypes: [Ingress]
  ingress:
    - from:
        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: ingress-nginx } }
          podSelector: { matchLabels: { app.kubernetes.io/name: ingress-nginx } }
      ports:
        - { protocol: TCP, port: 8080 }
```

**要点**：`namespaceSelector` 与 `podSelector` 在同一个 `from` 项里是"与"关系；分两项是"或"。

### 多租户隔离

```
① 每团队一个 namespace
② 默认拒绝 + 只放行内部通信
③ 禁止跨 ns（除网关/监控）
④ 配合 ResourceQuota 与 RBAC
```

**判据**：租户 A 的 Pod 无法直连租户 B 的 Service。

### 出口限制（防数据外流）

```yaml
  egress:
    - to:
        - ipBlock: { cidr: 10.0.0.0/16 }
    - to:
        - ipBlock:
            cidr: 0.0.0.0/0
            except: ["169.254.169.254/32"]   # 禁元数据服务
```

**注意**：ipBlock 不适用于"服务名"，只对 IP 生效。

### 五个"策略没生效"

**① CNI 不支持**

```
策略被忽略（无报错）
```

**② 标签写错**

```
podSelector 匹配不到 Pod
```

**③ 只写 Ingress**

```
出方向完全放开
```

**④ 忘了 kube-system DNS**

```
全断
```

**⑤ 与 Service Mesh 叠加**

```
sidecar 劫持后源 IP 变了 → 策略按 IP 判断失效
```

### 验证方法

```bash
# 从 A Pod 测到 B Service
kubectl exec -n app deploy/client -- nc -zv order 8080
# 观察策略命中（Calico）
calicoctl get networkpolicy -n app -o yaml
```

**"凭感觉以为生效"** → 一定要正反两面测（该通的通、该断的断）。

### 检查清单

```
□ CNI 支持 NetworkPolicy
□ 每个 ns 有 default-deny
□ DNS 已放行
□ 服务间按标签放行（最小端口）
□ 有出口限制（防外流）
□ 与网格/代理的源 IP 关系已理清
□ 有正反两面测试用例
□ 策略有版本管理（Git）
□ 有策略变更评审
□ 有跨 ns 访问审计
```
