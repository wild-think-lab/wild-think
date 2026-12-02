---
title: 第 10 章 · 权限与安全：RBAC、ServiceAccount 与最小化
module: 熟练篇
summary: 写最小权限 Role 与绑定，can-i 自查权限，关 SA token 挂载并加固基线。
minutes: 50
---

## 一、先弄懂它是什么

小区门禁里，门禁卡只开你该进的门（权限规则），持卡人是住户或服务人员（Subject），发卡动作是把卡发给谁（Binding）；保安按卡面权限放行，没给卡谁都进不来。权限给得越宽，丢一张卡敞开的门就越多。

一句话定义：RBAC（基于角色的访问控制）用"角色描述能做什么、绑定回答谁能做"两类对象，控制谁能对哪些资源做哪些动作。边界：RBAC 管 API 层授权，不限制 Pod 出网流量（那是 NetworkPolicy 的事），也不替代镜像扫描与运行时加固。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| Role | 命名空间内的权限规则，只作用于本命名空间 |
| ClusterRole | 集群级权限规则，可覆盖 nodes、persistentvolumes 等集群资源，也能被 RoleBinding 复用 |
| RoleBinding | 把 Role 绑到命名空间内的 Subject，权限不跨命名空间 |
| ClusterRoleBinding | 把 ClusterRole 绑到集群级 Subject，全局生效 |
| Subject | 权限授予对象：User、Group 或 ServiceAccount |
| ServiceAccount（SA） | 集群里给 Pod 用的身份，调用 API 时用它的身份鉴权 |
| token | SA 凭据，默认挂载进 Pod 的 `/var/run/secrets/kubernetes.io/serviceaccount` |
| verbs | 动作集合：get、list、watch、create、update、patch、delete 等 |
| 最小权限 | 只授予完成任务必需的 verbs 与 resources，不预留"以后可能用到"的权限 |

## 二、动手：配一个只读 Role 并自查权限

**Step 1｜确认前提：当前身份与已有绑定**

为什么：动手前先看清自己是不是 admin，以及命名空间里已有哪些绑定，避免重复授权或覆盖既有规则。

```bash
kubectl auth can-i list pods
# 预期：yes 说明当前身份可读 Pod；no 时先确认 kubeconfig 指向正确集群
kubectl get rolebindings -n app
# 预期：列出 app 命名空间内已有绑定；没有则先建命名空间
```

偏差排查：命令提示鉴权失败，先核对 kubeconfig 与当前上下文，不要急着给 SA 加全局权限。

**Step 2｜建专用 SA 与最小权限 Role**

为什么：每个应用用独立 SA 便于定位身份；最小权限落地在三处——verbs 只给读、resources 只列用到的、规则落在具体命名空间，能读不需要删就绝不写 delete。

```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: app-reader
  namespace: app
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: app-reader
  namespace: app
rules:
- apiGroups: ["", "apps"]
  resources: ["pods", "pods/log", "deployments"]
  verbs: ["get", "list", "watch"]
```

```bash
kubectl apply -f app-reader.yaml
# 预期：serviceaccount/app-reader 与 role.rbac.authorization.k8s.io/app-reader created；规则里没有 create/delete/patch
```

偏差排查：命名空间不存在先 `kubectl create namespace app`；需要写权限时另建写角色，不在只读 Role 上逐步加 verbs。

**Step 3｜RoleBinding 把 Role 绑给 SA**

为什么：Role 只是规则，不绑定任何对象就无人可用；RoleBinding 的 roleRef 指向 Role，subjects 指向 SA。

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: app-reader-bind
  namespace: app
subjects:
- kind: ServiceAccount
  name: app-reader
  apiGroup: ""
roleRef:
  kind: Role
  name: app-reader
  apiGroup: rbac.authorization.k8s.io
```

```bash
kubectl apply -f app-reader-binding.yaml
# 预期：rolebinding.rbac.authorization.k8s.io/app-reader-bind created
```

偏差排查：subjects 里 apiGroup 写错、SA 名拼错，绑定不会报错但鉴权永远 no；用 Step 4 的 can-i 逐项验证。

**Step 4｜用 auth can-i 逐项自查权限**

为什么：配完必须验证"能做什么、不能做什么"；can-i 以指定身份模拟一次鉴权，比读 YAML 可靠。

```bash
kubectl auth can-i list pods --as=system:serviceaccount:app:app-reader -n app
# 预期：yes；只读范围内动作应放行
kubectl auth can-i delete pods --as=system:serviceaccount:app:app-reader -n app
# 预期：no；没给 delete 就该被拒绝
kubectl auth can-i list nodes --as=system:serviceaccount:app:app-reader
# 预期：no；nodes 是集群资源，Role 管不到，全局要 ClusterRoleBinding
kubectl auth can-i --list --as=system:serviceaccount:app:app-reader -n app
# 预期：列出该身份在 app 命名空间的全部允许动作；核对清单与 Role 规则一致
```

偏差排查：can-i 结果与预期相反，先查是否被某个 ClusterRoleBinding 全局授权叠加；绑定时继承了 cluster-admin 会让只读规则形同虚设。

**Step 5｜关 token 自动挂载，并加固 Pod 安全基线**

为什么：不访问 API 的 Pod 挂上 SA token，等于把一把钥匙留在屋里；容器再以 root 跑、可提权，一旦被攻破就能横向调 API。

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: app-demo
  namespace: app
spec:
  serviceAccountName: app-reader
  automountServiceAccountToken: false
  containers:
  - name: app
    image: registry.example.com/app-demo:1.0.0
    securityContext:
      runAsNonRoot: true
      runAsUser: 10001
      allowPrivilegeEscalation: false
      readOnlyRootFilesystem: true
      capabilities:
        drop: ["ALL"]
      seccompProfile:
        type: RuntimeDefault
```

偏差排查：设了 readOnlyRootFilesystem 后进程写临时目录失败，给需要写的路径挂 emptyDir 卷；runAsNonRoot 与镜像内置 root 启动命令冲突时，要在镜像里改成非 root 用户。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| can-i 对指定 SA 返回 no，但 YAML 里写了规则 | RoleBinding 没绑上，或 subject 名/apiGroup 拼错 | `kubectl describe rolebinding <名> -n app` 看 subjects 与 roleRef |
| SA 在本命名空间能读 Pod，却能 list nodes | 被全局 ClusterRoleBinding 叠加了宽权限 | `kubectl get clusterrolebindings -o wide` 找谁绑了宽 ClusterRole |
| Pod 里能读到 API token 但应用不访问 API | 没关 automountServiceAccountToken | 查 Pod spec；不需要 API 的 Pod 设 automountServiceAccountToken: false |
| 容器以 root 运行且能提权 | 安全上下文缺失或镜像 USER 为 root | 查 securityContext；describe 看 runAsUser 与 capabilities |
| 只读 Role 里混着 delete/patch | 职责没拆，按"以后可能用到"预留了写权限 | 对照 verbs 清单；写权限另建角色绑定 |
| 授权后审计里看不到谁做的操作 | 审计策略只记元数据或未集中收集 | 核对 apiserver 审计规则；敏感操作保留请求响应级别 |
| 应用报 forbidden 但管理员以为已授权 | 资源名/apiGroup 写错，规则没命中 | can-i 逐项模拟；对照 Role 的 resources 与 apiGroups |

## 四、五个坑

1. **图省事给应用绑 cluster-admin**：一次流水线被投毒或单个 Pod 被攻破，攻击者就能借这个身份操作整个集群。应用与 CI 身份按命名空间给只读或有限写权限，全局 admin 只留给极少数人工账号。
2. **让所有 Pod 共用 default SA 且挂着 token**：default SA 默认自动挂载 token，不访问 API 的 Pod 也带着凭据；容器被攻破后可直接用它调 apiserver，成为横向移动的起点。不需要 API 就关自动挂载，需要 API 就用独立 SA。
3. **Role 越权写成 ClusterRoleBinding**：Role 只在命名空间内生效，图省事全用 ClusterRoleBinding 会把规则升到全局；跨命名空间、触碰 nodes 这类集群资源时才用集群级对象，且绑定对象要少而明确。
4. **只收 API 权限，不管容器运行时基线**：RBAC 管不到容器内 root、特权提权与出网流量；容器以 root 跑、可提权，API 权限再小也能在节点上被放大。非 root、只读根、drop ALL capabilities 与 seccomp 要一起配。
5. **权限给多了以为是"稳妥"**：预留 create/delete/grant 这类用不到的动词，等于把还没发生的事故后门先开好；最小权限要靠 can-i 逐项验证能做什么，而不是 review YAML 时凭感觉留余量。

## 五、检查清单

```text
[ ] 会用 auth can-i 以指定 SA 身份模拟 yes/no，并能用 --list 列出全部允许动作
[ ] 能说清 Role 与 ClusterRole、RoleBinding 与 ClusterRoleBinding 的作用域差别
[ ] 写得出限定命名空间、resources 与 verbs 的只读 Role，并独立绑定写角色
[ ] 为每个应用建独立 ServiceAccount，不共用 default SA
[ ] 知道不访问 API 的 Pod 要设 automountServiceAccountToken: false
[ ] 会配非 root、只读根、禁特权提权、drop ALL capabilities 的安全上下文
[ ] 能从 clusterrolebindings 里找出被全局叠加的宽权限身份
[ ] 有定期审查绑定清单的习惯，在练习目录保留最小权限 YAML 副本
```
