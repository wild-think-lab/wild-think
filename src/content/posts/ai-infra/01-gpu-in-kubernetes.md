---
title: GPU 怎么进 Kubernetes：一条版本链上的五个环节
description: 驱动、CUDA、运行时、插件、调度识别版本链，各环不匹配典型报错，宿主机与节点状态交叉验证方法。
date: 2021-09-21
tags: [GPU,Kubernetes,AI]
featured: true
---

### 起因：节点上卡明明在，Pod 里却用不上 GPU

机器物理插了 GPU，宿主机 nvidia-smi 也能看到，但起申请 GPU 的 Pod，里面要么找不到设备、要么报库版本不匹配。GPU 进 K8s 不是插卡就行，中间是环环相扣的版本链：驱动、CUDA、容器运行时、device plugin、调度识别，任何一环错位或没装上，上层都是 Pod 用不上卡。这篇按链逐环讲职责、典型报错，以及宿主机与节点状态交叉验证；调度、MIG 共享与利用率另文展开。

### 版本链总览：五个环节依次对上

从物理卡到容器内可用，顺序是：宿主机装 GPU 驱动，驱动决定支持的 CUDA 上限；容器镜像内 CUDA 运行时与驱动兼容；节点装容器运行时的 NVIDIA 工具包，让容器能挂载设备与库；device plugin 把 GPU 上报给 Kubernetes；调度器识别可分配的 GPU 资源。每一环为下一环提供接口，版本要互相兼容。

```text
物理 GPU → 宿主机驱动 → CUDA 运行时(镜像)
→ nvidia-container-toolkit → device plugin 上报 → 调度分配
```

排查顺序也按这条链从下往上：先确认宿主机识别到卡，再看运行时能否把设备带进容器，再看节点是否上报资源，最后看 Pod 能否分配。跳着排查容易在不相关的环节打转。版本兼容性记一条主线：驱动版本要覆盖镜像 CUDA 版本，新 CUDA 通常需要不低于它的驱动。

五个环节分布在不同层：驱动与运行时在节点系统，工具包与 device plugin 是集群组件，调度是 Kubernetes 自身。故障定位要分清是节点层问题还是集群层问题。新装环境按链条逐环验证，不要等 Pod 起不来再回头查每一环。

### 驱动与 CUDA：版本不匹配最先报什么

宿主机驱动是最底层，先在节点上确认驱动装好、卡被识别。`nvidia-smi` 能列出型号、显存、驱动版本即驱动层正常；命令不存在或报无法通信，说明驱动未装或加载异常。驱动版本决定兼容的 CUDA 上限，`nvidia-smi` 顶部显示的 CUDA 版本是驱动支持的最高版本，不是镜像里实际运行的版本。

容器镜像内的 CUDA 运行时要与驱动兼容：镜像 CUDA 版本高于驱动支持上限，启动时报库版本不匹配或找不到符号；镜像 CUDA 低于驱动通常可兼容。排障时分别确认节点驱动版本与镜像 CUDA 版本，对照兼容矩阵。应用框架（PyTorch、TensorRT 等）又依赖特定 CUDA 与驱动组合，三者版本一起核对。

```bash
# 节点宿主机查看驱动与支持的 CUDA 版本
nvidia-smi
```

驱动与内核版本相关：升级内核后驱动可能需要重新编译或加载。多卡节点先确认每张卡都被识别，个别卡缺失看硬件与 PCI 状态。镜像基于对应 CUDA 基础镜像构建，避免系统库与驱动版本混杂。驱动层问题解决前，上层 device plugin 与调度都无从谈起。

### 容器运行时：nvidia-container-toolkit

光有驱动还不够，普通容器运行时不会把 GPU 设备与库挂进容器。节点需要安装 NVIDIA 容器工具包（nvidia-container-toolkit），配置容器运行时识别 GPU：容器启动时按需把设备节点、CUDA 库、环境变量注入容器。没装工具包或运行时未配置，容器内看不到 `/dev/nvidia*`，也找不到 CUDA 库。

```bash
# 配置后验证运行时能识别 GPU（节点上执行）
nvidia-ctk runtime configure --runtime=containerd
```

工具包要与节点容器运行时（containerd 或 Docker）对应配置，改完重启运行时生效。验证方式：用一个基础 GPU 镜像手动起容器，容器内跑 `nvidia-smi`，能看到卡说明运行时注入正常。这一步在宿主机层面验证，不涉及 Kubernetes。

运行时配置错误常见于升级容器运行时后工具包配置被覆盖。多节点要逐台确认，不是只在控制节点装好。容器内看到设备但库路径缺失，检查挂载的 CUDA 库与环境变量。工具包版本与驱动、CUDA 同样保持兼容。

### device plugin：把 GPU 上报给集群

运行时能在单机容器里用卡之后，还需要 device plugin 把节点上的 GPU 数量与健康状态上报给 Kubernetes。device plugin 以 DaemonSet 跑在各节点，向 kubelet 注册 GPU 资源；调度时节点可分配的 GPU 数量才出现在节点状态里。没装 device plugin，节点上 `Allocatable` 看不到 GPU 资源，申请 GPU 的 Pod 一直 Pending。

```bash
# 查看节点上报的 GPU 可分配资源
kubectl describe node <node> | grep -i nvidia
```

device plugin 与节点驱动、运行时配合，本身不做驱动层工作。部署后确认对应 DaemonSet 在各 GPU 节点正常运行。节点上报资源数与物理卡数一致，卡被占用或健康异常时上报状态相应变化。不同 GPU 厂商有各自 device plugin，按硬件选择。

插件版本与 Kubernetes 版本兼容，升级集群时核对。Pod 申请资源的 key（如 `nvidia.com/gpu`）要与插件上报的资源名一致。节点资源为零先查插件是否运行、是否在该节点调度。device plugin 正常上报后，才进入调度分配环节。

### 调度识别：资源申请与节点可分配

调度器根据节点可分配资源与 Pod 申请做匹配。Pod 在 resources 里申请 GPU 数量，调度器挑选有富余 GPU 的节点；这一环只负责把 Pod 排到有卡的节点，不涉及具体调度策略、共享与利用率优化。申请数量超过节点可分配量、或没有节点满足，Pod 停在 Pending。

| 环节 | 验证命令/位置 | 典型报错 |
| --- | --- | --- |
| 驱动 | 节点 `nvidia-smi` | 命令不存在、无法与驱动通信 |
| CUDA 兼容 | 镜像版本对照驱动矩阵 | 库版本不符、找不到符号 |
| 运行时注入 | 手动容器内 `nvidia-smi` | 无 `/dev/nvidia*`、缺 CUDA 库 |
| device plugin | 节点 describe 看资源 | Allocatable 无 GPU，Pod Pending |
| 调度分配 | Pod 事件与节点资源 | 资源不足、无可调度节点 |

申请 GPU 的 Pod 要写对资源 key 与数量， requests 与 limits 一致。调度不上去先看事件：是资源不足、节点污点排斥，还是资源名写错。调度策略、MIG 切分共享、利用率画像属于另文范畴，这里只确认节点能被识别为 GPU 节点。

### 交叉验证：nvidia-smi 与节点状态对照

定位 GPU 问题时，宿主机命令与 Kubernetes 节点状态对照着看。宿主机 `nvidia-smi` 确认物理卡、驱动与显存占用；`kubectl describe node` 确认集群侧上报的可分配 GPU 与已分配量；进入运行中的 Pod 再跑 `nvidia-smi`，确认容器内实际可见。三层一致说明链路通畅，任一层对不上就定位到对应环节。

```bash
# 容器内确认可见 GPU
kubectl exec -it <gpu-pod> -- nvidia-smi
```

节点宿主机有卡但节点资源为零：问题在 device plugin 或运行时上报；节点有资源但 Pod 内看不到卡：问题在运行时注入或镜像环境。Pod 内 `nvidia-smi` 与宿主机型号、数量对照，确认分配到的是预期卡。驱动版本在宿主机与容器内分别核对，避免镜像带旧库。

巡检把三层检查做成固定清单：节点驱动、插件状态、Pod 内可见性。新节点上线先跑通整条链再纳管。问题记录到对应环节，便于同类故障快速定位。版本链任一环升级后，回归验证容器内可用性。

### 本章要点

- GPU 进 K8s 是一条版本链：驱动 → CUDA 运行时 → 容器工具包 → device plugin → 调度识别，逐环兼容
- 宿主机先 `nvidia-smi` 确认驱动与卡；驱动支持的 CUDA 上限要覆盖镜像 CUDA 版本，框架依赖一并核对
- nvidia-container-toolkit 把设备与库注入容器；手动起容器验证容器内 `nvidia-smi`，未配置则无设备无库
- device plugin 以 DaemonSet 上报 GPU 资源；节点 Allocatable 看不到 GPU 先查插件运行与资源名
- 调度只做资源匹配；Pod Pending 看事件区分资源不足、污点排斥或资源名写错，共享与利用率另文讨论
- 用宿主机 `nvidia-smi`、节点 describe、Pod 内 `nvidia-smi` 三层交叉验证，对不上的那层即故障环节
