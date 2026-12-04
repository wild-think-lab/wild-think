---
title: RAID 与磁盘速查
summary: RAID 级别空间与容错、重建风险与换盘流程，配 SMART 判读、mdadm/ZFS 命令与磁盘故障判断顺序。
group: 数据与存储
order: 3
tags: [RAID, 磁盘, 存储]
---

### 基础命令

```bash
cat /proc/mdstat                      # 软件 RAID 当前状态与重建进度，最先生效的一眼
mdadm --detail /dev/md0               # 阵列详情：成员盘、状态、UUID、可用容量
smartctl -a /dev/sda | grep -E "Reallocated|Pending|Uncorrectable|Health"  # SMART 关键项
smartctl -l selftest /dev/sda         # 内置自检记录，看是否有历史报错
dmesg -T | grep -iE "error|reset|ata|nvme" | tail -50   # 内核侧 IO 与链路错误
journalctl -k --since -1h | grep -i "I/O error"       # 最近一小时的磁盘 IO 错误
iostat -x 1 5                         # 逐盘 await、%util、r_await/w_await 五次采样
lsblk -o NAME,SIZE,TYPE,MOUNTPOINT    # 盘、分区与挂载对应关系
```

```bash
# ZFS 池与数据集
zpool status tank                     # 池健康、各盘状态与校验错误
zpool list                            # 容量、分配、冗余方式
zfs list                              # 数据集与可用空间
zpool iostat 1 5                      # 各池读写带宽与延迟五次采样
zpool scrub tank                      # 发起数据校验（定期做，不要在业务高峰扎堆跑）
```

### RAID 级别与容错

| 级别 | 最少盘 | 可用空间 | 可容错 | 随机写 | 典型用途 |
| --- | --- | --- | --- | --- | --- |
| RAID0 | 2 | 100% | 0（一盘坏全丢） | 最好 | 临时数据、缓存 |
| RAID1 | 2 | 50% | 1 盘 | 读快写一般 | 系统盘、小容量高可靠 |
| RAID5 | 3 | (n-1)/n | 1 盘 | 差（写惩罚 4 次 IO） | 大容量顺序读 |
| RAID6 | 4 | (n-2)/n | 2 盘 | 更差（6 次 IO） | 大容量、重建窗口长 |
| RAID10 | 4 | 50% | 视布局 1–2 | 最好 | 数据库、高 IOPS |
| JBOD | 1 | 100% | 0 | 单盘 | 分布式存储由软件层做副本 |

RAID5 每写一个逻辑块要经历读旧数据、读旧校验、写新数据、写新校验共四次物理 IO，小随机写比单盘还慢，这是数据库不用 RAID5 的直接原因。

### 常用组合

```bash
# ① 盘掉了先定位：先看阵列状态，再看成员明细，最后判断是重建中还是已降级
cat /proc/mdstat
mdadm --detail /dev/md0
smartctl -a /dev/sdb | grep -E "Reallocated|Pending|Uncorrectable"

# ② 软件 RAID 换盘：先失效并移出旧盘，再加入新盘，最后盯重建进度
mdadm --manage /dev/md0 --fail /dev/sdb1 --remove /dev/sdb1
mdadm --manage /dev/md0 --add /dev/sdc1
watch -n 5 cat /proc/mdstat

# ③ SMART 看恶化趋势：对比重映射与待映射扇区是否在增长
smartctl -A /dev/sda | grep -E "Reallocated_Sector_Ct|Current_Pending_Sector|Offline_Uncorrectable"

# ④ ZFS 池出问题：先看健康与错误计数，再决定校验还是换盘
zpool status tank
zpool scrub tank && zpool status tank

# ⑤ 怀疑链路或盘慢：内核错误结合 IO 延迟一起看
dmesg -T | grep -iE "ata|nvme|error"
iostat -x 1 5 | awk 'NR==1 || /sda|sdb/'
```

### 输出怎么读

```
/proc/mdstat：
  md0 : active raid5 sda1[0] sdb1[1] sdc1[2]
              [UUU]          ← 每块盘一个标记，U 正常，_ 缺失
              [=>............]  recovery=12.3%  ← 重建百分比与进度条
```

- `mdadm --detail` 的 `State`：`clean, degraded` 表示阵列在跑但缺一块盘；`clean, reshaping` 是正在重建或迁移；`active, degraded` 需尽快补盘。
- SMART 三项：`Reallocated_Sector_Ct` 已重映射扇区，大于 0 且在增长说明介质恶化；`Current_Pending_Sector` 待映射，读不稳；`Offline_Uncorrectable` 无法修复，大于 0 基本可安排换盘。
- `iostat` 的 `await` 是平均 IO 等待：HDD 持续大于 50ms、SSD 持续大于 5ms 要怀疑盘或链路；`%util` 接近 100% 说明盘已饱和，不等同于延迟一定高。
- `zpool status` 里 `ONLINE` 正常，`DEGRADED`/`FAULTED` 为异常；`errors` 列有读/写/校验错误要结合 scrub 结果判断。
- 阵列状态对照：`[UUU]` 三块成员全在线；出现 `[_U]` 即缺一块，容量与容错立刻下降，先补盘再谈其他调整。`recovery` 百分比长时间不动，多半是新盘掉线或链路异常，要回到 SMART 与 dmesg 排查。

### 硬件 RAID 与软件 RAID

| 维度 | 硬件 RAID（阵列卡） | 软件 RAID（mdadm / ZFS） |
| --- | --- | --- |
| 性能 | 有缓存与专用芯片 | 吃 CPU，现代 CPU 通常够用 |
| 掉电保护 | 带 BBU 或超级电容 | 无（ZFS 靠事务校验保证一致） |
| 可移植性 | 绑定阵列卡，卡坏多需同型号 | 盘换到别的机器可直接识别 |
| 管理 | 厂商 BIOS / 工具 | mdadm、zpool 命令 |
| 成本 | 高 | 低 |

硬件 RAID 要记录阵列卡型号与固件，备件对齐；主板自带的 FakeRAID 本质是软件 RAID 套了个 BIOS 壳，长期稳定性差，不建议用于生产。

### 选盘与重建风险

```
可用容量估算：
  RAID5：(n-1) × 单盘容量
  RAID6：(n-2) × 单盘容量
  RAID10：n/2 × 单盘容量
```

重建必须读取全盘：8 块 4TB 做 RAID5 重建要扫描约 28TB，大容量 HDD 可能持续数小时到数十小时。重建期间再坏一块，阵列就无法恢复。企业级 HDD 的 URE（不可恢复读错误）约 10^15，消费级约 10^14，重建读全盘时消费级盘碰到坏扇区的概率明显更高。

- 数据库：企业级 SSD（NVMe），RAID10 或分布式副本。
- 日志与顺序写：企业级 SSD 或 HDD，RAID10 / RAID6。
- 大容量归档：企业级 CMR HDD，RAID6。
- 避开 SMR 叠瓦盘：随机写极慢、重建时间极长；查型号规格书，或观察持续写入掉速到 10MB/s 级别基本可判定。

监控要落两项基线：一是 SMART 关键项的趋势告警，重映射或待映射扇区从无到有即预警；二是阵列健康与重建进度，降级状态持续不恢复要有人跟进。重建限速用 mdadm 的 `speed_limit_max` 调整，默认值偏激进，业务高峰先压低再放行。

### 五个坑

1. **数据库用 RAID5**：随机写惩罚高、重建窗口长，一块盘坏还没补回时再坏一块就全丢；高 IOPS 场景选 RAID10 或多副本。
2. **只看 SMART 全绿就放心**：很多盘在 SMART 无告警时突发故障，要结合重映射趋势、内核 IO 错误与延迟曲线判断，不能只看一次快照。
3. **重建期间叠加重 IO**：重建本身吃掉大量带宽与吞吐，再跑备份、大批量写入会拖慢业务并抬高二次故障概率；必要时限速并错峰。
4. **换盘顺序做反**：软件 RAID 要先 `--fail`/`--remove` 旧盘、确认数据迁移完成，再加入新盘；直接拔盘或直接删成员会让阵列在副本不足状态下运行。
5. **消费级 / SMR 盘组大阵列**：URE 概率高、叠瓦写放大严重，重建极易失败；归档大容量场景也应选企业级 CMR，并记录备件与更换流程。
