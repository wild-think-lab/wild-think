---
title: Ceph 速查
summary: 日常巡检、节点与归置组状态判读、归置组不干净与节点下线处理顺序，附水位判断、块存储操作和升级坑。
group: 数据与存储
order: 1
tags: [ceph, 存储, 运维]
---

### 基础命令（集群总览）

```bash
ceph -s                  # 最常用：健康、容量、PG 数、节点数
ceph -w                  # 持续观察，Ctrl-C 退出
ceph health detail        # HEALTH_WARN/ERR 时看详细原因
ceph df                  # 容量按 pool 汇总
ceph osd tree            # OSD 拓扑 host → osd
ceph osd df tree         # 每个 OSD 使用率与 weight
ceph pg stat             # PG 状态分布
```

`ceph -s` 关键三行：`health` 是整体健康度，`mon` 是 monitor 数量与 quorum，`osd` 是 up/in 数量。日常巡检先跑 `ceph -s`，有告警再进 `health detail` 和 PG 状态定位。

### PG 状态判读

```bash
ceph pg stat                       # active+clean 应接近 100%
ceph pg dump_stuck                 # 卡住的 PG
ceph pg ls-by-pool <pool>          # 按 pool 列 PG
ceph health detail | grep -i pg     # 告警里点名的 PG
```

| 状态 | 含义 | 处理 |
| --- | --- | --- |
| active+clean | 正常 | 无需处理 |
| active+undersized | 副本数不够 | 加 OSD |
| active+degraded | 有副本缺失 | 等恢复或修 OSD |
| remapped+backfilling | 正在迁移 | 等待或限速 |
| inactive | 无主 PG | 查 OSD/mon 通信 |
| stale | 主 OSD 失联 | 查网络与 OSD |
| peered | 副本协商中 | 通常短暂 |

### 常用组合

```bash
# ① 每日巡检：健康 → 容量 → PG 分布 → OSD 拓扑
ceph -s
ceph df
ceph pg stat
ceph osd df tree

# ② PG 不干净：先定位点名 PG，再看状态，必要时修复
ceph health detail | grep -i pg
ceph pg ls-by-pool <pool>
ceph pg repair <pgid>

# ③ OSD down 摘除：先 out 等恢复，再停进程删身份
ceph osd tree
ceph osd out <id>
ceph -w                        # 等 active+clean 回到 100%
systemctl stop ceph-osd@<id>
ceph osd crush remove osd.<id>
ceph osd rm <id>
ceph auth del osd.<id>

# ④ 容量风险：看单盘与集群水位，决定是否扩容
ceph osd df tree
ceph df

# ⑤ 恢复限速：backfill 与恢复并发压到低位，避免打满网络
ceph config set osd osd_max_backfills 1
ceph config set osd osd_recovery_max_active 3
```

### 输出怎么读

- `up` 指 OSD 进程在跑，`in` 指参与数据分布；`in` 才会接到数据。down 但仍 `in` 会触发重平衡，属于危险状态。
- 水位阈值：near-full 约 85%、full 约 95%；单 OSD 超 85% 要扩容，集群平均超 70% 就该规划容量。
- `active+clean` 占比应接近 100%；长期 degraded/undersized 说明有副本没补齐，先修 OSD 再谈扩容。
- `peered`、短暂 backfilling 属正常迁移；`inactive`、`stale` 持续不消退要查网络与 monitor 通信。
- PG 总数经验值 ≈（OSD 数 × 100）/ 副本数，每个 pool 的 `pg_num` 取 2 的幂；单 OSD 上 PG 数过多会拖慢。
- monitor 段显示 daemon 数与 quorum 成员；奇数个 monitor 才能形成多数派，quorum 丢成员会影响集群决策，先查 monitor 进程与网络。
- `ceph df` 看集群总容量与各 pool 占用，`osd df tree` 看单盘倾斜；容量告警要区分是整体偏满还是个别 OSD 倾斜导致。

巡检节奏：健康状态、水位、PG 分布、OSD 拓扑每天过一遍；出现 `degraded`/`undersized` 先确认是否有 OSD 正在恢复，再决定扩容还是修盘。恢复和 backfill 期间业务 IO 会变慢，必要时限流并避开高峰。

### OSD 故障处理顺序

```bash
ceph osd tree; ceph osd stat               # 先看状态
systemctl status ceph-osd@<id>              # 看进程是否活着
ceph osd safe-to-destroy <id>               # 判断能否安全销毁
journalctl -u ceph-osd@<id> -n 50           # 起不来时看日志
```

摘除顺序不能反：先 `ceph osd out`，等 PG 恢复到 active+clean，再停进程、移出 crush、`osd rm`、删 auth。直接删 OSD 会让副本数不足，数据风险极高。换盘重用同一 ID 时用 `ceph-volume` 重新 prepare 并指定 `--osd-id`。

### Pool / RBD / CephFS

```bash
ceph osd pool ls detail
ceph osd pool create mypool 128 128          # pg_num / pgp_num
ceph osd pool set mypool size 3
ceph osd pool set mypool min_size 2
ceph osd pool application enable mypool rbd # 必须打应用标签，否则告警

rbd create mypool/vol1 --size 100G
rbd ls mypool; rbd info mypool/vol1
rbd snap create mypool/vol1@snap1
rbd snap protect mypool/vol1@snap1
rbd clone mypool/vol1@snap1 mypool/vol1-clone

ceph fs ls; ceph fs status
mount -t ceph <mon1>:6789:/ /mnt/cephfs -o name=admin,secret=<key>
```

块存储客户端先 `rbd map` 再建文件系统挂载；CephFS 挂载需要 mon 地址与有效密钥。pool 不打 application 标签会触发集群告警，新建 pool 时一并补上。

### 常见告警处置

| 告警 | 含义 | 处置 |
| --- | --- | --- |
| clock skew | 节点时间不同步 | chrony/ntp 统一时间源 |
| pgs inconsistent | PG 数据不一致 | `ceph pg repair <pgid>`，查 scrub 日志 |
| too many PGs per OSD | 单 OSD PG 过多 | 调 pg_num 或加 OSD |
| full osd(s) | 单盘到 95% | 立刻扩容或清数据，慎用 full ratio |
| OSD 起不来 | 磁盘坏/元数据丢/bluestore 损 | 看 journalctl 日志定位 |

### 五个坑

1. **先删 OSD 再等恢复**：必须先 `out` 等数据迁移到 active+clean，再停进程删身份；顺序反了会造成副本不足、数据风险。
2. **升级跳过 require-osd-release 检查**：Ceph 版本升级要按官方顺序先处理 OSD release 标记，跨大版本跳级会导致 PG 异常或集群不启动；升级前先读对应版本升级指南。
3. **PG 数拍脑袋定**：pg_num 不是越大越好，单 OSD 超约 200 PG 会拖慢；按 OSD 数与副本数估算，取 2 的幂。
4. **时钟漂移不重视**：monitor 依赖时间一致，clock skew 会触发 quorum 异常；全集群统一 NTP/chrony 源并监控偏差。
5. **新建 pool 忘打应用标签**：未 `application enable` 的 pool 会持续告警；同时确认 `size`、`min_size` 与副本策略符合冗余要求。
