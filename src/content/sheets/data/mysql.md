---
title: MySQL 排障与调优速查
summary: 慢查询定位、EXPLAIN 列判读、锁等待逐层排查、连接数与缓冲池参数、诊断语句与备份恢复一条龙，现场照抄。
group: 数据与存储
order: 7
tags: [MySQL, SQL, 性能, 排障]
---

### 基础命令

```sql
SHOW GLOBAL STATUS LIKE 'Questions';                 -- 累计查询数，配合 Uptime 算 QPS
SHOW GLOBAL STATUS LIKE 'Threads_connected';         -- 当前已建立连接数
SHOW GLOBAL STATUS LIKE 'Threads_running';           -- 正在执行的线程数，持续偏高即有慢语句压着
SHOW GLOBAL STATUS LIKE 'Innodb_buffer_pool_read%';  -- 物理读与逻辑读，算缓冲池命中率
SHOW ENGINE INNODB STATUS\G                          -- 锁与事务段的原始现场，重点看 TRANSACTIONS
```

### 常用组合

```sql
-- ① 慢在哪逐层定位：先看运行线程，再开慢日志聚合，最后单条 EXPLAIN ANALYZE
SHOW GLOBAL STATUS LIKE 'Threads_running';
SET GLOBAL slow_query_log = ON;
SET GLOBAL long_query_time = 0.5;
SHOW VARIABLES LIKE 'slow_query_log_file';

-- ② 锁等待逐层：先查谁在等谁，再到长事务表找阻塞方，最后用 processlist 落具体语句
SELECT * FROM performance_schema.data_lock_waits\G;
SELECT * FROM information_schema.innodb_trx ORDER BY trx_started;
SHOW PROCESSLIST;

-- ③ 连接数打满：先看上限与峰值，再按用户/来源分级，找连接泄漏
SHOW VARIABLES LIKE 'max_connections';
SHOW STATUS LIKE 'Max_used_connections';
SELECT user, host, COUNT(*) FROM information_schema.processlist GROUP BY user, host;
```

```bash
# 慢日志聚合：按"总耗时 × 次数"排序，直接指出哪条语句在吃库
pt-query-digest /var/lib/mysql/slow.log | head -60
```

### EXPLAIN 每列看什么

```sql
EXPLAIN ANALYZE
SELECT o.id, o.amount FROM orders o
JOIN users u ON u.id = o.user_id
WHERE o.created_at > '2026-11-01' AND u.city = '石家庄';
```

| 列 | 关注点 |
| --- | --- |
| `type` | `ALL` 全表扫最差；`index` 扫全索引；`range`/`ref`/`eq_ref` 正常 |
| `key` | 实际命中的索引，`NULL` 表示没用上 |
| `rows` | 预估扫描行数，大得离谱说明统计信息旧或条件写错 |
| `filtered` | 过滤后剩余比例，低说明扫了很多废行 |
| `Extra` | `Using filesort`/`Using temporary` 要优化；`Using index` 是覆盖索引（好） |

`EXPLAIN ANALYZE`（8.0.18+）会真跑一遍并给实际耗时，比纯 `EXPLAIN` 准；老版本用 `EXPLAIN` 看估算。

### 输出怎么读

- **缓冲池命中率**：`Innodb_buffer_pool_reads`（物理读）占 `read_requests` 比例，健康值 < 1%；占比高说明缓冲池不够或访问模式太随机。
- **Threads_running**：正常应是个位数；持续两位数以上说明有语句在压着 CPU 或锁，要顺着慢日志找。
- **History list length**（InnoDB STATUS 的 TRANSACTIONS 段）：长事务会让它持续上涨，量级上千就该警惕未提交事务。
- **Max_used_connections**：接近 `max_connections` 说明连接池配过大或有泄漏；盲目调大上限会让内存与上下文切换一起爆。

### 索引失效与关键参数

索引失效常见原因：条件列上做了运算或函数（`WHERE DATE(created_at)=...` 改范围查询）；隐式类型转换（列 int 却传字符串）；前导模糊 `LIKE '%abc'`；复合索引没用最左列；`OR` 两边只有一边有索引；排序字段与索引顺序不一致导致 filesort。

```ini
innodb_buffer_pool_size = 60%物理内存   # 单实例专用机可到 70%
innodb_buffer_pool_instances = 8        # 大池分实例减少争用
innodb_flush_log_at_trx_commit = 1      # 1 最安全，2 性能好但可能丢 1 秒
innodb_io_capacity = 2000              # SSD 可调高
innodb_log_file_size = 1G               # 太小会导致频繁 checkpoint
tmp_table_size = 64M
max_allowed_packet = 64M
```

### 备份与恢复

```bash
# 逻辑备份（小库、迁移首选），--single-transaction 保证 InnoDB 一致性快照且不锁表
mysqldump --single-transaction --quick --routines --triggers \
  -h127.0.0.1 -uroot -p db_name | gzip > db_$(date +%F).sql.gz

# 物理备份（大库用 xtrabackup，不停机）
xtrabackup --backup --target-dir=/backup/full --user=root --password=xxx
xtrabackup --prepare --target-dir=/backup/full

# 恢复
gunzip < db_2026-11-27.sql.gz | mysql -uroot -p db_name
```

恢复演练至少验证三件事：表数量、关键表行数、`CHECKSUM TABLE` 或业务抽样查询。

```sql
-- 库/表体积排序
SELECT table_schema, ROUND(SUM(data_length+index_length)/1024/1024,1) AS mb
FROM information_schema.tables GROUP BY table_schema ORDER BY mb DESC;

-- 没主键的表（主从/CDC/去重场景的隐患）
SELECT t.table_schema, t.table_name FROM information_schema.tables t
WHERE t.table_schema NOT IN ('mysql','sys','information_schema','performance_schema')
  AND NOT EXISTS (SELECT 1 FROM information_schema.table_constraints c
    WHERE c.table_schema=t.table_schema AND c.table_name=t.table_name
      AND c.constraint_type='PRIMARY KEY');
```

### 判据表

| 现象 | 先看什么 | 结论 |
| --- | --- | --- |
| CPU 高、响应慢 | `Threads_running` + 慢日志 | 有慢语句压着，先定位 SQL 再谈加机器 |
| 偶发锁等待 | `data_lock_waits` + `innodb_trx` | 头号根因是长事务，先找开了事务不提交的代码 |
| 连接被拒 | `Max_used_connections` vs `max_connections` | 打满或泄漏，别先盲目调大上限 |
| 缓冲池命中率低 | `buffer_pool_reads/read_requests` | 池不够或随机访问多，核对 workload 再扩池 |
| 备份恢复后行数对不上 | 表数量 + 关键表行数 + checksum | 备份不完整或恢复中断，重跑备份链 |

### 五个坑

1. **`--single-transaction` 不适用 MyISAM**：它靠 InnoDB 事务快照保证一致性，MyISAM 表仍会被锁；混引擎库备份要另作安排。
2. **8.0 默认认证插件**：`caching_sha2_password` 在老客户端（5.1 驱动、部分旧工具）上连不上，报 `Authentication plugin cannot be loaded`；要么升级客户端，要么对兼容账号改 `mysql_native_password`。
3. **长事务是锁等待之源**：事务里夹了 HTTP 调用、批量更新或人工等待，会把行锁持到提交；排锁等待先按 `trx_started` 找最老事务。
4. **隐式类型转换掉索引**：`WHERE user_id = '123'`（列为 int）会让索引失效走全表扫；类型必须与列定义一致。
5. **盲目调大 `max_connections`**：每个连接都吃内存，上限翻倍可能直接 OOM；先查泄漏与连接池配置，再决定是否上调。
