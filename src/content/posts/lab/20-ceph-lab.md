---
title: 实验：三节点 Ceph 集群与 OSD 故障演练
description: 用 cephadm 搭三节点最小集群，创建三副本池并核对容量账，再停掉一个 OSD 观察 degraded 与回填恢复。
date: 2025-10-27
tags: [实验, Ceph, 存储, 故障演练]
---

### 目标：三节点跑起 HEALTH_OK 集群，停掉 OSD 后观察降级与恢复

这个实验用 cephadm 搭一套三节点最小可用 Ceph 集群，验证三件事：

1. 首个节点 bootstrap 出监控与管理服务，其余节点加入后自动部署守护进程；
2. 可用磁盘自动纳入为 OSD，三副本池创建后数据按三副本放置；
3. 停掉一个 OSD 后对象进入 degraded 状态，故障排除并恢复服务后经过回填回到 HEALTH_OK。

新版本 Ceph 官方推荐 cephadm 做部署与编排；旧的 `ceph-deploy` 已不在新版本维护范围内，实验环境不要再按旧文档用它。

### 环境与前提

```text
三台节点：10.0.0.11、10.0.0.12、10.0.0.13，操作系统为受支持的 Linux 发行版
各节点可联网拉取 Ceph 安装源，时间已同步，SSH 互信按 cephadm 要求配置
每台节点至少一块空闲磁盘用于 OSD，磁盘上无保留数据
容器运行时（containerd 或 Docker）已安装，cephadm 通过容器方式部署守护进程
```

三节点是三副本能容忍单节点故障的最小规模：三个副本分别落在不同节点上，一个节点整体离线时其余两个仍保有完整对象。实验用虚拟机即可，但每台节点的磁盘要分开；同一块磁盘挂多个 OSD 只在教学演示中成立，生产部署要求物理盘或独立块设备隔离。

### 步骤一：bootstrap 首节点并加入其余主机

在 10.0.0.11 上以 root 执行 bootstrap，指定本机监控 IP：

```bash
cephadm bootstrap --mon-ip 10.0.0.11
```

命令完成后会输出 dashboard 地址、登录口令以及一条把后续节点加入集群的指引。把另外两台节点加入主机清单：

```bash
ceph orch host add 10.0.0.12
ceph orch host add 10.0.0.13
```

节点加入后，Ceph 编排器会在其上部署所需的守护进程。确认三台主机都在清单中：

```bash
ceph orch host ls
```

### 步骤二：纳入 OSD 并核对集群状态

让编排器把所有可用空闲磁盘自动纳入为 OSD：

```bash
ceph orch apply osd --all-available-devices
```

这条策略会扫描各节点尚未被占用的磁盘并创建 OSD。执行后查看 OSD 分布与集群整体状态：

```bash
ceph osd tree
ceph -s
ceph df
```

`ceph osd tree` 按节点列出 OSD 编号与状态；`ceph -s` 看集群健康度与监控、OSD 数量；`ceph df` 看存储池的总容量与已用空间。刚部署完成时，健康状态应从回收中的中间状态收敛到 `HEALTH_OK`。

### 步骤三：创建三副本池

创建池时指定 PG 与 PGPG 数量，副本数单独设置：

```bash
ceph osd pool create mypool 32 32
ceph osd pool set mypool size 3
```

`size 3` 表示每个对象保留三个副本。三节点三副本的容量账要提前算清：写入一份数据实际占三份磁盘，可用容量约为裸容量的三分之一。例如三块 1TB 磁盘合计裸容量 3TB，三副本下可存放的有效数据约 1TB，剩余空间被副本与元数据占用；不要按裸容量规划业务数据量。

### 验证：预期看到什么

集群正常时：

- `ceph -s` 输出 `HEALTH_OK`，MON 数量为三，OSD 数量与节点磁盘数一致；
- `ceph osd tree` 中各 OSD 状态为 `up`；
- `ceph df` 中 `mypool` 的 `size` 显示为 3，已用空间随写入增长。

在池里写入一个测试对象，再查看对象的放置位置，确认副本分布在不同节点上：

```bash
echo ceph-lab-test | rados -p mypool put test-object -
rados -p mypool ls
```

若 `ceph -s` 长时间停在非 OK 状态，先看 `ceph health detail` 给出的具体告警，常见是磁盘未被识别、节点网络不通或守护进程尚未部署完成。

### 故障演练：停掉一个 OSD

先记录 OSD 编号，挑一个节点上的 OSD 停止服务：

```bash
systemctl stop ceph-osd@1
```

随后观察集群状态：

```bash
ceph -s
ceph osd tree
```

预期看到该 OSD 标记为 down，健康信息提示有 OSD 离线；原本落在该 OSD 上的对象缺少副本，进入 `degraded` 降级状态，集群会在剩余 OSD 上补齐副本。这时集群仍可读写，但冗余度已经下降，不能再容忍第二处故障。

排除磁盘或进程问题后恢复 OSD：

```bash
systemctl start ceph-osd@1
ceph -s
```

OSD 回到 `up` 后，集群把这段时间缺失的副本回填回去，状态显示 `backfilling`；回填完成后对象副本数重新对齐，健康状态回到 `HEALTH_OK`。回填期间观察 `ceph df` 与网络、磁盘 IO，确认恢复过程没有把剩余节点压垮。

### 判断表：什么规模值得上 Ceph

| 场景 | 存储选择 | 依据 |
| --- | --- | --- |
| 三台以上节点、需要横向扩展的分布式块/对象存储 | Ceph 集群 | 容量与性能随节点线性扩展，副本与故障转移内置 |
| 单机或两机、磁盘数量有限 | 本地 RAID 或 NAS | 规模小，Ceph 的部署与运维成本超过收益 |
| 单一业务、数据量不大、无跨节点扩容需求 | 磁盘阵列加共享目录 | 维护简单，不必引入分布式存储体系 |
| 对容量成本敏感、可接受单副本或纠删码 | 评估 Ceph 纠删码池 | 三副本占三份空间，纠删码按编码比例降低冗余开销 |
| 三节点环境必须三副本 | 预留裸容量约为有效数据三倍 | 三副本可用容量约裸容量三分之一 |
| 需要统一块设备、对象与文件接口 | Ceph 可分别提供 RBD、RGW、CephFS | 接口形态按业务选取，不要把三类接口混在一个池里 |

### 本章要点

- 三节点是三副本容忍单节点故障的最小规模，`cephadm` 是新版本部署方式
- `bootstrap --mon-ip` 起首节点，`ceph orch host add` 加入其余节点后自动部署守护进程
- `ceph orch apply osd --all-available-devices` 自动纳盘，`ceph -s`、`ceph osd tree`、`ceph df` 核对状态
- 三副本池用 `size 3` 设置，可用容量约为裸容量三分之一，容量规划按此换算
- 停 OSD 后对象 degraded、集群补齐副本；恢复后经 backfilling 回填再回到 HEALTH_OK
- 小规模单机或两机场景直接用 RAID/NAS，Ceph 的价值在多节点横向扩展时才体现
