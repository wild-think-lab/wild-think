---
title: Ceph 入门：分布式存储到底解决了什么问题
description: 三类组件角色与归置组规划，逐项解读集群状态、设备树和归置组统计里的异常信号，讲清副本与纠删码怎么选。
date: 2023-09-04
tags: [Ceph,对象存储,分布式]
---

### 起因：搭起一套集群，却说不清数据到底落在哪几块盘

小团队把几台服务器接上磁盘组成 Ceph，镜像能挂、对象能传，但没人说得清一个文件写到了哪几块盘、归置组是否均衡、告警指什么。出问题时只会看一句健康告警，分不清是容量不足、副本未对齐还是后台重平衡。Ceph 的门槛不在把命令跑起来，而在看懂组件分工、分布规则和状态信号。这篇讲三类组件角色、归置组规划，以及集群状态、设备树与归置组统计的判读；存储网络架构与备份体系另文展开。

### 三个组件：MON、OSD、MDS 各管一段

Ceph 把普通服务器磁盘聚合成统一存储池，对外提供块、对象、文件三类接口。理解集群先分清三个常驻组件的职责，故障时才知道去哪一层查：

- MON（Monitor）：维护集群地图，记录哪些 OSD 在线、数据大致分布在哪、成员关系如何。它不存业务数据，对延迟敏感，多台组成多数派投票。
- OSD（Object Store Daemon）：一块磁盘或一个存储设备对应一个 OSD，真正落数据、完成副本复制与重平衡。业务读写最终都落到 OSD 上。
- MDS（Metadata Server）：仅文件系统 CephFS 需要，负责目录与文件元数据；只用块存储或对象存储时不部署 MDS。

最小生产形态至少三台 MON 跨故障域分布，OSD 节点每台多块盘。不要把 MON 和重 IO 的 OSD 全压在一台机器上，那只是玩具集群，宿主机一坏投票与数据同时受影响。RBD 块给虚拟机挂盘，RGW 网关提供 S3 兼容对象接口，CephFS 是多客户端共享的文件系统，三者底层都走同一套 RADOS 对象存储。

### CRUSH 与 PG：数据落在哪，归置组怎么定

对象写入时不直接映射到某块盘，而是经过一层归置组做聚合。CRUSH 是数据分布算法：给定对象名与集群地图，算出它应该落在哪些 OSD 上，不依赖中心索引记录每个对象位置。

```
对象 → 哈希 → PG（固定数量）→ CRUSH → OSD 列表
```

中间加 PG 这一层是为了控制元数据规模：如果几亿对象各自直接映射 OSD，映射记录量无法维护；用 PG 聚合后，元数据只维护到 PG 级，扩容时迁移也按 PG 粒度进行。PG 数量按 OSD 规模估算，经验是每块盘约 100 个 PG，再除以副本数：`PG 总数 ≈ OSD 数量 × 100 / 副本数`。例如 12 块盘、3 副本，算得 400，向上取 2 的幂取 512。

PG 数定好之后尽量不要在生产上改。事后调整 PG 数会触发大规模重平衡，海量数据在 OSD 间搬运，期间占用网络与 IO、拉长恢复时间。规划时按未来扩容留余量，而不是盘加进来再回头补 PG。每 PG 覆盖的 OSD 数量也要均衡，否则单 OSD 承载过多 PG，故障恢复时成为瓶颈。

### ceph -s：集群状态逐项怎么读

`ceph -s`（等价 `ceph status`）是判断集群整体健康的第一眼看的命令，输出分几个区段，每一项对应一类状态：

```
$ ceph -s
  cluster:
    id     1a2b3c4d-...
    health HEALTH_WARN
    mon map    3 mons at {node1=...,node2=...,node3=...}
  services:
    mon: 3 daemons, quorum node1,node2,node3
    mgr: node1(active), standbys: node2
    osd: 12 osds: 11 up, 11 in
    mds: cephfs: {0=up}
  data:
    pools:   3 pools, 512 pgs
    objects: 18.40M objects, 68.2 TiB used
    pgs:     512 active+clean
    io:      2.3 KiB/s rd, 1.8 MiB/s wr, 1 op/s rd, 0 op/s wr
```

健康行 `HEALTH_OK / WARN / ERR` 是总览，WARN 不代表数据不安全，但要追具体告警。mon map 看 MON 数量与 quorum 是否齐全，MON 掉出多数派整个集群不可写。osd 行的 `up` 与 `in` 要分开看：up 表示进程活着，in 表示在集群里承接数据；两者数量不一致时，有 OSD 被标记 out 或正在恢复。pgs 行的 `active+clean` 表示归置组副本齐全、无未完成修复；出现 `recovering`、`backfilling`、`degraded` 都属于非正常稳态。data 区段的对象数与用量对照容量上限，判断是否接近满盘。

`ceph health detail` 会把 WARN 展开成具体告警条目，每条说明是哪个 PG、哪个 OSD 触发。只看总览不看 detail，等于知道"生病了"却不知道症状在哪。

### osd tree 与 pg stat：异常信号从哪来

定位到具体设备与归置组后，用设备树和 PG 统计下钻。设备树列出机架、节点、OSD 的层级与权重、在线状态：

```
$ ceph osd tree
ID  CLASS  WEIGHT    TYPE NAME        STATUS  REWEIGHT
-1  hdd    12.00000  root default
-2  hdd     4.00000      host node1
 0  hdd     1.00000          osd.0      up      1.00
 1  hdd     1.00000          osd.1      down    1.00
-3  hdd     4.00000      host node2
 2  hdd     1.00000          osd.2      up      1.00
```

某 OSD 显示 `down` 要先区分是磁盘故障、进程退出还是节点失联；同主机多块盘同时 down，更可能是节点或网络问题而非单盘。权重与容量不匹配、REWEIGHT 被临时调到 0，会导致数据分布偏斜。再看 PG 统计，确认哪些归置组不在 clean：

```
$ ceph pg stat
512 pgs: 507 active+clean, 4 active+recovering, 1 degraded;
18.40M objects, 68.2 TiB used
```

`degraded` 表示有副本缺失但仍能提供服务；`recovering`、`backfilling` 表示后台正在补副本。长期停留在 degraded 或 recovery 速率极低，要查 OSD 健康、网络带宽与磁盘 IO。PG 数量与 pools 规划对照前面的估算，PG 过少会让单 PG 过大、恢复慢，过多则元数据与调度开销上升。

### 副本与纠删码，以及什么时候别上 Ceph

冗余方式决定空间效率与写性能。三副本一份数据写三份，空间利用率约三分之一，写性能好、恢复开销小，适合虚拟机块存储与热数据；纠删码按 k+m 分片加校验，空间利用率高但写时要算校验、恢复要读多块盘，适合归档与冷对象。写入频繁、延迟敏感选副本；读多写少、容量敏感选纠删码。不要在一个池里混用两种，也不要把 RBD 放纠删码池，虚拟机随机 IO 会明显变慢。

网络是生产最容易踩的坑：客户端访问的 public 网与数据复制的 cluster 网必须分开，混在一起时一次重平衡就能把前台访问拖死。MON 对延迟敏感，不要和重 IO 的 OSD 混部。规模上只有两台服务器、只要简单文件共享，用本地复制或 NFS/SMB 更合适；团队没有余力掌握故障判断与演练，Ceph 的运维成本会超过收益。上生产前至少做一次拔盘、换盘、重平衡的完整演练，确认恢复时长在可接受范围内。

### 组件与信号判断表

| 观察到的现象 | 所在组件/环节 | 先核对的命令与方向 |
| --- | --- | --- |
| 健康 WARN，MON 掉出多数派 | MON 集群 | `ceph mon stat` 看 quorum 成员与节点连通 |
| 某 OSD down，其余在线 | OSD 磁盘或进程 | `ceph osd tree` 定位主机，查磁盘与服务状态 |
| PG 长期 degraded | 副本缺失未补齐 | `ceph pg stat` 与 `ceph health detail` 看缺失 PG |
| 后台持续 backfill、前台变慢 | 重平衡占带宽 IO | 区分复制网与公共网，观察 recovery 速率 |
| 容量利用率逼近上限 | 存储池容量 | 按池看用量与 OSD 剩余空间，规划扩容或清理 |
| 块存储延迟明显偏高 | 池冗余方式不当 | 确认 RBD 是否误放在纠删码池 |

### 本章要点

- MON 管集群地图与投票，OSD 落数据并复制，MDS 仅 CephFS 需要，故障先分清落在哪一层
- 对象经哈希进 PG，再由 CRUSH 算到 OSD；PG 数按 OSD 数量与副本数估算，定好后尽量不改
- `ceph -s` 逐项看健康、MON quorum、OSD up/in、PG 状态与用量，WARN 要再看 detail 展开
- 设备树定位 down 设备，PG 统计区分 degraded、recovering 与 clean，长期不收敛查网络与 IO
- 热数据用三副本，冷归档用纠删码，RBD 不放纠删码池
- 上生产前做过拔盘换盘重平衡演练，公共网与复制网分离，规模不足时不必强上 Ceph
