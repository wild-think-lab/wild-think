---
title: 第 6 章 · 安全边界与审计
module: 熟练篇
summary: 四层安全边界，RBAC 最小化写法，审计三档日志，以及五类配置后仍被绕过的原因。
minutes: 50
---

## 一、先弄懂它是什么

集群安全像一栋办公楼的安保：大门门禁管谁能进（API 访问），办公室门锁管进来后能动什么（Pod 能力），楼层间通道管能走到哪（网络隔离），快递验货管搬进来的东西干不干净（供应链）。只锁大门不管钥匙落在谁手上，等于安保只做了一半；任何一层留了后门，其余几层的配置都会被绕过去。

一句话定义：集群安全分 API、Pod、网络、供应链四层；RBAC 按最小权限授予身份能力，审计日志记录谁在什么时间做了什么操作。边界：本章讲集群侧安全基线与审计；密钥管理与外部密钥系统在配置章节展开。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| Role | 命名空间级权限规则，只作用于本命名空间 |
| ClusterRole | 集群级权限，可跨命名空间使用，授予面更大 |
| resourceNames | 把权限进一步限定到某几个具体资源对象 |
| ServiceAccount | Pod 调用 apiserver 时使用的身份，简称 SA |
| securityContext | 容器与 Pod 的运行身份、能力、文件系统等安全设置 |
| PSA | Pod Security Admission，按 restricted/baseline/privileged 档位准入校验 |
| NetworkPolicy | 按标签与命名空间限制 Pod 出入站流量的规则 |
| 审计日志 | apiserver 记录的操作日志，分 None、Metadata、Request 三档 |

## 二、动手：搭一套最小权限的安全基线

**Step 1｜盘点四层边界与现有身份权限**

为什么：先看清谁持有什么权限、Pod 开了哪些危险能力、网络是否默认互通，再决定收紧哪一层。

```bash
kubectl get clusterrolebindings -o wide
# 预期：列出集群级绑定；重点核对谁被绑到 cluster-admin
kubectl get roles -A
# 预期：列出各命名空间 Role；识别过宽的 verbs 与 resources
```

偏差排查：发现长期持有 cluster-admin 的 CI 或个人账号，先按 Step 2 收回并改为命名空间最小权限；再逐个核对 Pod 的特权、hostPath、hostNetwork 设置。

**Step 2｜写最小化 RBAC：优先 Role、限定资源与动作**

为什么：权限面越小，凭据泄露后的爆炸半径越小；命名空间内能解决的不用 ClusterRole，能限定到具体资源就不放开整类。

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: app-reader, namespace: app}
rules:
- apiGroups: [""]
  resources: ["pods", "pods/log"]
  verbs: ["get", "list", "watch"]
- apiGroups: [""]
  resources: ["configmaps"]
  resourceNames: ["app-config"]
  verbs: ["get"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: app-reader-bind, namespace: app}
subjects:
- {kind: ServiceAccount, name: ci, namespace: app}
roleRef: {kind: Role, name: app-reader, apiGroup: rbac.authorization.k8s.io}
```

```bash
kubectl apply -f role.yaml
# 预期：Role 与 RoleBinding 创建成功；ci 身份只能读本命名空间指定资源
```

偏差排查：规则里出现 verbs 为 `["*"]`、resources 为 `["*"]` 或绑定 cluster-admin，都是过度授权；按真实操作需要逐条收窄。不需要调用 apiserver 的 Pod，在 spec 里设 `automountServiceAccountToken: false`。

**Step 3｜收紧 Pod 安全上下文与 PSA**

为什么：容器一旦以 root 或特权方式运行，被攻破后可直接波及节点；非 root、只读根文件系统、丢弃能力能挡掉大部分落地工具。

```yaml
securityContext:
  runAsNonRoot: true
  runAsUser: 1000
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities: {drop: ["ALL"]}
  seccompProfile: {type: RuntimeDefault}
```

```bash
# 先以 warn 观察违规 Pod，确认收敛后再提升为 enforce
kubectl label ns app pod-security.kubernetes.io/warn=restricted
kubectl label ns app pod-security.kubernetes.io/enforce=restricted
# 预期：违规 Pod 被准入拒绝；新调度不再落 privileged、root 等配置
```

偏差排查：业务需要写临时目录，先挂 emptyDir 给可写路径，不要直接放开根文件系统写权限。

**Step 4｜配默认拒绝的 NetworkPolicy**

为什么：默认放行的网络平面允许 Pod 间随意横向通信，一处被攻破就能蔓延；先拒绝全部入出站，再按需逐条放行。

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: default-deny, namespace: app}
spec:
  podSelector: {}
  policyTypes: ["Ingress", "Egress"]
---
# 在默认拒绝基础上，只放行 API 服务需要的入口与 DNS 出口
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: api-allow, namespace: app}
spec:
  podSelector: {matchLabels: {app: api}}
  ingress:
  - from: [{namespaceSelector: {matchLabels: {name: ingress}}}]
    ports: [{port: 8080}]
  egress:
  - to: [{namespaceSelector: {matchLabels: {name: dns}}}]
```

偏差排查：策略不生效先确认 CNI 支持 NetworkPolicy；只拒绝入站不够，出站默认放行仍方便横向移动，两类都要覆盖。

**Step 5｜配置审计日志三档与集中收集**

为什么：出事时要靠审计回溯操作轨迹；三档记录深度不同，敏感资源需要记录请求体，普通操作记元数据即可控制体量。apiserver 需带 `--audit-policy-file` 与 `--audit-log-path` 启动参数。

```yaml
apiVersion: audit.k8s.io/v1
kind: Policy
rules:
- level: RequestResponse
  verbs: ["create", "update", "patch", "delete"]
  resources:
  - group: ""
    resources: ["secrets", "serviceaccounts"]
- level: Metadata
  omitStages: ["RequestReceived"]
```

三档含义：None 不记录；Metadata 只记操作元数据（谁、何时、对哪个资源），不记请求体；Request 记录请求与响应体，体量最大，只给敏感资源使用。审计日志必须集中收集并对敏感操作告警，只存本地无人看等于没配。

**Step 6｜核对五类被绕过路径**

为什么：配置看起来齐全，仍可能从 SA token、hostPath、privileged、hostNetwork、默认放行五条路径绕过去，逐项排查清单如下。

```text
SA token 泄露：Pod 内凭据被带出或随日志外泄，先关闭不需要的自动挂载
hostPath：挂载宿主机目录等于把节点文件系统交给容器，禁止业务使用
privileged：特权容器拥有节点几乎全部能力，PSA 应直接拒绝
hostNetwork：共用宿主机网络栈，可嗅探节点流量，按最小范围使用
默认放行：未配默认拒绝策略，或 CNI 不支持导致规则空转
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 某 Pod 能读写全集群资源 | 被绑定 cluster-admin 或通配 verbs | `kubectl get clusterrolebindings`；核对 roleRef 与规则 |
| 容器内可写宿主机目录 | 配置了 hostPath 挂载 | describe Pod 查 volumes.hostPath；移除该挂载 |
| 容器能力集包含 SYS_ADMIN 等 | privileged 或未丢弃 Linux 能力 | 查 securityContext.capabilities；drop ALL 并设非 root |
| Pod 间可任意互通 | 无默认拒绝策略，或 CNI 不支持 NetworkPolicy | 查策略清单与 CNI 插件能力；补 Ingress/Egress 拒绝 |
| 审计里看不到敏感操作请求体 | 该资源只配了 Metadata 档 | 对 secrets、serviceaccounts 提升到 RequestResponse |
| 日志只在单节点本地 | 未做集中收集，节点重建即丢失 | 核对日志采集链路与远端存储；配敏感操作告警 |
| 不需要调 apiserver 的 Pod 仍挂着 SA token | 未关闭 automountServiceAccountToken | 查 Pod spec；设 false 并清理挂载的 secret |

## 四、五个坑

1. **只做 RBAC 不管 Pod 能力**：身份权限再小，特权容器或 hostPath 被攻破后仍能直达节点；API 层收紧的同时必须落地安全上下文与 PSA。
2. **给 CI 或自动化账号发 cluster-admin**：自动化凭据一旦泄露就是全集群失守，且轮换与审计都困难。按命名空间授予 Role，限定 resourceNames 与具体 verbs，不发集群级管理员权限。
3. **NetworkPolicy 只拒绝入站**：出站默认放行时，被攻破的 Pod 可以主动访问其他服务做横向移动；默认拒绝要同时覆盖 Ingress 与 Egress，再逐条放行。
4. **审计开到最大档却没人看**：全量 RequestResponse 体量巨大，既拖慢 apiserver 又淹没关键事件；按资源分级设档，敏感操作单独告警，日志集中留存可回溯。
5. **镜像来源不做校验**：供应链层没有白名单与验签，被篡改的镜像照常进集群，前面四层边界都会被镜像内的恶意代码利用。镜像只来自可信仓库，关键镜像按摘要固定并验签。

## 五、检查清单

```text
[ ] 盘点过 cluster-admin 绑定与各命名空间 Role，移除过度授权
[ ] RBAC 优先用 Role 与 RoleBinding，规则限定 resources、verbs 与 resourceNames
[ ] 不需要调 apiserver 的 Pod 关闭了 SA token 自动挂载
[ ] 容器以非 root 运行、只读根文件系统、丢弃 ALL 能力并启用 seccomp
[ ] PSA 在 warn 观察后提升为 enforce，违规 Pod 无法准入
[ ] 配置了同时覆盖入站与出站的默认拒绝 NetworkPolicy，并确认 CNI 支持
[ ] 审计按 None/Metadata/Request 分级，敏感资源记录请求体并集中收集告警
[ ] 排查过 SA token、hostPath、privileged、hostNetwork、默认放行五条绕过路径
```
