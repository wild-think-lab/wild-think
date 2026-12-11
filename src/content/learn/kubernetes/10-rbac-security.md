---
title: 第 10 章 · 权限与安全：RBAC、ServiceAccount 与最小化
module: 熟练篇
summary: 写最小权限 Role 与绑定，can-i 自查权限，关 SA token 挂载并加固基线。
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

RBAC 把"谁能对什么资源做什么动作"显式写成规则：角色定义权限集合，绑定把角色授予用户或服务账号。本章讲 Role/ClusterRole 与 Binding 的四象限、`verbs`/`resources`/`resourceNames` 语义、`kubectl auth can-i` 自查、ServiceAccount token 挂载、聚合 ClusterRole 与默认角色的坑，以及审计→收窄→验证的最小化三步。

### Role/ClusterRole 与 Binding 四象限

Role 权限只在命名空间内生效，ClusterRole 可集群级或被多命名空间复用；RoleBinding 在命名空间内绑定，ClusterRoleBinding 集群级绑定。四象限：Role+RoleBinding 管单命名空间，ClusterRole+ClusterRoleBinding 管集群范围，ClusterRole 配 RoleBinding 可在某命名空间内复用集群角色定义。选择先看权限作用域是单 ns 还是全集群。

### verbs、resources、resourceNames 语义

规则 `rules` 里 `verbs` 是动作（get/list/watch/create/update/delete），`resources` 是对象类型（pods/services 等），`resourceNames` 进一步限定到具体对象名。只给 `get`+`list` 是只读；`watch` 单独列出，别漏。`resourceNames` 收窄到单个对象，但对 list 类动作不生效。权限按动作和对象最小切，不图省事给 `*`。

### can-i 验证

`kubectl auth can-i <verb> <resource>` 以当前身份判断，`--as` 模拟指定用户或 ServiceAccount 验证绑定是否生效。写完规则必须用 can-i 复核：该有的动作放行，不该有的被拒。can-i 走鉴权链路，比翻 YAML 更直接地反映实际授权结果。

### ServiceAccount 与 token 挂载

Pod 默认挂载所在命名空间的 ServiceAccount token，应用可凭它调 API Server。不需要访问 API 的工作负载设 `automountServiceAccountToken: false` 关掉挂载；需要访问时建专用 SA，按最小权限绑角色，不复用 default SA。token 有效期与轮换按集群基线配置。

### 聚合 ClusterRole 与默认角色坑

Aggregation ClusterRole 通过 label 把多个子角色权限聚合到一个角色，避免手写大规则。默认角色 `cluster-admin` 权限最大不能给业务；`edit`/`view` 等内置角色按需复用。常见坑是把 ClusterRoleBinding 绑到 default SA、给 `*` verbs、复用高权限角色，导致越权。

### 最小化三步法

第一步审计：列出现有主体对各资源的实际权限；第二步收窄：按职责拆角色，去掉通配与多余动作，限定 resourceNames；第三步验证：用 can-i 模拟每个身份复测放行与拒绝。权限收紧后回归业务，确认不误伤再固化。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| Role | 命名空间作用域的权限集合 |
| ClusterRole | 集群作用域或可跨命名空间复用的权限集合 |
| RoleBinding/ClusterRoleBinding | 命名空间内或集群级把角色授予主体 |
| verbs/resources | 允许的动作与作用的对象类型 |
| resourceNames | 把权限限定到具体对象名 |
| ServiceAccount | Pod 调 API Server 的身份，token 可关闭挂载 |
| can-i | kubectl 走鉴权链路判断某动作是否允许 |

合格 RBAC 与大而粗授权的差别在作用域清晰、动作收窄、can-i 复测、SA 最小挂载：

- 合格：单 ns 用 Role+RoleBinding，verbs/resources 最小切，专用 SA 关多余挂载，can-i 验证放行与拒绝。
- 不合格：`*` 动作通配，ClusterRoleBinding 绑 default SA，复用 cluster-admin，写完不验证。

**底线：先定作用域选 Role 或 ClusterRole；verbs/resources/resourceNames 逐层收窄；can-i --as 复测；不需要 API 的 Pod 关 SA 挂载；避开 cluster-admin 与通配；审计→收窄→验证闭环。**

## 二、动手：配一个只读 Role 并自查权限

1. 写一个命名空间内只读 Role：

只给 get/list/watch，不写改删。

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: pod-reader
  namespace: app
rules:
  - verbs: ["get", "list", "watch"]
    resources: ["pods", "pods/log"]
```

2. 绑定到专用 ServiceAccount：

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: pod-reader-binding
  namespace: app
subjects:
  - kind: ServiceAccount
    name: app-reader
    namespace: app
roleRef:
  kind: Role
  name: pod-reader
  apiGroup: rbac.authorization.k8s.io
```

3. 用 can-i 模拟该 SA 自查：

```bash
kubectl auth can-i list pods --as=system:serviceaccount:app:app-reader -n app
# 预期：yes
kubectl auth can-i delete pods --as=system:serviceaccount:app:app-reader -n app
# 预期：no
```

只读放行、写改删被拒即符合预期。

4. 不需要访问 API 的 Pod 关闭 token 挂载：

```yaml
automountServiceAccountToken: false
```

需要访问时建专用 SA 并按最小权限绑角色，不挂 default。

5. 审计现有绑定并收窄：

```bash
kubectl get rolebindings,clusterrolebindings -A
# 核对每个主体绑定的角色与作用域，找通配动作与高权限绑定
```

复核时先列出现有授权，再按职责拆角色、去通配，最后 can-i 复测回归。

6. 用聚合 ClusterRole 组合权限，避开默认高权限角色：

子角色打同一聚合标签，父角色通过 selector 收拢权限，避免手写一个大而全的规则。

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: app-reader
  labels:
    rbac.example.com/aggregate: "true"
aggregationRule:
  clusterRoleSelectors:
  - matchLabels:
      rbac.example.com/aggregate: "true"
rules: []
```

`cluster-admin` 只授予必要管理员；`view`/`edit` 等内置角色按需复用，业务身份不直接绑管理员。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Role 在别的命名空间不生效 | 作用域是 Role，仅当前 ns 有效 | 跨 ns 复用改用 ClusterRole + RoleBinding |
| 只读角色还能删对象 | verbs 里混入 create/update/delete | 核对 rules.verbs，去掉写改删动作 |
| 按对象名收窄后 list 仍可见全部 | resourceNames 不约束 list 动作 | 理解 resourceNames 只限定具名 get/update/delete |
| can-i 放行但 Pod 调用被拒 | SA 名字或命名空间写错绑定 | 核对 subjects 的 SA name/namespace 与 roleRef |
| Pod 拿到超出需要的 API 权限 | 复用 default SA 或绑了高权限角色 | 建专用 SA，关多余挂载，绑最小角色 |
| 聚合角色权限与预期不符 | 聚合 label 没匹配到子角色 | 核对 ClusterRole 聚合 selector 与子角色 label |
| 越权问题难定位 | 没做授权审计 | 导出所有 Binding，按主体梳理实际权限 |

## 四、五个坑

1. **图省事给 `*` 动作或资源**
   现象：一个角色能改删甚至提升权限。
   原因：verbs/resources 用通配，没按职责切。
   怎么避免：按动作与对象最小列，需要什么给什么，can-i 复测。

2. **ClusterRoleBinding 绑 default SA**
   现象：业务 Pod 都继承到集群级高权限。
   原因：没建专用身份，复用默认账号做集群绑定。
   怎么避免：为需要的 Pod 建专用 SA，单 ns 用 RoleBinding。

3. **不需要 API 的 Pod 还挂着 token**
   现象：攻击面扩大，token 泄露可调 API。
   原因：默认挂载未关。
   怎么避免：无 API 访问需求设 automountServiceAccountToken: false。

4. **直接复用 cluster-admin 内置角色**
   现象：业务身份拥有全集群最高权限。
   原因：找不到合适角色就绑管理员角色。
   怎么避免：用 view/edit 或自写最小角色，cluster-admin 只给必要管理员。

5. **写完规则不验证就上线**
   现象：该放行的被拒、该拒绝的越权放行。
   原因：没走鉴权链路复测。
   怎么避免：用 can-i --as 模拟各身份，确认放行与拒绝后再交付。

## 五、检查清单

```text
[ ] 分清 Role/ClusterRole 与 RoleBinding/ClusterRoleBinding 的作用域四象限
[ ] 理解 verbs、resources、resourceNames 的收窄边界与 resourceNames 限制
[ ] 会用 kubectl auth can-i --as 模拟用户或 SA 验证放行与拒绝
[ ] 会为 Pod 建专用 ServiceAccount，不复用 default
[ ] 知道无 API 访问需求时设 automountServiceAccountToken: false
[ ] 理解聚合 ClusterRole 的 label 匹配机制
[ ] 能识别并避开 cluster-admin、通配动作等默认角色坑
[ ] 掌握审计→收窄→验证的最小化三步闭环
[ ] 核对绑定的 subjects 与 roleRef 类型、名字、命名空间一致
[ ] 在练习目录保留只读 Role/RoleBinding 与 can-i 示例
```
