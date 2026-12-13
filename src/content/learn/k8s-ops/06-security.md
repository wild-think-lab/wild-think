---
title: 安全边界与审计：RBAC、ServiceAccount 与审计日志（手把手）
module: 熟练篇
summary: 从"一个 Pod 被拿下，整层集群都能读 Secret"讲起，先讲清四层安全边界（认证/授权/准入/运行时），再动手把默认 SA 收权、验证"能不能读别的命名空间"、开启审计日志并读出"谁在什么时候改了 Deployment"。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：k3s 与 kind 都支持 RBAC；审计日志在 k3s 上通过 `--kube-apiserver-arg` 开启，kind 需改配置。

| 系统 | 审计日志 |
| --- | --- |
| k3s | 支持（配置 `audit-policy.yaml`） |
| kind | 需在 cluster config 里加 `auditPolicy` |
| 云托管 | 多数有内置审计（如 ACK/AKS） |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 单节点集群 | 见第 1 章 |
| kubectl | 已有 |
| 一个测试命名空间 | 下面会给 |

```bash
kubectl get nodes
kubectl auth can-i --list | head -5
mkdir -p ~/cn-lab/secure && cd ~/cn-lab/secure
# 预期：节点 Ready；能看到当前身份的权限清单
```

### 装法与发行版差异（kubectl / helm / kubeadm）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 kubectl/helm | 官方二进制：`curl -LO "https://dl.k8s.io/release/$(curl -sL https://dl.k8s.io/release/stable.txt)/bin/linux/amd64/kubectl"`；helm 用 `get-helm-3` 脚本 | 同左（也可 `dnf install -y kubectl --repo=kubernetes`） | `apt install -y kubectl`（加 pkgs.k8s.io 源）或同左二进制 | 同 Ubuntu |
| 装 kubeadm | `yum install -y kubelet kubeadm kubectl --disableexcludes=kubernetes` | `dnf install -y ...` 同上 | `apt install -y kubelet kubeadm kubectl` | 同 Ubuntu |
| 容器运行时 | `yum install -y containerd.io`（Docker 官方源） | `dnf install -y containerd.io` | `apt install -y containerd.io` | 同 Ubuntu |

> **EOL 坑**：CentOS 7 内核 3.10 跑 k8s 1.28+ 需要升级内核或至少关掉 swap 并调 `net.bridge` 参数；Ubuntu/Debian 也要求 `swapoff -a`。如果只是练命令、不想装集群，用 `kind`（单二进制，四家通用）或 `k3s`（一条脚本）更省事。

## 一、先弄懂：四层边界

### 四层

| 层 | 控制什么 | 手段 |
| --- | --- | --- |
| 认证 | 你是谁 | 证书、Token、OIDC |
| 授权 | 你能做什么 | RBAC |
| 准入 | 允许创建什么 | Admission Webhook、PSA |
| 运行时 | 跑起来能干什么 | seccomp、capabilities、只读根 |

### RBAC 三件套

```text
Role/ClusterRole     ：权限集合（verbs + resources）
RoleBinding          ：把权限绑给主体（User/Group/SA），命名空间内
ClusterRoleBinding   ：全局绑定
```

| 主体 | 用途 |
| --- | --- |
| User | 人（证书/OIDC） |
| Group | 一组人 |
| ServiceAccount | Pod 的身份 |

### 危险权限清单

| 权限 | 危害 |
| --- | --- |
| `secrets: get/list` | 拿到所有密钥 |
| `pods/exec` | 进任何容器 |
| `pods: create` 且能挂 hostPath | 逃逸到节点 |
| `clusterroles: escalate` | 自提权 |
| `nodes/proxy` | 绕过审计访问 kubelet |

### 审计三档

| 级别 | 记录什么 | 体积 |
| --- | --- | --- |
| Metadata | 谁、何时、对什么 | 小 |
| Request | + 请求体 | 中 |
| RequestResponse | + 响应体 | 大 |

## 二、动手 A：收权与验证

### 第 1 步：看默认 SA 有多"能干"

```bash
kubectl create namespace shop --dry-run=client -o yaml | kubectl apply -f -
kubectl -n shop get sa
kubectl auth can-i --list --as=system:serviceaccount:shop:default -n shop | head -10
kubectl auth can-i get secrets --as=system:serviceaccount:shop:default -n kube-system
# 预期：默认 SA 通常只能读本 ns 的少量资源；对 kube-system 为 no
```

**若发现能读全局 Secret**，说明有人给 `system:serviceaccounts` 绑了过高权限——这是最常见的越权。

### 第 2 步：写一个最小权限 SA

```bash
cat > rbac.yaml <<'YAML'
apiVersion: v1
kind: ServiceAccount
metadata: {name: reader, namespace: shop}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: pod-reader, namespace: shop}
rules:
  - apiGroups: [""]
    resources: ["pods"]
    verbs: ["get", "list", "watch"]
  - apiGroups: [""]
    resources: ["pods/log"]
    verbs: ["get"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: reader-bind, namespace: shop}
subjects:
  - {kind: ServiceAccount, name: reader, namespace: shop}
roleRef: {kind: Role, name: pod-reader, apiGroup: rbac.authorization.k8s.io}
YAML
kubectl apply -f rbac.yaml
kubectl auth can-i list pods --as=system:serviceaccount:shop:reader -n shop
kubectl auth can-i get secrets --as=system:serviceaccount:shop:reader -n shop
kubectl auth can-i list pods --as=system:serviceaccount:shop:reader -n default
# 预期：yes / no / no（最小权限，且不跨 ns）
```

### 第 3 步：验证"Pod 里能做什么"

```bash
cat > pod-sa.yaml <<'YAML'
apiVersion: v1
kind: Pod
metadata: {name: as-reader, namespace: shop}
spec:
  serviceAccountName: reader
  containers:
    - name: c
      image: bitnami/kubectl:1.30
      command: ["sh", "-c", "sleep 3600"]
YAML
kubectl apply -f pod-sa.yaml
kubectl -n shop wait --for=condition=Ready pod/as-reader --timeout=180s
kubectl -n shop exec as-reader -- kubectl get pods
kubectl -n shop exec as-reader -- kubectl get secrets 2>&1 | tail -2
# 预期：能列 Pod；读 Secret 被 Forbidden
```

| 验证 | 期望 |
| --- | --- |
| 列 Pod | 成功 |
| 读 Secret | Forbidden |
| 跨 ns | Forbidden |
| 建 Pod | Forbidden（没给 create） |

### 第 4 步：禁止默认 SA 自动挂载

```bash
kubectl -n shop patch serviceaccount default -p '{"automountServiceAccountToken": false}'
kubectl -n shop run nosa --image=busybox:1.36 --restart=Never -- sleep 60
kubectl -n shop exec nosa -- ls /var/run/secrets/kubernetes.io/serviceaccount 2>&1 | tail -2
# 预期：目录不存在（没有 token 可被窃取）
```

## 三、动手 B：准入与运行时加固

### 第 1 步：Pod Security Admission（内置）

```bash
kubectl label ns shop pod-security.kubernetes.io/enforce=baseline --overwrite
cat > hostpath-pod.yaml <<'YAML'
apiVersion: v1
kind: Pod
metadata: {name: bad-hostpath, namespace: shop}
spec:
  containers: [{name: c, image: busybox:1.36, command: ["sleep", "60"]}]
  volumes: [{name: h, hostPath: {path: /}}]
YAML
kubectl apply -f hostpath-pod.yaml 2>&1 | tail -3
# 预期：被拒（violates PodSecurity "baseline"）
```

```bash
kubectl label ns shop pod-security.kubernetes.io/enforce=restricted --overwrite
cat > root-pod.yaml <<'YAML'
apiVersion: v1
kind: Pod
metadata: {name: root-pod, namespace: shop}
spec:
  containers:
    - name: c
      image: busybox:1.36
      command: ["sleep", "60"]
      securityContext: {runAsNonRoot: false}
YAML
kubectl apply -f root-pod.yaml 2>&1 | tail -3
# 预期：restricted 下被拒（要求 runAsNonRoot、禁止特权、限制 capabilities）
```

### 第 2 步：写一个合规的 Pod

```bash
cat > good-pod.yaml <<'YAML'
apiVersion: v1
kind: Pod
metadata: {name: good-pod, namespace: shop}
spec:
  securityContext: {runAsNonRoot: true, runAsUser: 10001, seccompProfile: {type: RuntimeDefault}}
  containers:
    - name: c
      image: nginxinc/nginx-unprivileged:1.27-alpine
      securityContext:
        allowPrivilegeEscalation: false
        readOnlyRootFilesystem: true
        capabilities: {drop: ["ALL"]}
      volumeMounts: [{name: tmp, mountPath: /tmp}]
  volumes: [{name: tmp, emptyDir: {}}]
YAML
kubectl apply -f good-pod.yaml
kubectl -n shop get pod good-pod
# 预期：能创建（满足 restricted）
```

| 字段 | 作用 |
| --- | --- |
| `runAsNonRoot` | 禁止 root |
| `readOnlyRootFilesystem` | 防写入 |
| `drop: ALL` | 去掉能力 |
| `seccompProfile` | 限制系统调用 |

### 第 3 步：NetworkPolicy 兜底

```bash
kubectl -n shop create deployment web --image=nginx:1.27-alpine
kubectl -n shop expose deploy web --port=80
cat > deny.yaml <<'YAML'
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: deny-all, namespace: shop}
spec:
  podSelector: {}
  policyTypes: [Ingress]
YAML
kubectl apply -f deny.yaml
kubectl -n shop run test --rm -it --image=busybox:1.36 --restart=Never -- wget -qO- --timeout=2 http://web 2>&1 | tail -2
# 预期：超时（默认拒绝所有入站）；注意 k3s 默认 CNI 支持 NetworkPolicy
```

## 四、动手 C：审计日志（找出"谁改的"）

### 第 1 步：写审计策略

```bash
cat > audit-policy.yaml <<'YAML'
apiVersion: audit.k8s.io/v1
kind: Policy
rules:
  - level: RequestResponse
    verbs: ["create", "update", "patch", "delete"]
    resources:
      - group: apps
        resources: ["deployments", "statefulsets"]
      - group: ""
        resources: ["secrets", "serviceaccounts"]
  - level: Metadata
    omitStages: ["RequestReceived"]
  - level: None
    users: ["system:kube-proxy"]
    verbs: ["watch"]
YAML
wc -l audit-policy.yaml
# 预期：策略文件存在（k3s：放 /var/lib/rancher/k3s/server/audit-policy.yaml 并加启动参数）
```

### 第 2 步：读出关键字段

| 字段 | 含义 |
| --- | --- |
| `user.username` | 谁 |
| `verb` | 做了什么 |
| `objectRef` | 对哪个对象 |
| `requestObject` | 改成了什么 |
| `responseStatus.code` | 成功/失败 |

```bash
# 有审计文件时（k3s 默认 /var/lib/rancher/k3s/server/logs/audit.log）
sudo test -f /var/lib/rancher/k3s/server/logs/audit.log && \
sudo tail -3 /var/lib/rancher/k3s/server/logs/audit.log | python3 -c "
import sys, json
for line in sys.stdin:
    d = json.loads(line)
    print(d.get('user',{}).get('username'), d.get('verb'), d.get('objectRef',{}).get('resource'), d.get('responseStatus',{}).get('code'))
" || echo "未开启审计：按策略文件配置后重启 apiserver"
# 预期：打印"谁 + 动作 + 资源 + 状态码"
```

### 第 3 步：五类"配了还被绕过"的原因

| 原因 | 说明 |
| --- | --- |
| 用 `system:masters` 组 | 绕过 RBAC |
| 有 `pods/exec` | 进容器就等于拿到 SA |
| hostPath 挂载 | 直接读写节点 |
| 镜像来自不可信仓库 | 镜像内自带后门 |
| 审计只记 Metadata | 看不到改了什么 |

```bash
kubectl auth can-i '*' '*' --as=system:masters 2>/dev/null | head -2
# 预期：yes（说明这个组是超级权限，绝不能给业务）
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Pod 能读 Secret | SA 权限过高 | `auth can-i --list` |
| 跨 ns 访问成功 | 用了 ClusterRoleBinding | `get clusterrolebinding` |
| 创建 Pod 被拒 | PSA 限制 | 拒绝信息里的 violate |
| 网络突然不通 | NetworkPolicy | `get netpol` |
| 查不到谁改的 | 未开审计 | apiserver 启动参数 |
| 审计里看不到请求体 | level 太低 | 改 RequestResponse |

## 六、五个坑

1. **给 default SA 绑 cluster-admin**
   现象：任一 Pod 被拿下即全集群沦陷。
   怎么避免：每个工作负载独立 SA + 最小权限。

2. **只做 RBAC 不做准入**
   现象：有权限的人能起特权 Pod。
   怎么避免：PSA + 镜像策略。

3. **审计只留 Metadata**
   现象：知道谁改的，不知道改成什么。
   怎么避免：关键资源用 RequestResponse。

4. **NetworkPolicy 默认全通**
   现象：以为隔离了，其实没生效。
   怎么避免：先 deny-all 再放行。

5. **以为 k3s 默认安全**
   现象：默认 SA 自动挂载、无 PSA。
   怎么避免：显式收紧。

## 七、本章要点与练习

**要点**

- 四层：认证、授权、准入、运行时，缺一层都不算安全；
- RBAC 给到"刚好够用"，跨 ns 用 Role 不用 ClusterRole；
- 默认 SA 自动挂载 token，能关就关；
- PSA 的 restricted 是最低门槛；
- 审计要能看到"谁、改了什么"。

**练习**

1. 给 `reader` 加 `create pods`，验证能建 Pod 但不能读 Secret。
2. 把 `shop` 的 PSA 从 baseline 改回 privileged，再 apply `hostpath-pod`。
3. 写一条 NetworkPolicy：只允许 `shop` 内 Pod 访问 `web`。
4. 用 `auth can-i` 列出 `system:authenticated` 能做什么。
5. 写一份"Pod 安全基线"检查清单（≥ 8 项）。
