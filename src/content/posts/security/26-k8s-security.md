---
title: K8s 安全加固：从 RBAC 到运行时
description: K8s 安全加固：最小权限授权与核查、服务账号挂载关闭、准入级别、网络策略默认拒绝、密钥静态加密。
date: 2025-05-30
tags: [Kubernetes,安全,加固]
---

### 起因：集群看着规范，一查发现默认账号权限过大、令牌到处挂载

业务集群命名空间、副本数都规范，安全核查却发现多个工作负载挂着默认服务账号、令牌挂载未关；RBAC 带通配权限，网络策略默认放行，Secret 只存 etcd。这类"看着安全实则宽松"的问题，根源是加固只做部署规范，没落到授权、挂载、准入、网络和密钥层面。K8s 加固按最小权限逐项收口：RBAC 限权并核查可做操作，收紧账号挂载，准入约束工作负载，网络默认拒绝，密钥静态加密。

### RBAC 最小权限与权限核查

RBAC 通过 Role/RoleBinding、ClusterRole/ClusterRoleBinding 给账号授权。最小权限原则：只授予完成业务所需的资源与动作，不用 `verbs: ["*"]` 和资源通配；按命名空间隔离角色，避免默认绑定 cluster-admin。授权后要实际核查账号能做什么，而不是只看角色定义。

```bash
# 核查某账号在指定命名空间可执行的操作
kubectl auth can-i --list --as=system:serviceaccount:<ns>:<sa> -n <ns>

# 查看绑定到某服务账号的角色
kubectl get rolebinding -n <ns> -o wide
kubectl get clusterrolebinding -o wide

# 检查是否存在过宽的通配授权
kubectl get clusterrole -o json | grep -A3 '\*'
```

判读要点：`can-i` 列出的权限里出现 delete、secrets、exec 等高危动作要复核；角色绑定到 cluster-admin 或通配资源是典型过权。服务账号按用途分别创建，不用默认账号承载所有工作负载；权限定期复核，业务下线后及时回收角色与绑定。RBAC 是准入第一道关，过宽的授权会让后续容器突破直接扩大成集群风险。

### ServiceAccount 令牌挂载与关闭

每个 Pod 默认挂载命名空间默认服务账号的令牌，即使应用不需要访问 API。不必要的令牌挂载会扩大攻击面：容器被攻破后可凭令牌调用集群 API。不需要 API 访问的工作负载应关闭自动挂载，专用账号按最小权限授权。

```yaml
# Deployment 中关闭默认令牌自动挂载
apiVersion: apps/v1
kind: Deployment
spec:
  template:
    spec:
      serviceAccountName: app-sa
      automountServiceAccountToken: false
```

```bash
# 查看 Pod 内是否挂载了令牌目录
kubectl exec <pod> -- ls /var/run/secrets/kubernetes.io/serviceaccount

# 核查服务账号是否被过多工作负载共用
kubectl get sa -n <ns>
```

判读要点：应用确需调 API 时用专用 ServiceAccount 配最小 Role；不需要时 `automountServiceAccountToken: false` 卸载令牌。令牌不要写进镜像或提交到代码库；挂载进 Pod 的令牌有效期与权限纳入定期核查。共用默认账号会让一个 workload 被攻破后影响其他负载，按用途拆分账号是基本收口。

### PSA 准入级别

Pod Security Admission（PSA）在准入阶段约束 Pod 安全配置，分三个级别：privileged（特权，不限制）、baseline（基础，禁止已知高危配置）、restricted（严格，贴近 Pod 安全标准）。按命名空间或工作负载设定级别，高危部署在准入时就被拦截。

| PSA 级别 | 约束取向 | 适用场景 |
| --- | --- | --- |
| privileged | 不限制，允许特权配置 | 极少数系统级特权负载 |
| baseline | 禁止已知高危：特权、宿主命名空间、危险能力 | 一般业务工作负载 |
| restricted | 严格收窄：非 root、禁止特权与危险能力 | 高安全要求业务 |
| 未配置准入 | 无约束，默认放行危险配置 | 不推荐，应尽快补齐级别 |

落地方式：在命名空间打 PSA 标签设定 enforce 级别；新业务默认 baseline 起步，敏感业务上 restricted。特权容器、宿主 PID/网络/命名空间、挂载宿主目录这类配置在严格级别下被拒。准入策略和 RBAC 配合：准入拦住危险配置，RBAC 限制后续可调用的 API。

### 网络策略与 Secret 加密

网络层面默认应拒绝跨 Pod 流量，再按需放行。NetworkPolicy 选择器匹配 Pod，默认策略先 deny-all，只开放必要的入站出站规则；没有策略匹配的 Pod 之间默认互通，显式拒绝要配策略。Secret 里的密钥不能明文裸存，etcd 静态加密开启后，落盘的密钥被加密存储。

```yaml
# 默认拒绝所有入站流量的 NetworkPolicy 示例
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny-ingress
  namespace: <ns>
spec:
  podSelector: {}
  policyTypes:
    - Ingress
```

```bash
# 查看命名空间已有的网络策略
kubectl get networkpolicy -n <ns>

# 确认 Secret 是否被不当引用或明文透出
kubectl get secret -n <ns>
```

判读要点：业务 Pod 之间无隔离、全互通，是网络层最大隐患；按服务依赖放行入站规则，数据库与缓存只允许后端访问。Secret 开启静态加密，密钥轮换与访问权限纳入管理；避免把敏感配置写进环境变量明文透出。集群安全是多层叠加：RBAC 限权、账号卸载令牌、准入拦危险配置、网络默认拒绝、密钥加密存储，任一层缺失都会留下突破口。

加固要做定期复核而非一次到位：角色与绑定随业务变更清理，不用的服务账号删除；准入级别按工作负载复盘是否过松；网络策略随服务依赖调整，避免长期全互通；Secret 轮换周期与引用权限纳入审计。排查"看着安全"的集群，从授权范围、令牌挂载、准入配置、网络互通和密钥加密五项逐项核查，过宽的授权和默认放行往往就是突破口。容器一旦被突破，集群内权限与网络隔离决定横向扩散范围，因此收口要在工作负载上线前完成，而不是出事后补救。

RBAC 核查要落到实际可执行动作：`kubectl auth can-i --list` 列出的权限里出现 delete、secrets、exec、port-forward 等高危项要逐条复核；集群角色绑定到 cluster-admin 或通配资源是典型过权。服务账号按用途拆分，应用确需调 API 才配专用最小角色，不需要则关闭令牌自动挂载。准入策略拦截特权容器、宿主命名空间和危险能力，网络策略先默认拒绝再按依赖放行，Secret 开启静态加密并定期轮换。五层加固互相配合，任一层松弛都会让其他层的收口效果打折。

加固上线前把授权、挂载、准入、网络、密钥五项逐项过一遍，上线后随业务变更定期复核，避免初期收紧、后期逐步放宽回到默认放行状态。

### 本章要点

- RBAC 按最小权限授权，禁用通配 verbs 与资源；用 `kubectl auth can-i --list` 实际核查高危动作，定期回收过宽绑定
- 不需要 API 访问的工作负载关闭令牌自动挂载；专用账号配最小 Role，不共用默认 ServiceAccount
- PSA 分 privileged、baseline、restricted 三级，业务默认 baseline、敏感业务 restricted，准入阶段拦截特权与宿主配置
- NetworkPolicy 先配默认拒绝，再按服务依赖放行入站出站；无策略匹配的 Pod 默认全互通，需显式收口
- Secret 开启 etcd 静态加密，密钥轮换与引用权限纳入管理，不明文写进镜像或代码
- 集群安全多层叠加：授权、挂载、准入、网络、密钥逐层收口，定期复核避免"看着规范实则宽松"
