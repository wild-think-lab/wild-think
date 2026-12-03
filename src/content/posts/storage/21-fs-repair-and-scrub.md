---
title: 文件系统损坏与校验：fsck、xfs_repair、scrub 的适用边界
description: 从内核日志判断只读挂载，讲清修复必须卸载、XFS 参数代价、btrfs 与 ZFS 校验边界及修复后内容核对。
date: 2025-04-29
tags: [存储,排障,Linux]
---

### 起因：文件系统报错被内核挂成只读

应用机日志刷出 `EXT4-fs error` 伴随 IO 报错；内核把文件系统重挂只读，写盘全部失败。值班先排除盘掉、控制器告警等底层问题，再查 dmesg 定位元数据损坏还是磁盘故障。文件系统报 corrupt 后不能在挂载状态修；跳过备份直接修，可能把能读出的数据修没。

### 先判断：dmesg 报错、只读挂载与现有元数据

损坏判断分两层：先看内核日志里是哪类文件系统报的错，再区分是文件系统自身元数据问题，还是底层磁盘、RAID、线缆的 IO 故障。底层硬件问题没排除前，跑文件系统修复只是在坏盘上继续折腾：

```bash
# 内核日志里的文件系统与 IO 报错
dmesg -T | grep -iE 'ext4|xfs|btrfs|zfs|I/O error|corrupt|error'

# 当前挂载状态：是否已被重挂只读
mount | grep -E '/data|/var'
findmnt -o TARGET,SOURCE,OPTIONS /data

# 看现有特性与状态（不改动数据）
tune2fs -l /dev/sdb1 | grep -E 'Filesystem state|Filesystem features|Last checked'
xfs_info /dev/sdb1
```

- ext4 日志里 `EXT4-fs error` 通常指向元数据块或目录项损坏；`XFS (...) corruption` 类消息指向 XFS 元数据异常；btrfs/zfs 报错多带校验和不符、块引用异常的描述。
- 被挂成只读是内核的保护动作：日志、配置还能读，写操作被拒；此时不要强行 remount 读写，先把能读的数据备份出来。
- `tune2fs -l` 看文件系统状态与特性，`xfs_info` 看 XFS 几何与块大小；这些都是只读查询，不会改动磁盘。
- 底层证据链：`smartctl` 看盘健康、`storcli` 看 RAID 状态、`dmesg` 里是否有链路重置；硬件故障先换盘、拷数据，再谈文件系统修复。

### 修复前提：卸载状态跑，根分区用救援环境

`fsck` 与 `xfs_repair` 都不能在已挂载的可读写文件系统上运行：修复要移动、重建元数据，挂载状态下目录和文件正在被使用，改动会造成二次损坏。数据盘先卸载再修：

```bash
# 1. 停掉占用该分区的服务
systemctl stop app.service

# 2. 确认无进程占用后卸载
umount /data || lsof +D /data

# 3. 先跑只读检查（不修复）
fsck -n /dev/sdb1
```

- 卸载前用 `lsof` 或 `fuser` 确认没有进程持有该分区上的文件；占用着卸载不掉，强挂修复风险极高。
- 根分区无法在运行系统里卸载：用安装介质进救援模式，或内核启动参数加 `init=/bin/bash` 进单用户环境，把根分区以只读方式挂上后再处理。
- 修复顺序永远是：先排除硬件故障 → 备份可读数据 → 再跑文件系统修复；修复工具本身可能丢弃无法重建的元数据。
- 修复过程中不要对同一块盘再挂读写目录跑业务；中途断电会让元数据处于更难恢复的状态。

### 各工具的适用边界：fsck、xfs_repair、btrfs check、zfs scrub

四类工具定位不同：ext4 用 `fsck`（e2fsck），XFS 用 `xfs_repair`，btrfs 有 `btrfs check`，ZFS 靠 `scrub` 校验与自动修复。XFS 没有 `fsck -y` 那种全自动交互等价物，参数含义要分清：

```bash
# ext4：先只读预演，再决定是否修复
fsck -n /dev/sdb1
fsck -y /dev/sdb1

# XFS：-n 只读扫描，不修改；-L 清空日志是最后手段
xfs_repair -n /dev/sdc1
xfs_repair /dev/sdc1
xfs_repair -L /dev/sdc1

# btrfs：只读检查；repair 仅在 check 明确建议时使用
btrfs check --readonly /dev/sdd1

# ZFS：全池校验，校验和不符且有冗余副本时自动修复
zpool scrub tank
zpool status tank
zpool status -v tank
```

- `xfs_repair -n` 只扫描报告问题，不改盘；先跑它看损坏范围。`-L` 清空 XFS 日志，会丢弃日志里尚未提交的变更，属于可能丢数据的最后手段，不能当常规步骤。
- ext4 `fsck -y` 对每个问题自动回答是；没有把握时先 `-n` 预演，列出问题再决定逐项修。
- btrfs 的 `btrfs check` 默认尽量只读，`--repair` 只在 check 给出明确建议时执行；btrfs 快照和子卷在检查前先理清引用关系。
- ZFS scrub 是后台全量读校验，不重建文件系统；有 mirror/raidz 冗余时校验和不符的块会用副本自动修复，无冗余副本的损坏只能上报。
- 元数据校验能力差异：ext4/XFS 主要校验元数据，数据块静默损坏发现不了；btrfs/ZFS 对数据和元数据都算校验和，能定位数据块静默损坏。这也是选型时的一条依据，但不在本篇展开。

### 修复前备份、修复后验证与损坏恢复顺序

修复不等于数据完好。修完挂载起来，必须按内容校验一遍：比对校验和、用 `rsync -c` 按块核对，确认关键文件可读、可解包：

```bash
# 修复前：把可读数据先拷到别的盘（别往待修盘上写）
rsync -av /data/ /backup/data-clean/

# 修复后：按内容核对源与备份是否一致
rsync -avc --dry-run /backup/data-clean/ /data/

# 关键文件算哈希留底
find /data -type f -exec sha256sum {} + > /backup/sha256.txt
sha256sum -c /backup/sha256.txt
```

- 备份目标必须是另一块盘或另一份存储；往待修分区上写临时文件，会占用可能已经损坏的块。
- 修复后先以只读或低负载挂载，抽查目录项、数据库文件、压缩包能否打开；批量文件再跑校验和比对。
- `rsync -c` 按校验和判断差异，不靠修改时间；`sha256sum -c` 验证文件内容是否与留底一致。
- 修复后仍有报错：先停止继续写入，导出日志与元数据信息，按损坏范围评估是否走专业恢复；反复修复同一分区说明底层介质不稳定，该换盘迁移。

| 文件系统 | 检查修复工具与边界 | 静默损坏发现能力 |
| --- | --- | --- |
| ext4 | `fsck`/e2fsck 必须卸载；先 `-n` 预演，`-y` 自动确认 | 仅元数据校验，数据块损坏需外部手段发现 |
| XFS | `xfs_repair -n` 只读扫描；`-L` 清日志会丢未提交变更 | 仅元数据校验，不扫描数据块校验和 |
| btrfs | `btrfs check --readonly` 先查，`--repair` 仅按建议执行 | 数据 + 元数据校验和，可定位坏块 |
| ZFS | `zpool scrub` 后台全量校验，有冗余副本自动修复 | 数据 + 元数据校验和，坏块可副本恢复 |

### 本章要点

- 损坏判断先看 dmesg 里的 ext4/xfs/btrfs/zfs 报错，区分文件系统问题还是底层 IO 故障，硬件没排除前不修文件系统
- `fsck` 与 `xfs_repair` 必须在卸载状态跑；根分区进救援模式或 `init=/bin/bash`，卸载前清掉占用进程
- XFS 没有 `fsck -y` 等价物：`xfs_repair -n` 只读预演，`-L` 清日志是可能丢数据的最后手段
- btrfs 先 `check --readonly`，ZFS 用 `scrub` 全量校验；ext4/XFS 主要校验元数据，btrfs/ZFS 才覆盖数据块
- 修复前先备份到别的盘，修复后用 `rsync -c`、`sha256sum` 按内容核对，反复报错说明介质不稳定，应换盘迁移
