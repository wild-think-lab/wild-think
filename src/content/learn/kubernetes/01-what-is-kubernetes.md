---
title: 第 1 章 · Kubernetes 到底解决了什么问题
module: 入门篇
summary: 讲清声明式期望状态与调谐循环，分清控制平面和节点分工，学会读懂集群现状。
minutes: 32
---

## 一、先弄懂它是什么

把集群想成一家餐厅的总调度：你在下单页写清楚"三桌客人、每桌上这套餐"，调度员负责安排厨房出品、盯住每道菜有没有端上桌、哪道菜坏了重做，换菜单时一桌一桌换而不是全店停业。Kubernetes（下文简称 K8s）就是这个总调度，只不过它调度的对象是跑在容器里的应用。

一句话定义：K8s 是一个容器编排平台，你提交"期望状态"（要几个副本、用什么镜像、怎么发布），它负责把副本排到合适的机器上、盯住状态、坏了自愈、按节奏滚动更新。边界：K8s 不负责把你的代码打成镜像，不替你写业务逻辑，也不保证你的应用本身没有 Bug。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 容器 | 打包好的应用运行单元，本书前面 Docker 章节已经讲过；K8s 调度的就是它 |
| Pod | K8s 最小调度单位，一个或几个容器共享网络与存储，是被调度的基本盘子 |
| 节点（Node） | 一台被纳入集群的机器（物理机或虚拟机），分控制平面节点和工作节点 |
| 控制平面 | 集群的大脑，负责存配置、做调度、驱动控制器收敛状态 |
| 节点组件 | 跑在每台机器上的代理，把控制平面的决定落到本机容器上 |
| 控制器 | 持续比对"期望状态"与"实际状态"、不一致就拉平的后台循环 |
| 声明式 | 你只写"要什么结果"，不写一步步怎么做；怎么做由控制器循环完成 |
| 期望状态 | YAML 里声明的副本数、镜像、端口等目标值，是集群收敛的依据 |
| API server | 集群唯一入口，所有命令和组件都通过它读写集群数据 |
| etcd | 集群的配置数据库，集群里所有对象的期望状态都存在这里 |
| kubelet | 每个节点上的代理，负责在本机拉镜像、起容器、上报状态 |
| 调谐循环 | 控制器反复"看现状 → 对比期望 → 补齐差异"的过程，自愈就来自这个循环 |

## 二、动手：连上练习集群并读懂第一批命令

**Step 1｜确认 kubectl 已安装且能连通集群**

为什么：后面所有命令都通过 kubectl（K8s 的命令行客户端）发给 API server；连不上时先分清是客户端没装，还是集群地址不对。

```bash
kubectl version --client
# 预期：打印客户端版本号；提示 command not found 说明本机没装 kubectl
kubectl cluster-info
# 预期：打印控制平面地址，核心服务处于 running；报错 connection refused 说明集群没起或地址配错
```

看到 `The connection to the server was refused` 先查本机 kubeconfig 里的集群地址（`kubectl config view`），再确认练习集群是否还在运行，不要急着改 YAML。

**Step 2｜列出节点，读懂 Ready 状态**

为什么：Pod 只能排到 Ready 的节点上；先看集群有几台机器、各自是否健康，再看应用。

```bash
kubectl get nodes
# 预期：列出每个节点的 NAME、STATUS、ROLES、版本；STATUS 为 Ready 表示节点可承接 Pod
kubectl get nodes -o wide
# 预期：额外列出节点地址与操作系统信息，便于对照哪台机器出了问题
```

某台节点 STATUS 是 `NotReady` 或 `SchedulingDisabled`，上面的 Pod 不会被调度；先 `kubectl describe node 节点名` 看 Events 段，再谈应用层面的问题。

**Step 3｜列出全部命名空间的 Pod**

为什么：系统组件跑在 `kube-system` 等命名空间里，业务 Pod 在自己的命名空间；不加 `-A` 只能看到当前命名空间，容易误判"集群是空的"。

```bash
kubectl get pods -A
# 预期：列出所有命名空间的 Pod，含 NAME、READY、STATUS、RESTARTS；先看系统组件再看业务
kubectl get pods -A -o wide
# 预期：额外列出 Pod 所在节点与 Pod IP，排查"Pod 到底落在哪台机器"时用
```

STATUS 列出现 `Pending`（还没排上节点）、`CrashLoopBackOff`（起来又退、反复重启）、`ImagePullBackOff`（拉镜像失败）都不是 Running；READY 列是 `0/1` 说明容器在跑但还没就绪。

**Step 4｜用 describe 读一个对象，重点看 Events 段**

为什么：`get` 只给一行状态，真正的原因藏在 Events（事件）段里；这是后面排障章节反复使用的入口，先学会怎么读。

```bash
kubectl describe node 节点名
# 预期：先打印节点规格与已分配资源，最后一段 Events 按时间倒序列出最近事件
kubectl describe pod Pod名 -n 命名空间
# 预期：容器状态、端口、挂载信息之后，Events 段列出创建、调度、拉镜像、启动等事件
```

读 Events 的方法：段内按时间倒序，最下面几条是最新发生的；先看最后几行的 `Reason` 与消息，`FailedScheduling` 指向调度问题，`Failed to pull image` 指向镜像问题，`Killing` 指向容器被终止。如果 Events 里只有 `Pulling`、没有 `Started`，问题多半在镜像拉取这一环。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `kubectl` 提示 command not found | 本机没装客户端或没进 PATH | `command -v kubectl`；按练习环境的安装方式补装 |
| `connection refused` 到 API server | 集群没起、kubeconfig 地址不对 | `kubectl config view` 核对集群地址，确认练习集群仍在运行 |
| `kubectl get nodes` 里节点 NotReady | 节点代理 kubelet 异常或资源耗尽 | `kubectl describe node 节点名`，看 Events 与 Conditions 段 |
| `get pods -A` 里业务 Pod 全是 Pending | 没有可调度节点或资源不足 | `kubectl get nodes` 看 Ready；`describe pod` 的 Events 里查 FailedScheduling |
| Pod 状态 ImagePullBackOff | 镜像地址、tag 或仓库凭据不对 | `describe pod` Events 里看拉取失败消息，核对镜像名与仓库密钥 |
| Pod READY 显示 0/1 但状态 Running | 容器进程在跑，就绪检查没通过 | `kubectl describe pod` 看就绪探针结果与 Events，再看容器日志 |
| Events 里长时间没有新记录 | 看的对象不是出问题的那个 | 核对命名空间与对象名，`get pods -A` 全量找一遍 |

## 四、五个坑

1. **把 K8s 当成打包工具**：镜像仍然要你自己用 Dockerfile 构建并推到仓库，K8s 只负责把已经存在的镜像跑起来。后果是新手常问"为什么 K8s 不帮我编译代码"，方向一开始就错了。
2. **以为 kubectl 直接登录机器操作进程**：kubectl 只是 API server 的客户端，所有改动都先写入 etcd，再由各节点组件落地。绕过 API server 去机器上手动重启容器，改动会被控制器循环拉回原状。
3. **用命令式思路写 K8s**：在集群里一台台重启服务、手动改配置，等于回到了手工部署。声明式的做法是改 YAML 里的期望状态，让控制器去收敛；命令式操作只适合临时排障。
4. **单机单应用也硬上 K8s**：一台机器、一个后台程序，用 Docker Compose 或 systemd 就够。K8s 带来的调度、网络、存储复杂度是为多副本、多服务场景准备的，小场景引入它是纯负担。
5. **只看 STATUS 是 Running 就以为服务好了**：Running 只代表容器进程在跑，READY 为 0/1 时流量还不会被接进来；Events 与日志才说明它为什么没就绪。跳过这两步，对外表现就是"服务时好时坏"。

## 五、检查清单

```text
[ ] 能用 kubectl version --client 与 cluster-info 确认客户端装好、集群可连通
[ ] 会用 kubectl get nodes 与 -o wide 读出节点数量、Ready 状态与所在机器
[ ] 会用 kubectl get pods -A 看到全部命名空间的 Pod，知道不加 -A 只看当前命名空间
[ ] 能读懂 Pending、Running、CrashLoopBackOff、ImagePullBackOff 与 READY 0/1 的含义
[ ] 知道 kubectl 只是 API server 的客户端，改动先写 etcd 再由节点组件落地
[ ] 会用 kubectl describe 打开对象的 Events 段，按倒序从最后几条读起
[ ] 能说清 K8s 负责调度与自愈，不负责打镜像、不替你写业务代码
[ ] 在练习目录里保留自己的 YAML 副本，敢改敢删，出问题先 describe 再动手
```
