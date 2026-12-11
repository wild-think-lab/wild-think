---
title: 第 1 章 · Kubernetes 到底解决了什么问题（手把手起步）
module: 入门篇
summary: 先讲清声明式与调谐循环，再装一个本地集群，用五个 kubectl 命令看懂集群、跑起第一个 Pod。
minutes: 60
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

## 一、先弄懂：它替你做哪四件事

单机 Docker 有四个绕不过去的问题：**放哪台机器、挂了谁重启、几个副本、怎么不中断换版本**。Kubernetes（下称 k8s）把这四件事变成"声明 + 自动对齐"。

**核心机制只有一句话**：你写"期望状态"（要 3 个副本、镜像 v2），k8s 的控制器不断对比"实际状态"，不一致就动手修 —— 这个循环叫**调谐（reconcile）**。

这就是**声明式**和**命令式**的区别：

| 方式 | 你做的事 | 系统做的事 |
| --- | --- | --- |
| 命令式 `docker run` | 一步步下指令 | 只执行，不管后续 |
| 声明式 `kubectl apply` | 写"我要什么" | 持续对齐，挂了自动补 |

**必须理解**：`kubectl apply` 返回 success 只代表"期望状态被接受"，不代表"已经跑起来"。所以后面每一步都要 `get` 看实际状态。

## 二、先弄懂：集群里谁在干活

| 组件 | 位置 | 职责 | 白话 |
| --- | --- | --- | --- |
| `kube-apiserver` | 控制面 | 唯一入口，读写 etcd | 所有命令都先到它 |
| `etcd` | 控制面 | 存全部集群状态 | 集群的"账本"，坏了就全丢 |
| `kube-scheduler` | 控制面 | 决定 Pod 放哪个节点 | 分配工位 |
| `controller-manager` | 控制面 | 跑各种调谐控制器 | 发现不一致就去修 |
| `kubelet` | 节点 | 管本机容器生命周期 | 工位上的班长 |
| `kube-proxy` | 节点 | 实现 Service 转发 | 门口的引路人 |
| 容器运行时 | 节点 | 真正跑容器（containerd） | 干活的 |

**排障方向感**：Pod 起不来先看 kubelet 所在节点和事件；Service 不通先看 kube-proxy 与 Endpoints；`kubectl` 卡住先看 apiserver 与 etcd。

## 三、动手 A：起一个本地集群

### 第 1 步：装工具

```bash
# kind：用 Docker 容器当节点，最适合练习
curl -Lo ./kind https://kind.sigs.k8s.io/dl/v0.23.0/kind-linux-amd64
chmod +x ./kind && sudo mv ./kind /usr/local/bin/kind
kind version
# 预期：kind v0.23.0 ...
```

kubectl：

```bash
curl -LO "https://dl.k8s.io/release/$(curl -Ls https://dl.k8s.io/release/stable.txt)/bin/linux/amd64/kubectl"
chmod +x kubectl && sudo mv kubectl /usr/local/bin/
kubectl version --client
# 预期：Client Version: v1.x
```

### 第 2 步：创建集群

```bash
kind create cluster --name lab
# 预期：末尾出现 "Set kubectl context to kind-lab"
kubectl cluster-info
# 预期：Kubernetes control plane is running at https://127.0.0.1:xxxxx
kubectl get nodes
# 预期：lab-control-plane   Ready   control-plane
```

`Ready` 是第一个要认的状态。`NotReady` 通常是 CNI 网络插件没起来（kind 自带 kindnet，一般不会有问题）。

### 第 3 步：看全集群在跑什么

```bash
kubectl get pods -A
# 预期：kube-system 下有 etcd、apiserver、scheduler、controller-manager、coredns、kindnet 等
kubectl get ns
# 预期：default / kube-system / kube-public / kube-node-lease
```

`-A` 看所有命名空间，这是排障第一习惯 —— 只看 default 会漏掉系统组件。

## 四、动手 B：跑第一个 Pod

### 第 1 步：命令式先跑一个（只为看现象）

```bash
kubectl run hello --image=nginx:alpine --port=80
kubectl get pod hello -w
# 预期：ContainerCreating → Running，按 Ctrl+C 退出
kubectl describe pod hello | tail -20
# 预期：Events 里能看到 Scheduled / Pulled / Created / Started
```

### 第 2 步：换成声明式

```bash
mkdir -p ~/k8s-lab && cd ~/k8s-lab
cat > pod.yaml <<'EOF'
apiVersion: v1
kind: Pod
metadata:
  name: web
  labels:
    app: web
spec:
  containers:
    - name: web
      image: nginx:alpine
      ports:
        - containerPort: 80
EOF
kubectl apply -f pod.yaml
# 预期：pod/web created
kubectl get pod web -o wide
# 预期：READY 1/1，STATUS Running，能看到所在 NODE 与 Pod IP
```

### 第 3 步：五个必会命令

```bash
kubectl get pod web -o yaml | head -30     # 看完整定义与状态
kubectl describe pod web                   # 看事件与容器状态细节
kubectl logs web                           # 看应用输出
kubectl exec -it web -- sh                 # 进容器
kubectl delete -f pod.yaml                 # 按文件删除
```

**注意**：直接 `kubectl run` 出来的 Pod 没有控制器管，删了就没了，也不会自愈。这正是下一章 Deployment 要解决的问题。

## 五、判据表

| 现象 | 含义 | 下一步 |
| --- | --- | --- |
| `Pending` | 没调度成功 | `describe` 看 Events：资源不足/污点/镜像拉不到 |
| `ContainerCreating` 很久 | 拉镜像或挂卷慢 | `describe` 看具体事件 |
| `ImagePullBackOff` | 镜像名错/仓库需要认证 | 核对镜像地址与 imagePullSecret |
| `CrashLoopBackOff` | 容器起来又退出 | `logs --previous` 看上次崩溃日志 |
| `Running` 但 READY 0/1 | 探针没过 | `describe` 看 Readiness 失败原因 |
| `kubectl` 连不上 | 上下文或 apiserver 问题 | `kubectl config current-context`、`cluster-info` |

## 六、五个坑

1. **以为 apply 成功就上线成功**
   现象：CI 全绿，服务不通。
   怎么避免：apply 之后必须 `kubectl rollout status` 或 `get pod` 验证。

2. **只看 default 命名空间**
   现象：找不到"消失的"组件。
   怎么避免：习惯 `-A`。

3. **忘记切换 context**
   现象：命令打到了测试集群/生产集群。
   怎么避免：`kubectl config current-context` 常看，多集群用别名区分。

4. **用 `kubectl run` 当部署手段**
   现象：Pod 挂了不会重建。
   怎么避免：练习可以，真实负载一律写 YAML + 控制器。

5. **删集群不清理**
   现象：本地 Docker 磁盘被 kind 节点占满。
   怎么避免：`kind delete cluster --name lab`，并定期 `docker system df`。

## 七、本章要点与练习

**要点**

- k8s 的核心是"声明期望状态 + 控制器持续调谐"。
- 控制面四件套：apiserver、etcd、scheduler、controller-manager；节点三件套：kubelet、kube-proxy、运行时。
- apply 成功 ≠ 跑起来，必须查实际状态。
- 五个必会命令：get / describe / logs / exec / delete。
- Pod 裸跑不自愈，需要控制器。

**练习**

1. 用 kind 起集群，`get pods -A` 把 kube-system 的组件与职责对应起来写一遍。
2. 故意写错镜像名，观察 `ImagePullBackOff`，并用 describe 找到原因。
3. 写一个 Pod YAML 起 nginx，用 `exec` 进容器改首页，再从外部验证改动只在这个 Pod 内。
