---
title: RDMA 与 NCCL：多机训练到底快在哪
description: 远程内存直连与集合通信：网络前提与设备信息判读，关键日志行，集合通信带宽实测，网卡拓扑选择影响。
date: 2021-12-24
tags: [GPU,网络,Kubernetes]
---

### 起因：多机训练 GPU 空转，瓶颈不在算力而在机器间通信

分布式训练把模型切到多台机器多张 GPU 上，每步反向传播后要做集合通信同步梯度。初期 GPU 利用率上不去、步时忽长忽短，算力并不饱和，问题指向机器间网络：梯度走普通 TCP 以太网，复制、协议栈与串行化开销拖慢每一步。多机训练快不快，除单卡算力，很大程度取决于 RDMA 直连与集合通信库 NCCL 的链路质量。判断通信是否瓶颈，先确认网卡与 RDMA 能力，再看 NCCL 选了哪条链路，用带宽实测对比理论值。

### RDMA 与 RoCE 的基本前提

RDMA 允许一台机器直接读写另一台机器内存，绕过内核协议栈、不需要 CPU 介入复制，延迟低、带宽高。常见两类物理承载：InfiniBand 是专用高带宽网络，交换机与网卡配套；RoCE（RDMA over Converged Ethernet）在以太网上承载 RDMA，分 v1 与 v2，RoCEv2 基于 UDP/IP，可路由，部署更普遍。RoCE 要发挥性能，前提是无损以太网络：PFC 优先级流控、ECN 拥塞通知等配合配置，避免丢包与乱序；普通以太网默认会丢包，RDMA 重传会显著拖慢通信。

```bash
# 查看本机 RDMA 设备、端口状态与链路层
ibv_devinfo

# 查看端口速率、状态与物理链路（IB 设备）
ibstat

# 确认网卡是否支持 RDMA 与当前驱动
ls /dev/infiniband/
ethtool ens1f0 | grep -i speed
```

判读前提：设备状态 Active、端口速率达到预期（如 25Gb、100Gb），链路层正确对应 IB 或 Ethernet；只看到普通网卡而无 `/dev/infiniband` 设备，说明 RDMA 未就绪。容器或集群环境中，RDMA 设备要通过插件透传给 Pod，宿主与容器内都能看到设备才算可用。网络侧无损配置不到位时，应用层表现为带宽跑不满、偶发通信停顿，而不是明确报错。

### ibv_devinfo 判读与链路确认

`ibv_devinfo` 输出每个 RDMA 设备的硬件信息、端口状态、链路层与传输层能力。排障先确认设备存在且端口 Active，再核对端口速率与支持的传输类型；端口 Down 或速率协商偏低，通常是线缆、光模块、交换机配置或驱动问题。多网卡机器还要核对业务通信绑定的是哪一块网卡，避免 RDMA 流量误走普通以太口。

```bash
# 只看设备名、端口状态与链路层
ibv_devinfo | grep -E 'hca_id|state|link_layer|active'

# 查看 NCCL 实际识别到的网卡与设备（配合环境变量）
NCCL_DEBUG=INFO NCCL_IB_DISABLE=0 python3 -c "import torch; import torch.distributed as dist"
```

链路确认要点：NCCL 默认优先用 IB/RoCE 设备，若识别到的是普通以太网卡，可能回退到 TCP 通信，性能大幅下降。环境变量可指定 NCCL 使用的网卡名或设备，排除误绑定。多机之间要逐台核对设备状态，单机正常不代表跨机链路通；交换机端口、VLAN 与无损策略两侧一致，链路才能跑满。

### NCCL_DEBUG 关键日志行

打开 `NCCL_DEBUG=INFO` 后，NCCL 初始化阶段会打印探测到的网卡、选择的传输通道（IB、RoCE 或 Socket）、环与通道数量。判读日志重点看：是否选到预期 RDMA 设备，传输类型是不是 IB/InfiniBand 或 RoCE，有没有回退到 Socket；通道数与网卡数量、GPU 数量是否匹配。出现 `NET/Socket` 字样说明走了普通 TCP，需要排查设备识别与绑定。

```bash
# 单机初始化分布式进程，观察 NCCL 选路日志
NCCL_DEBUG=INFO NCCL_IB_DISABLE=0 \
  python3 -m torch.distributed.run --nproc_per_node=2 train.py 2>&1 | grep -iE 'nccl|net|ib|roce|socket|channel'

# 强制指定使用的网卡，排除误绑定
NCCL_SOCKET_IFNAME=eth0 NCCL_IB_HCA=mlx5_0 NCCL_DEBUG=INFO python3 train.py
```

日志里通道数过少，可能是只识别到一块网卡或 GPU 间拓扑未对齐；通信报错、超时也要在 NCCL 日志里找对应设备与链路。注意调试日志量大，定位问题时临时开启，正式训练关闭以免刷爆日志。NCCL 版本与驱动、CUDA 版本要匹配，版本不兼容会出现初始化失败或性能异常。

### all-reduce 带宽实测

判断通信链路是否达标，用 nccl-tests 做 all-reduce 带宽实测：固定数据量，测平均带宽、总线带宽与延迟，对比网卡理论速率。all-reduce 是训练中最频繁的集合通信，其带宽直接影响每步同步耗时。测试要在真实多机拓扑下跑，单机环回测不出跨机网络问题；不同数据量下带宽表现不同，小包看延迟、大包看带宽。

```bash
# 编译后在多机上运行 all_reduce_perf，指定 GPU 数与数据量
# 示例：每节点 8 卡，跨两机，测试 256MB 数据
./build/all_reduce_perf -g 8 -b 256M -e 256M -f 2

# 输出关注：Alg/Bus bandwidth、avg latency、带宽是否接近网卡理论值
```

实测判读：总线带宽达到理论速率的较高比例说明链路健康；带宽明显偏低，排查无损网络配置、线缆光模块、交换机拥塞与 NCCL 选路。延迟抖动大常对应丢包重传。把训练步时与通信测试对照：若 all-reduce 占每步时间比例高，扩容或优化网络比增加单卡算力更有效。测试记录不同消息量下的带宽曲线，作为集群网络容量基线。

### 网卡与拓扑选择对带宽的影响

通信带宽不只看网卡标称速率，还受拓扑结构影响：GPU 与网卡的直连关系、机器内 NVLink/PCIe 拓扑、交换机层级与收敛比，决定流量怎么走。同一节点内 GPU 优先走高速互联，跨节点才走 RDMA 网卡；如果 GPU 挂在与网卡不同的 PCIe 交换域，数据要经 CPU 中转，带宽打折。多机拓扑下，全连接还是胖树、网卡绑定位置、交换机上行带宽，都会影响实际可达带宽。

```bash
# 查看 GPU 与 CPU、网卡的拓扑关联
nvidia-smi topo -m

# 查看网卡 PCI 位置与驱动绑定
lspci | grep -i mellanox
```

拓扑选择原则：每节点网卡数量与 GPU 数量匹配，GPU 就近挂接网卡减少跨交换域；高带宽训练集群用无收敛或低收敛比拓扑，避免交换机上行成为瓶颈。规划集群时按通信量估算网卡速率与数量，而不是只看单卡算力。上线前逐节点核对拓扑，跨机跑通 nccl-tests，确认 NCCL 走 RDMA 且带宽达标，再开始正式训练。

| 检查项 | 异常信号 | 处理方向 |
| --- | --- | --- |
| RDMA 设备 | 无设备、端口 Down | 查驱动、线缆、光模块 |
| 网络无损 | 丢包重传、带宽抖动 | 核对交换机流控配置 |
| NCCL 选路 | 回退 Socket TCP | 查设备识别与网卡绑定 |
| 集合带宽 | 大包带宽明显偏低 | 查拓扑、拥塞与线缆 |
| 拓扑关联 | 跨交换域经 CPU 中转 | 调整 PCIe 与网卡布局 |

多机训练的性能优化顺序：先确认 RDMA 链路就绪，再让 NCCL 选对通道，用 all-reduce 实测验证带宽，最后结合拓扑判断是否需要调整网卡与交换机布局。通信瓶颈排除后，再回头看单卡算力、数据加载与模型计算是否还有优化空间。

### 本章要点

- RDMA 绕过内核协议栈直连内存，低延迟高带宽；RoCE 需无损以太网配合 PFC/ECN，普通默认以太网会丢包重传
- `ibv_devinfo`/`ibstat` 核对设备存在、端口 Active、速率与链路层；容器环境需把 RDMA 设备透传进 Pod
- `NCCL_DEBUG=INFO` 看选路：出现 Socket 说明回退 TCP，要查设备识别、网卡绑定与版本兼容
- 用 nccl-tests 的 all-reduce 实测总线带宽与延迟，对比网卡理论值，跨机拓扑下测试才有效
- 带宽受拓扑影响：GPU 与网卡就近挂接、节点内走高速互联、交换机低收敛比，避免上行与 PCIe 中转瓶颈
- 训练步时先对照通信占比，通信瓶颈优先优化网络与拓扑，再考虑单卡算力与数据加载
