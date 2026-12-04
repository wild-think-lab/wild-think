---
title: PostgreSQL 速查
summary: psql 命令、备份恢复与 PITR、pg_stat 性能诊断、真空与索引维护，含长事务、表膨胀与复制延迟判读。
group: 数据与存储
order: 1
tags: [postgresql, 数据库, 运维]
---

### psql 与连接权限

```bash
psql -h host -U user -d dbname
```

```
\l            列出数据库
\c dbname     切换库
\dt           列出表
\d+ tablename 表结构（含索引、约束）
\du           列出角色
\x            竖排显示（宽表必备）
\timing       显示执行时间
\q            退出
```

```sql
CREATE DATABASE appdb OWNER appuser;
CREATE USER appuser WITH PASSWORD 'xxx';
GRANT CONNECT ON DATABASE appdb TO appuser;
GRANT USAGE ON SCHEMA public TO appuser;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO appuser;

-- 看连接与长查询
SELECT count(*), state FROM pg_stat_activity GROUP BY state;
SELECT pid, usename, state, query_start, query
  FROM pg_stat_activity WHERE state <> 'idle' ORDER BY query_start LIMIT 10;
SELECT pg_terminate_backend(pid);
```

### 配置参数

```conf
listen_addresses = '*'
max_connections = 200
shared_buffers = 4GB              # 约内存的 25%
effective_cache_size = 12GB       # 约内存的 75%（优化器参考）
work_mem = 16MB                   # 每个排序/哈希操作，不是全局
maintenance_work_mem = 512MB
wal_level = replica
max_wal_size = 4GB
checkpoint_timeout = 15min
archive_mode = on
archive_command = 'test ! -f /archive/%f && cp %p /archive/%f'
log_min_duration_statement = 1000 # 记录 >1s 的 SQL
```

`work_mem` 是"每个操作"的额度，不是全局：并发 50、每个查询 3 个排序，可能用到 50×3×work_mem；设太大容易 OOM。

### 备份与 PITR

```bash
# 逻辑备份（自定义格式，支持并行与选择性恢复）
pg_dump -h host -U user -Fc appdb > appdb.dump
pg_dumpall -U postgres > all.sql          # 全实例含角色
pg_restore -h host -U user -d appdb -j 4 appdb.dump

pg_restore -l appdb.dump                   # 列出内容
pg_restore -L list.txt ...                  # 按清单选择性恢复
```

PITR 三个前提：`wal_level=replica`（或 logical）、`archive_mode=on` 配 `archive_command`、有一份基础备份。

```bash
# 在线基础备份
pg_basebackup -h host -U replicator -D /backup/base -Ft -z -P -X stream
```

恢复要点：停库清数据目录 → 还原基础备份 → 配 `restore_command` 与 `recovery_target_time` → PG12+ 建 `recovery.signal` → 启动；用 `pg_is_in_recovery()` 确认仍在恢复中，日志看到 `recovery stopping before` 与 `database system is ready` 即到位。

### 常用组合

```sql
-- ① 最耗时 SQL（需先装 pg_stat_statements 扩展）
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
SELECT calls, round(total_exec_time::numeric,2) AS total_ms,
       round(mean_exec_time::numeric,2) AS mean_ms, query
FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 10;

-- ② 表膨胀与死元组
SELECT relname, n_live_tup, n_dead_tup,
       round(n_dead_tup::numeric/NULLIF(n_live_tup,0)*100,2) AS dead_pct
FROM pg_stat_user_tables ORDER BY n_dead_tup DESC LIMIT 10;

-- ③ 索引使用率（找出没被用过的索引）
SELECT relname, indexrelname, idx_scan
FROM pg_stat_user_indexes ORDER BY idx_scan ASC LIMIT 20;

-- ④ 长事务（阻塞源头）与锁等待
SELECT pid, now()-xact_start AS dur, state, query
FROM pg_stat_activity WHERE xact_start IS NOT NULL ORDER BY dur DESC LIMIT 5;

SELECT w.pid AS waiting, l.pid AS blocking, w.query
FROM pg_stat_activity w
JOIN pg_locks l1 ON l1.pid = w.pid AND NOT l1.granted
JOIN pg_locks l2 ON l2.locktype=l1.locktype AND l2.granted
JOIN pg_stat_activity l ON l.pid = l2.pid;
```

### 输出怎么读

- **`pg_stat_statements` 版本**：9.6 到 14 的扩展字段名有变化（如 `total_time` → `total_exec_time`）；装不上或字段缺失先核对扩展版本与 PG 版本匹配。
- **`n_dead_tup / n_live_tup`**：死元组占比持续偏高说明 autovacuum 跟不上；大表要按表调 `autovacuum_vacuum_scale_factor`。
- **缓存命中率**：`sum(blks_hit)/(blks_hit+blks_read)` 应接近 100%；明显偏低说明内存缓存不足或扫描范围过大。
- **`lag_bytes`**：`pg_wal_lsn_diff(sent_lsn, replay_lsn)` 是主从 WAL 差距；非零持续上涨先查网络与从库 IO，再看回放速度。
- **执行计划**：`Seq Scan` 全表扫；`Sort (external)`/`Hash (spilled)` 溢到磁盘，加 `work_mem` 或索引；rows 估算偏差大先 `ANALYZE` 更新统计。

### 维护与复制

```sql
VACUUM VERBOSE tablename;
VACUUM FULL tablename;          -- 锁表重写整表，慎用
VACUUM ANALYZE tablename;
ANALYZE tablename;
REINDEX INDEX CONCURRENTLY idx_name;   -- 在线重建索引
```

```conf
autovacuum = on
autovacuum_naptime = 30s
autovacuum_max_workers = 4
autovacuum_vacuum_scale_factor = 0.1
autovacuum_analyze_scale_factor = 0.05
```

大表按表调小触发比例：`ALTER TABLE big_table SET (autovacuum_vacuum_scale_factor = 0.02);` 默认 10% 死元组才触发，1 亿行的表要死 1000 万行才清理，太晚。

```conf
# 主库复制
wal_level = replica
max_wal_senders = 10
wal_keep_size = 1GB
# pg_hba.conf: host replication replicator 10.0.0.0/8 md5
```

```bash
# 从库初始化，-R 自动生成 standby.signal 与 primary_conninfo
pg_basebackup -h primary -U replicator -D /data -P -X stream -R
```

```sql
SELECT client_addr, state, sent_lsn, replay_lsn,
       pg_wal_lsn_diff(sent_lsn, replay_lsn) AS lag_bytes
FROM pg_stat_replication;
```

### 判据表

| 现象 | 先看什么 | 结论 |
| --- | --- | --- |
| 连接数打满 | `pg_stat_activity` 来源 | 找泄漏源头，必要时加连接池 |
| 慢查询 | `pg_stat_statements` + `EXPLAIN ANALYZE` | 先定位 SQL 与计划，再加资源 |
| 表膨胀 | `n_dead_tup` 与 autovacuum 配置 | 真空跟不上，调阈值或手动 VACUUM |
| 复制延迟 | `pg_stat_replication.lag_bytes` | 网络/从库 IO/回放慢，分段排查 |
| 索引白建 | `idx_scan` 长期为 0 | 未被查询用到，评估删除减写入开销 |

### 五个坑

1. **`pg_stat_statements` 扩展版本错配**：跨大版本升级后字段名变了，查询报列不存在；先 `CREATE EXTENSION` 并核对扩展版本与 PG 版本，别照搬旧字段。
2. **`work_mem` 按操作乘以并发**：误当成全局额度调大会 OOM；按并发度与每查询排序/哈希数反推上限。
3. **`VACUUM FULL` 锁表**：它重写整表并长期持锁，在线大表不要用；优先普通 `VACUUM` + 调 autovacuum，必须整表整理用在线工具。
4. **PITR 缺一环**：没开归档或没留基础备份就做不了时间点恢复；归档目录权限与 `archive_command` 失败重试要定期验证。
5. **从库只读可写误判**：热备默认只读，`pg_is_in_recovery()=true` 时写入会被拒；把从库当写库是常见误操作，读写要分清角色。
