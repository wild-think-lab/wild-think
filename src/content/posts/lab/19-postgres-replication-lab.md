---
title: 实验：PostgreSQL 流复制与切换
description: 从零搭一套一主一备流复制，核对 pg_stat_replication 与 WAL 接收状态，再演练备库提升与旧主回接。
date: 2025-09-25
tags: [实验, PostgreSQL, 复制, 高可用]
---

### 目标：主库写入能同步到备库，备库可提升为主

这个实验验证 PostgreSQL 流复制的完整链路，不涉及 MySQL 主从那套 binlog 机制。要跑通三件事：

1. 主库开启 WAL 发送，复制用户有权限通过 `pg_hba.conf` 连接；
2. 备库用 `pg_basebackup` 拉取基线后进入待机状态，持续接收主库 WAL；
3. 切换时备库能提升为主，旧主重新接入前需要 `pg_rewind` 对齐分歧 WAL。

实验用两台 Linux 主机，主库 10.0.0.11，备库 10.0.0.12，PostgreSQL 16，数据目录按发行版惯例放在 `/var/lib/pgsql/16/data`。

### 环境与前提

```text
PostgreSQL 16 已在两台主机安装，服务可正常启动
主库 10.0.0.11:5432，备库 10.0.0.12:5432，两台网络互通
pg_hba.conf 允许备库地址访问 replication 连接
两台系统时间接近，数据目录权限归 postgres 用户
```

流复制靠 WAL（预写日志）持续传递，主库必须保留足够的 WAL 供备库追赶；备库基线备份完成前，不能清理掉这段时间的 WAL。实验阶段不要在主库上手动 `pg_remove_wal` 或设置过小的保留参数。

### 步骤一：主库配置与复制用户

编辑主库 `postgresql.conf`：

```ini
wal_level = replica
max_wal_senders = 10
wal_keep_size = 64MB
```

`wal_level = replica` 是流复制的最低级别，把足够的 WAL 信息传给备库；`max_wal_senders` 限制同时连接的 WAL 发送进程数，实验留 10 足够；`wal_keep_size` 是主库本地保留的 WAL 下限，备库临时掉队时不至于立刻缺日志。

创建复制账号并放行连接：

```sql
CREATE ROLE repl REPLICATION LOGIN PASSWORD '替换为强口令';
```

主库 `pg_hba.conf` 增加一行，允许备库以复制角色接入：

```ini
host replication repl 10.0.0.12/32 scram-sha-256
```

改完重载主库配置：`SELECT pg_reload_conf();`，不需要重启实例。

### 步骤二：备库基线与待机配置

先停掉备库上可能已有的实例，清空数据目录（实验环境可清空，生产不要动原有数据），再执行基础备份：

```bash
pg_basebackup -h 10.0.0.11 -D /var/lib/pgsql/16/data -U repl -P -X stream
```

`-D` 指定备库数据目录，`-U repl` 使用复制账号，`-P` 打印进度，`-X stream` 在备份过程中流式收集备份期间产生的 WAL，避免基线跑完后日志被清掉。

在备库数据目录下创建 `standby.signal` 文件（空文件即可，存在即表示待机角色），并在 `postgresql.conf` 或 `postgresql.auto.conf` 写入连接主库的信息：

```ini
primary_conninfo = 'host=10.0.0.11 port=5432 user=repl password=替换为强口令'
```

启动备库服务后，它会先回放已有的 WAL，再持续等待主库推送新日志。

### 验证：预期看到什么

在主库查看复制连接：

```sql
SELECT pid, usename, application_name, state, sync_state, replay_lag
FROM pg_stat_replication;
```

预期看到备库对应的一行，`state = streaming`，`sync_state` 与配置一致；`replay_lag` 在写入空闲时接近无延迟。在备库查看 WAL 接收侧：

```sql
SELECT status, receive_lag, replay_lag, sender_host
FROM pg_stat_wal_receiver;
```

`status = streaming` 表示接收进程正在从主库拉取日志。对照验证：在主库建表或插入一行数据，稍等片刻后在备库查询同一张表，记录应当可见。备库默认是只读状态，直接在备库写入会被拒绝，这是待机角色的正常表现。

若主库 `pg_stat_replication` 没有备库记录，先查 `pg_hba.conf` 的 replication 行是否匹配备库地址、复制账号是否带 `REPLICATION` 权限；备库 `pg_stat_wal_receiver` 长期 `stopped`，查看备库日志里的连接报错，重点是口令、端口与 `primary_conninfo` 参数。

### 故障演练：备库提升与旧主回接

演练一次手动切换。先确认备库已追上主库，再在备库执行提升：

```bash
pg_ctl promote -D /var/lib/pgsql/16/data
```

也可以在备库 SQL 会话中执行 `SELECT pg_promote();`。提升后备库结束待机状态，`standby.signal` 被移除，成为可读写的新主库。旧主库此时不能直接以普通主库身份重新上线：它与新主之间已经产生分歧 WAL，直接接入会造成数据分叉。

旧主要重新纳入集群，先在其上执行 `pg_rewind`，把它的数据目录对齐到新主的历史分支，再配置 `primary_conninfo` 指向新主，以备库身份重新加入。`pg_rewind` 要求旧主在退出时保留了必要的 WAL 与配置，没有 WAL 可对齐时只能重新做一次 `pg_basebackup`。

### 判断表：手动切换还是上集群工具

| 场景 | 建议方式 | 依据 |
| --- | --- | --- |
| 单主单备、演练与学习环境 | 手动 `pg_basebackup` 加 `pg_ctl promote` | 链路透明，便于理解 WAL 与提升过程 |
| 计划内维护主库、可接受短窗口 | 手动切换，切换后核对复制状态 | 流程可控，不需要额外组件 |
| 主库故障要求自动选主与VIP漂移 | 引入 Patroni 等高可用组件 | 手动流程无法在无人值守时完成选主与隔离 |
| 多站点、读写分流需求 | 评估流复制拓扑与只读副本数量 | 本篇只覆盖一主一备链路 |
| 旧主分歧后重新上线 | 先 `pg_rewind`，失败则重做基线 | 分歧 WAL 不能直接合并，硬接会分叉 |
| 备库长期 lag 明显 | 检查网络带宽、`wal_keep_size` 与磁盘 IO | 复制落后不是切换问题，先追日志 |

### 本章要点

- 主库 `wal_level = replica` 配合 `max_wal_senders`，是流复制的前提配置
- 复制账号需带 `REPLICATION LOGIN`，`pg_hba.conf` 用 `host replication` 行单独放行
- `pg_basebackup -X stream` 拉基线并收集期间 WAL，备库靠 `standby.signal` 与 `primary_conninfo` 接入主库
- 主库看 `pg_stat_replication` 的 `state` 与 lag，备库看 `pg_stat_wal_receiver` 的接收状态
- 提升用 `pg_ctl promote` 或 `pg_promote()`，旧主回接前必须 `pg_rewind` 对齐分歧
- 一主一备链路适合手动演练，自动选主与故障隔离交给 Patroni 这类工具
