---
title: 节点 NotReady 与资源压力：K8s 侧的五层排查
description: 从节点条件判定链入手，查 kubelet 与运行时、磁盘压力回收，理清污点驱逐顺序，以及恢复后实例为何不回迁。
date: 2025-12-27
tags: [Kubernetes,排障,磁盘]
---

### 起因：节点变 NotReady，上面的 Pod 一个个被赶走

一台节点突然变 NotReady，上面的 Pod 陆续被赶到其他节点，业务抖动。故障可能出在 kubelet、运行时、磁盘内存压力或网络层，直接重启往往掩盖根因。排查自上而下：先看 Conditions 报哪种压力，再下钻 kubelet 日志与运行时，确认资源占用与驱逐动作，最后看恢复后调度。这篇讲判定链、kubelet 与运行时排查、磁盘压力与镜像回收、污点与驱逐顺序、Pod 回迁条件；网络插件问题另文展开。

### NotReady 判定链：从 Conditions 入手

节点状态由一组 Conditions 汇总，先看哪一项异常，决定下钻方向：

```
$ kubectl describe node worker-1 | grep -A5 Conditions
Conditions:
  Type             Status  LastHeartbeatTime
  MemoryPressure   False
  DiskPressure     False
  Ready            False
```

Conditions 包括 Ready、MemoryPressure、DiskPressure、PIDPressure 与网络相关状态。Ready 为 False 通常伴随某一压力条件或 kubelet 上报异常。LastHeartbeatTime 停止更新，说明 kubelet 与控制面失联或节点本身不可达。先记录异常条件类型与时间，再登录节点看本机状态，避免只凭控制面侧判断。

Conditions 的状态变化时间与原因一并记录，能看出压力是突发还是长期累积。PIDPressure 表示进程数接近上限，通常与泄漏的短生命周期进程有关。网络相关条件异常时，节点与控制面、Pod 网络不通，现象上类似 kubelet 失联，需区分是代理问题还是节点离线。

节点与控制面的心跳间隔、证书有效期纳入日常巡检，提前发现即将过期的证书与时间偏差。Conditions 长时间不更新时，先确认控制面能否看到该节点，再登录本机判断 kubelet 是停止还是失联。

### kubelet 与容器运行时排查

登录节点后先看 kubelet 服务状态与日志：

```
$ journalctl -u kubelet --since "30 min ago" | tail -50
$ crictl ps -a | head
```

kubelet 是节点与控制面通信的代理，服务未运行、反复重启或证书过期，都会让节点上报 NotReady。日志里找启动失败、认证错误、运行时连接失败等关键字。容器运行时（containerd 或 docker）无响应时，kubelet 无法管理容器，`crictl` 连不上或列表为空。确认运行时服务状态与套接字连通，再看节点上容器是否正常退出。

证书过期、节点时间与控制面偏差过大，也会导致 kubelet 认证失败上报异常。系统服务被手动停止或配置文件改错，重启后起不来；对照健康节点的 kubelet 配置排查差异。运行时磁盘损坏、套接字权限异常会让 crictl 无法连接，先确认运行时进程存活与套接字路径。

### 磁盘压力与镜像回收

DiskPressure 多由磁盘占满触发：容器镜像、可写层、日志与 emptyDir 占用节点磁盘。kubelet 在磁盘不足时按驱逐策略回收镜像与 Pod。

```
$ crictl images
$ df -h /var/lib/containerd
```

先看磁盘各目录占用，区分是镜像堆积、容器日志还是业务数据写满。未使用镜像可由运行时回收，持续增长的容器日志要配日志轮转。磁盘压力未解除前，新 Pod 不会调度到该节点；清理后观察 DiskPressure 是否转 False。节点磁盘分区与 kubelet 配置的镜像、日志路径要对应，避免数据写到未被监控的分区。

emptyDir 与容器可写层占用也计入节点磁盘，临时数据写满目录同样触发压力。清理镜像前确认没有正在使用的容器依赖该镜像。日志不轮转的应用会持续写满节点盘，需在应用或节点侧配置收集与截断。磁盘接近阈值时 kubelet 按配置回收镜像与驱逐 Pod，优先释放可重建的工作负载。

kubelet 与运行时版本、证书与网络插件状态相互关联，节点组件异常时按依赖顺序逐层确认。日志里反复出现拉取镜像失败、容器创建失败等记录，结合运行时与镜像仓库连通性判断。磁盘压力解除后观察 Conditions 是否自动清除，状态未更新再重启对应组件。

### taint 与驱逐顺序

节点压力达到阈值后，kubelet 按 QoS 等级驱逐 Pod：优先驱逐低优先级、可被重建的 Pod，关键业务 Pod 靠 requests/limits 与优先级保护。驱逐顺序结合内存、磁盘等信号与 Pod 优先级，不是先到先得。

QoS 分三档：requests 与 limits 相等为保证级，只设 requests 为可压缩级，两者都未设为最低档。资源紧张时最低档最先被驱逐，因此关键服务要配好 requests 与 limits。优先级越高越晚被驱逐，配合 QoS 决定牺牲顺序。驱逐事件记录在节点事件与 Pod 状态里，可对照确认被赶的是哪一类工作负载。

节点被打上 taint 后，不匹配 toleration 的 Pod 不会调度上来；手动维护节点时也会加不可调度污点。排查 Pod 被赶走时，看节点 taint、Pod 容忍度与驱逐事件，确认是压力驱逐还是主动 cordon。驱逐后 Pod 在其他节点重建，原节点上残留的容器与镜像按回收策略清理。

### 节点恢复后 Pod 回迁

节点恢复 Ready 后，Pod 不一定自动迁回：已在其他节点稳定运行的 Pod 不会为了均衡主动漂移，除非有重平衡策略或新的调度需求。节点上残留的 taint、污点未解除，Pod 也不会调度上来。

```
$ kubectl describe node worker-1 | grep -i taint
$ kubectl get pods -A -o wide | grep worker-1
```

确认节点 taint 已清除、资源充足后，新创建或重建的 Pod 才会优先调度上来；要把已有 Pod 迁回，需主动滚动重建或依赖调度均衡。恢复后观察节点心跳、运行时与磁盘状态稳定一段时间，再解除维护状态。网络插件与容器运行时未恢复正常时，节点即使 Ready 也可能起不起新 Pod。

节点恢复后先观察资源水位与 Pod 运行状态，再确认调度策略是否把新 Pod 安排回原节点。亲和性与反亲和性约束、污点容忍都会影响回迁位置，不一定回到故障节点。回迁过程中关注新起 Pod 的就绪状态与健康检查，避免节点刚恢复又被压垮。

调度还受 Pod 亲和性、反亲和性、污点容忍与资源余量约束，节点空闲不代表 Pod 一定能落上来。回迁前确认节点资源足以容纳目标 Pod，镜像可在该节点拉取。节点反复 NotReady 要排查底层硬件、系统盘与运行时稳定性，不能只靠重启恢复。恢复过程保留事件与日志，事后判断是瞬时压力还是持续性故障。

### 现象判断表

| 现象 | 判断 | 下一步 |
| --- | --- | --- |
| Ready=False，MemoryPressure=True | 节点内存压力 | 看内存占用与被驱逐 Pod |
| DiskPressure=True | 磁盘空间不足 | 查镜像、日志与容器层占用 |
| kubelet 未运行或反复重启 | kubelet 服务异常 | journalctl 看报错、证书与运行时连接 |
| crictl 连不上或列表为空 | 容器运行时无响应 | 查运行时服务状态与套接字 |
| 节点恢复后 Pod 不回迁 | taint 或调度约束限制 | 看节点污点与 Pod 容忍、亲和性 |

### 本章要点

- 先看 describe node 的 Conditions 定位压力类型，再登录节点下钻，不只凭控制面侧判断
- kubelet 日志查服务、认证与运行时连接，crictl 确认运行时与容器状态
- DiskPressure 先区分镜像、日志与业务数据占用，清理后观察压力条件是否解除
- 驱逐按 QoS 与优先级进行，关键 Pod 靠 requests/limits 与优先级保护
- 节点恢复后已有 Pod 不自动回迁，需清除 taint 并主动重建或等新调度
- 网络插件与运行时未恢复时，Ready 也可能起不起新 Pod，恢复后观察稳定再解除维护
