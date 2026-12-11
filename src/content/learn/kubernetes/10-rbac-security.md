---
title: 第 10 章 · 权限与安全：RBAC 与 ServiceAccount 最小化（手把手）
module: 熟练篇
summary: 从建一个只能看 Pod 的 ServiceAccount 开始，逐步用 can-i 验证边界、故意越权看报错，再关掉自动挂载的 token 并扫一遍集群里过宽的绑定。
minutes: 80
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

- **集群**：kind / minikube / 云托管都行，`kubectl get nodes` 有 `Ready`
- **权限**：当前 kubeconfig 是 cluster-admin（要建 Namespace、Role、ClusterRole）
- **kubectl**：`kubectl version --client` 有输出
- **前置章节**：[第 1 章](/wild-think/learn/kubernetes/01-what-is-kubernetes/)（起集群）、[第 4 章](/wild-think/learn/kubernetes/04-config-and-secret/)（ConfigMap/Secret）

```bash
kubectl config current-context
kubectl auth can-i '*' '*' --all-namespaces
# 预期：yes —— 确认你现在是管理员，否则建不了 ClusterRole
```

**没有集群？**

```bash
kind create cluster --name lab
kubectl get nodes
# 预期：lab-control-plane  Ready
```

## 一、先弄懂：RBAC 到底在判什么

Kubernetes 的每个请求都带三个要素：**谁（Subject）**、**对什么（Resource）**、**做什么（Verb）**。RBAC 就是拿这三要素去匹配规则，匹配上就放行。

### 四个对象，两两配对

| 对象 | 作用域 | 存什么 |
| --- | --- | --- |
| Role | 单个 Namespace | 一组规则：对哪些资源能做哪些动作 |
| RoleBinding | 单个 Namespace | 把 Role 绑给 用户/组/ServiceAccount |
| ClusterRole | 全集群 | 同上，但可跨 Namespace |
| ClusterRoleBinding | 全集群 | 把 ClusterRole 绑给主体，**权限放大到所有 Namespace** |

**记忆法**：`Role` 是"权限清单"，`Binding` 是"发给谁"。清单本身不生效，绑定了才生效。

### 主体有三种

- **User**：由集群外的认证系统决定（证书 CN、OIDC 用户），k8s 里**不能直接创建**；
- **Group**：同上，证书里的 O 字段；
- **ServiceAccount（SA）**：k8s 里的"程序账号"，Pod 用它访问 API。

实验里最方便的是 SA：`system:serviceaccount:<namespace>:<name>`，可以直接 `kubectl --as=` 模拟。

### 动词与资源怎么写

```yaml
verbs: ["get", "list", "watch"]        # 读
verbs: ["create", "update", "patch", "delete"]  # 写
resources: ["pods", "pods/log"]        # 子资源用斜杠
```

**最小权限的常见组合**：看 Pod 列表 = `get/list/watch` + `pods`；看日志再加 `pods/log`；进容器调试要 `pods/exec`（这个非常敏感，等于能执行任意命令）。

### 为什么"默认 SA 自动挂 token"是风险

每个 Pod 默认会被挂一个 SA token（`/var/run/secrets/kubernetes.io/serviceaccount/token`）。一旦容器被拿下，攻击者就能用这个 token 调 API。**不需要访问 API 的 Pod，就应该关掉自动挂载**。

## 二、动手 A：造一个"只能看 Pod"的身份

### 第 1 步：建 Namespace 与 ServiceAccount

```bash
kubectl create namespace dev
kubectl create serviceaccount dev-reader -n dev
# 预期：namespace/dev created；serviceaccount/dev-reader created

kubectl get sa -n dev
# 预期：default、dev-reader 两行
```

### 第 2 步：写一个最小 Role

```bash
cat > /tmp/role-pod-reader.yaml <<'EOF'
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: pod-reader
  namespace: dev
rules:
- apiGroups: [""]
  resources: ["pods"]
  verbs: ["get", "list", "watch"]
- apiGroups: [""]
  resources: ["pods/log"]
  verbs: ["get"]
EOF

kubectl apply -f /tmp/role-pod-reader.yaml
# 预期：role.rbac.authorization.k8s.io/pod-reader created

kubectl describe role pod-reader -n dev
# 预期：Rules 段列出 pods(get,list,watch)、pods/log(get)
```

### 第 3 步：绑定给 SA

```bash
kubectl create rolebinding dev-reader-binding \
  --role=pod-reader \
  --serviceaccount=dev:dev-reader \
  -n dev
# 预期：rolebinding.rbac.authorization.k8s.io/dev-reader-binding created
```

### 第 4 步：用 can-i 验证边界

```bash
SA="system:serviceaccount:dev:dev-reader"

kubectl auth can-i list pods -n dev --as=$SA
# 预期：yes

kubectl auth can-i delete pods -n dev --as=$SA
# 预期：no

kubectl auth can-i list pods -n default --as=$SA
# 预期：no —— Role 只在 dev 生效

kubectl auth can-i get secrets -n dev --as=$SA
# 预期：no

kubectl auth can-i '*' '*' --as=$SA
# 预期：no —— 这条最重要，确认没有隐藏的宽权限
```

一次看全：

```bash
kubectl auth can-i --list -n dev --as=$SA
# 预期：Resources 列只有 pods 与 pods/log，其它为空
```

### 第 5 步：真跑一次，看边界报错长什么样

```bash
# 用这个身份列 Pod（应该成功）
kubectl get pods -n dev --as=$SA
# 预期：No resources found in dev namespace.（空列表也算成功）

# 用这个身份删 Pod（应该被拒）
kubectl delete pod nope -n dev --as=$SA
# 预期：Error from server (Forbidden): pods "nope" is forbidden:
#       User "system:serviceaccount:dev:dev-reader" cannot delete resource "pods" ...

# 用这个身份看其它 Namespace（应该被拒）
kubectl get pods -n kube-system --as=$SA
# 预期：Error from server (Forbidden): pods is forbidden ...
```

**看到 `Forbidden` 不是坏事，是权限在生效**。真正危险的是"什么都能干却没人发现"。

## 三、动手 B：Pod 里用 SA，并关掉自动挂载

### 第 1 步：起一个用 dev-reader 的 Pod

```bash
cat > /tmp/pod-sa.yaml <<'EOF'
apiVersion: v1
kind: Pod
metadata:
  name: sa-demo
  namespace: dev
spec:
  serviceAccountName: dev-reader
  containers:
  - name: app
    image: bitnami/kubectl:1.29
    command: ["sleep", "3600"]
EOF

kubectl apply -f /tmp/pod-sa.yaml
kubectl get pod sa-demo -n dev
# 预期：Running
```

### 第 2 步：在容器里调 API，验证权限

```bash
kubectl exec -it sa-demo -n dev -- sh
```

容器内：

```bash
# 确认 token 挂在哪
ls /var/run/secrets/kubernetes.io/serviceaccount/
# 预期：ca.crt  namespace  token

# 用 token 调 API 列 Pod（有权限）
TOKEN=$(cat /var/run/secrets/kubernetes.io/serviceaccount/token)
kubectl --token=$TOKEN --server=https://kubernetes.default.svc \
  --certificate-authority=/var/run/secrets/kubernetes.io/serviceaccount/ca.crt \
  get pods
# 预期：列出 sa-demo 自己

# 删 Pod（无权限）
kubectl --token=$TOKEN --server=https://kubernetes.default.svc \
  --certificate-authority=/var/run/secrets/kubernetes.io/serviceaccount/ca.crt \
  delete pod sa-demo
# 预期：forbidden
exit
```

### 第 3 步：关掉不需要 API 权限的 Pod 的 token

正常业务 Pod 大多不需要调 API，应该显式关掉：

```bash
cat > /tmp/pod-no-token.yaml <<'EOF'
apiVersion: v1
kind: Pod
metadata:
  name: no-token
  namespace: dev
spec:
  automountServiceAccountToken: false
  containers:
  - name: app
    image: nginx:1.25-alpine
EOF

kubectl apply -f /tmp/pod-no-token.yaml
kubectl exec -it no-token -n dev -- ls /var/run/secrets/kubernetes.io/serviceaccount/
# 预期：ls: /var/run/secrets/kubernetes.io/serviceaccount/: No such file or directory
```

也可以在 SA 层面统一关（对该 SA 的所有 Pod 生效）：

```bash
kubectl patch serviceaccount dev-reader -n dev \
  -p '{"automountServiceAccountToken": false}'
```

### 第 4 步：扫一遍集群里过宽的绑定

```bash
# 谁被绑了 cluster-admin
kubectl get clusterrolebindings -o json \
  | jq -r '.items[] | select(.roleRef.name=="cluster-admin") | "\(.metadata.name)\t\(.subjects // [])"'
# 预期：正常集群只有少数几个系统级绑定；出现陌生 SA 就要查

# 哪些 ClusterRole 带 * 权限
kubectl get clusterroles -o json \
  | jq -r '.items[] | select(.rules[]?.verbs[]? == "*") | .metadata.name' | sort -u
# 预期：cluster-admin、admin、edit 等内置角色；业务自定义角色出现在这里就要警惕
```

没有 `jq` 就先装：`sudo apt install -y jq` 或 `sudo dnf install -y jq`。

### 第 5 步：收尾清理

```bash
kubectl delete pod sa-demo no-token -n dev --ignore-not-found
kubectl delete rolebinding dev-reader-binding -n dev --ignore-not-found
kubectl delete role pod-reader -n dev --ignore-not-found
kubectl delete sa dev-reader -n dev --ignore-not-found
kubectl delete namespace dev
```

## 四、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `Forbidden: cannot list resource` | Role 没写该资源或没绑定 | `kubectl auth can-i list pods -n X --as=...` |
| 有 Role 但完全不生效 | RoleBinding 没建 / 绑错 Namespace | `kubectl get rolebinding -n X -o yaml` |
| SA 在 A 命名空间能用，B 不行 | 用的是 Role 不是 ClusterRole | 需要跨 Namespace 才用 ClusterRole |
| `pods/log` 403 但 `pods` 能看 | Role 里漏了子资源 `pods/log` | 补 `resources: ["pods/log"]` |
| `pods/exec` 被拒 | 没给 exec 权限（这是好事） | 确认真需要再开，且限定 Namespace |
| 容器里调 API 报 401 | token 没挂 / 已过期（1.24+ 默认短期 token） | 看 SA 是否 `automountServiceAccountToken: false` |
| 删了 SA，Pod 还在跑但 API 401 | Pod 内 token 是旧卷 | 重建 Pod |
| 业务 Pod 被入侵后能删资源 | 默认挂载了有权限的 SA token | 关自动挂载 + 最小 Role |

## 五、五个坑

1. **图省事直接绑 cluster-admin**
   现象：一个 CI 的 SA 能删全集群。
   原因：ClusterRoleBinding + cluster-admin，一行搞定也一行炸掉。
   怎么避免：先 Role + RoleBinding 限定 Namespace，确实需要跨 Namespace 才用 ClusterRole，且逐条列 verbs。

2. **给了 `pods/exec` 还以为只是"看日志"**
   现象：等于给了在任意容器里执行命令的能力，可读 Secret、可横向移动。
   原因：exec 是高危权限。
   怎么避免：默认不给；必须给时限定 Namespace 与 SA，并配审计日志。

3. **RoleBinding 建在错的 Namespace**
   现象：规则写了却不生效，`can-i` 一直是 no。
   原因：Role/RoleBinding 都是命名空间级的。
   怎么避免：`-n` 与 metadata.namespace 必须一致，用 `can-i` 验证。

4. **所有 Pod 都自动挂 token**
   现象：一个前端 Pod 被拿下，攻击者拿到了集群 API 凭据。
   原因：默认 `automountServiceAccountToken: true`。
   怎么避免：不需要 API 的 Pod 显式关掉；SA 层面统一关更省事。

5. **只看 Role 不看 ClusterRoleBinding**
   现象：自查觉得自己很干净，实际有隐藏的宽绑定。
   原因：排查只扫了 Role。
   怎么避免：定期跑一遍 `clusterrolebindings` 里绑 cluster-admin 的主体清单。

## 六、本章要点与练习

**要点**

- RBAC 判三要素：谁、对什么资源、做什么动作；
- Role/RoleBinding 是 Namespace 级，ClusterRole/Binding 是全集群；
- 最小权限从 `get/list/watch` 起步，`pods/exec`、`secrets` 最敏感；
- `kubectl auth can-i --as=` 是不上生产就能验证权限的唯一办法；
- 不需要调 API 的 Pod，关掉 token 自动挂载。

**练习**

1. 给 `dev-reader` 加 `deployments` 的读权限，用 `can-i` 验证 `list deployments` 变 yes、`delete` 仍 no。
2. 建一个只能看某一个 Pod 日志的 Role（用 `resourceNames` 限定），验证其它 Pod 日志 403。
3. 用 `kubectl auth can-i --list --as=system:serviceaccount:dev:dev-reader` 导出权限清单并存档。
4. 在 SA 上关自动挂载，重建 Pod 验证 token 目录不存在。
5. 扫出集群里所有绑了 `cluster-admin` 的主体，逐个说明是否合理。
