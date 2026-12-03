---
title: LVM 与 RAID：盘坏了、满了、要扩的时候怎么办
description: LVM 与软 RAID：卷创建与在线扩容，mdadm 建阵列和坏盘重建，扩容失败原因、云盘重扫与元数据恢复。
date: 2025-03-22
tags: [Linux,存储,磁盘]
---

### 起因：数据盘写满，扩到一半 df 里的容量没变

凌晨告警 /data 用量到 95%，值班挂了新盘把逻辑卷扩上去，lvs 里空间变大了，但 df 还是老容量，业务写不进。排查发现只扩了逻辑卷，没扩文件系统；XFS 与 ext4 扩展命令不同，顺序错了会出事。另一次数据盘亮红灯，阵列降级后没人记得替换流程，重建时还担心再坏一块。本篇走一遍 LVM 创建、在线扩容、mdadm 建阵列与坏盘重建命令，整理扩容失败原因、云盘重扫与元数据兜底，重点是看什么输出、什么顺序不能反。

### LVM 三层结构与创建命令

LVM 把物理盘抽象成三层：PV（物理卷）→ VG（卷组，多块盘合池）→ LV（逻辑卷，可扩可缩）。先在块设备上建 PV，把 PV 加入 VG，再从 VG 切出 LV，最后在 LV 上建文件系统并挂载。

```bash
# 三块新盘初始化物理卷
pvcreate /dev/sdb /dev/sdc /dev/sdd

# 建卷组 vg0，把三块 PV 加入
vgcreate vg0 /dev/sdb /dev/sdc /dev/sdd

# 从 VG 切出 100G 逻辑卷 lvdata
lvcreate -L 100G -n lvdata vg0

# 建文件系统并挂载
mkfs.xfs /dev/vg0/lvdata
mount /dev/vg0/lvdata /data
```

查看状态分别用 `pvs`、`vgs`、`lvs`：`vgs` 里看 VFree（卷组剩余空间），`lvs` 看 LV 大小与所属 VG。能在线扩容是 LVM 相对传统分区的最大价值，但前提是文件系统类型支持在线扩展——XFS 只能扩不能缩，ext4 才可缩。

创建前先规划命名：VG 按用途命名（如 vg-data），LV 按业务命名，避免日后一堆 `lv01` 分不清用途。块设备选型确认是整盘还是分区：整盘建 PV 不再分区，已有分区则在分区上建 PV。多块盘加入同一 VG 后，条带与镜像策略在创建 LV 时指定，默认线性分配；把不同性能的盘混在一个 VG 里，读写会被最慢的盘拖累，规划时按介质分层。

### 在线扩容：lvextend -r 与文件系统扩展

扩容标准三步：新盘加入 VG → 扩 LV → 扩文件系统。最省事的做法是用 `lvextend -r`，它在扩展逻辑卷后自动调用对应文件系统的扩展工具。

```bash
# 新盘初始化并加入卷组
pvcreate /dev/sde
vgextend vg0 /dev/sde

# 扩展 LV 并自动扩展文件系统（-r/--resizefs）
lvextend -r -l +100%FREE /dev/vg0/lvdata

# 若不用 -r，按文件系统分别执行
xfs_growfs /data              # XFS：按挂载点扩展
resize2fs /dev/vg0/lvdata    # ext4：按设备扩展
```

"扩了 LV 但 df 没变"基本都是漏了第三步。注意 XFS 用 `xfs_growfs` 接挂载点，ext4 用 `resize2fs` 接设备节点，两者不能混用。缩容只在 ext4 上可行，且顺序必须是先卸载、检查文件系统、缩文件系统、再缩 LV；反过来会让文件系统越过 LV 边界造成数据损坏。XFS 不支持缩容，规划时就要留足空间。

### mdadm 创建与 RAID 级别取舍

软 RAID 用 `mdadm` 管理， `/proc/mdstat` 是实时状态窗口，`mdadm --detail` 看阵列详情。

```bash
# 四块盘建 RAID10，阵列设备 /dev/md0
mdadm --create /dev/md0 --level=10 --raid-devices=4 /dev/sd[b-e]

# 查看状态与重建进度
cat /proc/mdstat
mdadm --detail /dev/md0
```

级别取舍按容错、容量与写负载权衡：RAID0 无容错，只用于临时测试；RAID1 两块盘镜像，可用一半，适合系统盘；RAID5 三块起、容错一块，可用 `(n-1)/n`，读多写少的归档可用，但写惩罚为四次 I/O 每写，写密集场景性能差；RAID6 容错两块，适合大容量归档；RAID10 四块起、每组镜像再条带，可用一半，数据库等写密集场景优先。大容量盘重建时间长，RAID5 重建期间再坏一块即全丢，生产数据库优先 RAID10，大容量归档用 RAID6。

### 盘坏：降级、替换与重建

一块盘故障后阵列进入降级状态，先标记故障盘、移除，插入新盘后加入阵列触发重建。

```bash
# 标记故障盘并从阵列移除
mdadm /dev/md0 --fail /dev/sdc
mdadm /dev/md0 --remove /dev/sdc

# 换新盘后加入，开始重建
mdadm /dev/md0 --add /dev/sdc
cat /proc/mdstat    # 看 rebuild 进度与剩余时间
```

重建期间阵列性能明显下降，这是正常现象；可通过 `sync_speed_max` 调整同步速度，权衡重建时长与业务负载。替换前确认新盘容量不小于原盘、分区表一致；重建未完成前不要再动其他盘，定期查看进度。硬件 RAID 卡的换盘流程在控制器侧完成，系统里看到的是逻辑盘，原理相同：先确认告警盘位，替换后观察重建状态。

### 扩容失败常见原因与兜底

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 扩完 LV，df 容量没变 | 漏扩文件系统 | 确认是否执行 xfs_growfs/resize2fs |
| VG 没有可扩空间 | 卷组 VFree 为 0 | `vgs` 看剩余，先 pvcreate 加盘再 vgextend |
| 扩了分区但 LV 没变 | 块分区扩了，逻辑卷仍在旧分区上 | `parted` 扩分区后执行 `pvresize` |
| 云盘扩容后系统内还是老大小 | 操作系统未重扫块设备 | 触发 `rescan` 后再看 `lsblk` |
| pvs 报找不到设备 UUID | LVM 元数据损坏 | 从 `/etc/lvm/backup` 用 vgcfgrestore 恢复 |

云环境下云盘在控制台扩容后，系统内核未必立即感知，需要重扫：

```bash
# 重扫单个 SCSI 盘
echo 1 > /sys/class/block/sdb/device/rescan
lsblk
```

分区扩大后还要 `pvresize /dev/sdb1` 才能让 PV 识别新容量。LVM 元数据定期备份到 `/etc/lvm/backup`，metadata 损坏报 `Couldn't find device with uuid` 时，先备份现状再用 `vgcfgrestore` 恢复，不要直接重建覆盖。

### 健康检查与监控

每次操作前后各记录一次状态，便于对比：扩容前 `df -h /data; lvs; vgs; pvs`，扩容后再跑一遍；RAID 健康看 `cat /proc/mdstat` 与 `mdadm --detail` 的 State、Active 行。监控要覆盖：卷组剩余空间、逻辑卷用量、阵列 Degraded 状态、重建进度与磁盘 SMART 告警。VG 预留约一成空间便于应急，盘位、线缆与控制器故障也要纳入排查，不要只盯单块盘。

定期检查磁盘 SMART 健康度，坏道、重映射扇区、温度异常在阵列降级之前就会有迹象；大容量盘优先监控预测性故障。重建与扩容避开业务高峰，I/O 密集操作会拉长响应时间；操作前确认数据已备份，扩容只解决空间问题，不替代备份策略。多盘同批次上线要留意固件与寿命一致，避免一批盘同时进入老化期。

### 本章要点

- LVM 三层为 PV→VG→LV，创建顺序 pvcreate、vgcreate、lvcreate，状态分别用 pvs/vgs/lvs 查看。
- 在线扩容走"加盘入 VG、扩 LV、扩文件系统"三步，`lvextend -r` 自动扩 fs；XFS 只能扩，ext4 缩容必须先缩文件系统再缩 LV。
- mdadm 用 `--create` 建阵列，`/proc/mdstat` 看状态；写密集数据库优先 RAID10，大容量归档用 RAID6，慎用 RAID5。
- 坏盘按 fail、remove、add 流程替换，重建期间性能下降属正常，未重建完成前不再动其他盘。
- df 不变先查是否漏扩文件系统，VG 无空间先加 PV，云盘扩容后要 rescan，元数据损坏从备份恢复。
- 操作前后留存状态快照，监控卷组余量、阵列降级与 SMART 告警，VG 预留应急空间。
