---
title: GPU 驱动与 CUDA 基础：nvidia-smi 之外的八个命令
description: GPU 与 CUDA：驱动工具包版本矩阵，显卡状态与拓扑读法，容器 GPU 挂载，版本不匹配报错。
date: 2025-05-03
tags: [AI,GPU,排障]
---

### 起因：训练容器起不来，CUDA 版本和驱动对不上，报错信息看不懂

一台 GPU 服务器跑训练容器，启动即报 CUDA 错误；驱动版本、Toolkit 镜像和可见卡配置没对齐，报错指向版本不兼容却不知改哪层。复盘发现排障常卡在概念混淆：驱动、Toolkit、运行时各自负责什么，nvidia-smi 字段怎么读，拓扑与隔离怎么看。GPU 与 CUDA 是 AI Infra 入门门槛，把版本矩阵、命令字段、容器挂载和典型报错讲清，环境问题才能逐层定位，而不是反复重装镜像试错。

### 驱动与 Toolkit 版本矩阵

NVIDIA 环境分两层：显卡驱动（Host Driver）装在宿主机内核层，暴露设备与基础能力；CUDA Toolkit 是编译与运行时工具集，随容器镜像或开发环境带入。驱动向后兼容一定版本范围内的 Toolkit，但 Toolkit 版本不能高于驱动支持的上限；`nvidia-smi` 右上角显示的是驱动支持的最高 CUDA 版本，不是系统已装的 Toolkit 版本。

```bash
# 宿主机查看驱动版本与支持的最高 CUDA
nvidia-smi
# 典型头部：Driver Version: 535.129.03   CUDA Version: 12.2

# 容器内查看 CUDA Toolkit 版本
nvcc --version
# 典型输出：Cuda compilation tools, release 12.1, V12.1.105
```

版本匹配原则：先确认宿主机驱动版本与可兼容 CUDA 上限，再选对应或更低版本的 Toolkit 镜像；驱动升级影响整机，Toolkit 随镜像切换。常见误区：把 `nvidia-smi` 显示的 CUDA 版本当作容器内编译版本，两者不一致时以 `nvcc --version` 与运行时报错为准。多镜像共享同一宿主机驱动时，所有 Toolkit 版本都要落在驱动兼容范围内；驱动升级前先查兼容表，避免新驱动不再支持旧 Toolkit 导致整机镜像不可用。

### nvidia-smi 字段怎么读

`nvidia-smi` 表格每行一张卡，关键字段：显存占用（MiB）、GPU 利用率（GPU-Util）、温度、功耗、功率上限、持久化模式与进程列表。显存满但利用率低，可能是模型常驻显存而计算未跑；利用率高看是否在满载训练。

```bash
# 持续刷新查看每张卡状态
nvidia-smi -l 2

# 查看每张卡上的进程
nvidia-smi --query-compute-apps=gpu_uuid,pid,used_memory --format=table
```

判读组合：显存占用看模型与批次是否过大；GPU-Util 看计算是否饱和，数据加载慢会导致利用率波动；温度与功耗触顶会降频影响性能。进程列表对不上 PID 时，核对容器命名空间与权限。`nvidia-smi` 是宿主机视角，容器内能否看到卡取决于运行时配置，不是命令本身。显存碎片也会表现为"总量没满却分配失败"，长周期训练后重启进程可回收碎片；利用率长期偏低要查数据加载、CPU 预处理是否成为瓶颈。

### 拓扑与多卡互联

多卡训练要看卡间互联拓扑，决定通信瓶颈。`nvidia-smi topo -m` 输出拓扑矩阵，标注卡之间连接方式：NVLink、PCIe、交换机等；跨节点或走 PCIe 的卡间通信带宽低于 NVLink，分布式训练要把高互联的卡安排在同组。

```bash
# 查看 GPU 拓扑矩阵
nvidia-smi topo -m
# 矩阵交叉格标注：NV# 为 NVLink，PIX/PHB/NODE 为 PCIe 不同层级
```

矩阵行列对应各卡，交叉格标注连接等级（如 NV#、PIX、PHB、NODE）。规划训练任务时，同机多卡优先选 NVLink 互联组；拓扑差的组合会让集合通信成为瓶颈。结合机器 PCIe 插槽分布判断物理位置，避免任务调度把跨槽位、跨 NUMA 的卡分到一组。拓扑信息在加卡、换槽位后重新采集；多机训练还要看节点间网络（RDMA/网卡）带宽，机内拓扑好不等于跨机通信快。

### 容器 GPU 挂载与可见设备

容器默认看不到 GPU，需通过 NVIDIA 容器运行时挂载。`--gpus all` 把宿主机所有卡挂进容器；用 `NVIDIA_VISIBLE_DEVICES` 环境变量指定可见卡号，实现单卡隔离与多容器分卡使用。

| 层级 | 负责什么 | 常见误区 |
| --- | --- | --- |
| 宿主机驱动 | 暴露显卡设备与基础能力，整机共享 | 以为容器内要单独装驱动 |
| CUDA Toolkit | 编译与运行时库，随镜像带入 | 把 nvidia-smi 版本当成 Toolkit 版本 |
| 运行时挂载 | 把设备与库透传进容器 | 未装运行时却传 --gpus 参数 |
| 可见设备隔离 | 限定容器能看到的卡号 | 多容器争用同一张卡抢显存 |

```bash
# 挂载全部 GPU
docker run --gpus all nvidia/cuda:12.x-base nvidia-smi

# 只把 0、1 号卡给容器
docker run --gpus '"device=0,1"' nvidia/cuda:12.x-base nvidia-smi

# 或用环境变量控制可见设备
docker run -e NVIDIA_VISIBLE_DEVICES=0,1 nvidia/cuda:12.x-base nvidia-smi
```

隔离注意：卡号在宿主机与容器内可见编号要核对；多容器争用同一张卡会抢显存与算力，规划时按卡分配。训练任务对显存和算力要求高，尽量单卡单容器；推理服务吞吐要求高时才考虑多实例共享一张卡，并监控显存碎片与利用率波动。宿主机驱动升级会影响所有容器，升级前在测试机验证 Toolkit 镜像兼容，再分批滚动，避免整机环境同时失效。容器内驱动由宿主机提供，镜像只带 Toolkit；宿主机没装 NVIDIA 运行时，`--gpus` 参数无法生效。`NVIDIA_VISIBLE_DEVICES=none` 可显式关闭 GPU 挂载，避免基础镜像误带设备。

### CUDA 版本不匹配的真实报错

版本不匹配有两类典型表现：一是驱动太旧，容器内运行 CUDA 程序报驱动版本不足、初始化失败；二是编译 Toolkit 版本与运行时库不一致，报 CUDA 库版本不匹配。报错通常指明需要的最低驱动或缺失的库版本。

```text
# 典型报错示例（按实际环境对照）
- "CUDA driver version is insufficient for CUDA runtime version"：驱动低于 Toolkit 要求，需升级宿主机驱动或降 Toolkit 镜像
- "version libcudart.so mismatch"：运行时库与编译版本不一致，核对镜像 Toolkit 与依赖库版本
- 容器内 nvidia-smi 找不到：运行时未装好或未传 --gpus 参数
```

排查顺序：先在宿主机确认驱动与卡正常；再核对容器镜像 Toolkit 版本是否在驱动兼容范围内；然后检查 GPU 挂载与可见设备；最后查程序链接的 CUDA 库路径。不要一报错就重装驱动，先分清是驱动、Toolkit 还是容器配置问题。环境变更（升级驱动、换镜像）后跑一次最小 CUDA 程序验证可用性，再上训练任务；库路径冲突时检查镜像内是否混入多版本 CUDA 库，`ldconfig` 与环境变量 PATH 指向要一致。

### 本章要点

- 宿主机驱动向下兼容范围内的 Toolkit；`nvidia-smi` 显示的是驱动支持上限，容器内版本以 `nvcc --version` 为准
- 显存占用看模型常驻与批次大小，GPU-Util 看计算是否饱和；温度功耗触顶会降频，进程列表核对命名空间
- `nvidia-smi topo -m` 看卡间互联，多卡训练优先组 NVLink 高互联卡，避免集合通信瓶颈
- 容器用 `--gpus all` 或 `device=0,1`、`NVIDIA_VISIBLE_DEVICES` 隔离分卡；同卡多容器会争用显存与算力
- 驱动不足报 driver insufficient，库不一致报 libcudart mismatch；排查先宿主机、再镜像版本、后挂载配置
- 环境变更后跑最小 CUDA 程序验证，再上训练；不盲目重装驱动试错
