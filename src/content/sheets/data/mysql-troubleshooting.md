---
title: MySQL 排障速查
summary: 连接、慢查询、锁等待、主从、空间与崩溃恢复，六类现象对应六组命令，附各字段判读。
group: 数据与存储
order: 2
tags: [mysql, 排障, 数据库]
---

### 连不上

```bash
mysqladmin -h 10.0.0.10 -u root -p ping
mysql -h 10.0.0.10 -u app -p -e 'SELECT 1'
```

| 报错 | 原因 |
| --- | --- |
| `Can't connect ... (111)` | 服务没起 / 端口没监听 |
| `(2003)` 但本机能连 | `bind-address` 只绑 127.0.0.1，或防火墙拦截 |
| `Access denied for user` | 账号/密码/来源 host 不匹配（`'app'@'%'` vs `'app'@'10.%'`） |
| `Too many connections` | `max_connections` 打满或连接泄漏 |
| `Host is blocked` | `max_connect_errors` 触发，`FLUSH HOSTS` 解除 |
| `Authentication plugin ... cannot be loaded` | 8.0 默认 caching_sha2，老客户端不支持 |

```sql
SHOW VARIABLES LIKE 'max_connections';
SHOW STATUS LIKE 'Threads_connected';
SHOW PROCESSLIST;                       -- 谁在连
SELECT user, host, plugin FROM mysql.user;
FLUSH HOSTS;
```

### 慢查询与 EXPLAIN

```sql
SHOW VARIABLES LIKE 'slow_query%';
SET GLOBAL slow_query_log = ON;
SET GLOBAL long_query_time = 1;
SET GLOBAL log_queries_not_using_indexes = ON;   -- 谨慎，日志会暴涨

EXPLAIN ANALYZE SELECT ...;              -- 8.0 真实执行统计
EXPLAIN SELECT ...;                      -- 估算
SHOW WARNINGS;                           -- 看优化器改写
```

```bash
mysqldumpslow -s t -t 10 /var/log/mysql/slow.log     # 按总耗时
pt-query-digest /var/lib/mysql/slow.log              # 更详细（percona-toolkit）
```

| 列 | 判读 |
| --- | --- |
| `type` | `ALL`（全表）最差，`index`/`range`/`ref`/`eq_ref` 逐步变好 |
| `key` | 为 NULL = 没用索引 |
| `rows` | 预估扫描行数，越大越慢 |
| `Extra` | `Using filesort`/`Using temporary` 要警惕 |

### 锁等待与主从

```sql
-- 8.0：谁在等谁
SELECT * FROM performance_schema.data_lock_waits;
SELECT * FROM performance_schema.data_locks;
SELECT r.trx_id waiting_trx, b.trx_id blocking_trx,
       b.trx_mysql_thread_id blocking_thread
FROM performance_schema.data_lock_waits w
JOIN information_schema.innodb_trx b ON b.trx_id = w.blocking_engine_transaction_id
JOIN information_schema.innodb_trx r ON r.trx_id = w.requesting_engine_transaction_id;

SHOW ENGINE INNODB STATUS\G            -- 搜 "LATEST DETECTED DEADLOCK"
KILL <thread_id>;                       -- 杀长事务（先确认是只读/可中断的）
```

锁等待常见根因：长事务（事务里做 HTTP 调用、批量更新）、无索引的更新锁全表、隔离级别过高。

```sql
SHOW SLAVE STATUS\G
```

| 字段 | 判读 |
| --- | --- |
| `Slave_IO_Running` | `Connecting` = 连不上主库（网络/账号） |
| `Slave_SQL_Running` | `No` = 回放出错，看 `Last_SQL_Error` |
| `Seconds_Behind_Master` | 会骗人，看位置差更准 |
| `Read_Master_Log_Pos` vs `Exec_Master_Log_Pos` | 差值 = 积压量 |
| `Last_IO_Error` / `Last_SQL_Error` | 真正的原因在这里 |

### 常用组合

```sql
-- ① 连接打满逐层：上限 → 已连 → 按用户/来源分级
SHOW VARIABLES LIKE 'max_connections';
SHOW STATUS LIKE 'Threads_connected';
SELECT user, host, COUNT(*) FROM information_schema.processlist GROUP BY user, host;

-- ② 锁等待找长事务：阻塞方线程 → 其在跑的语句
SELECT * FROM information_schema.innodb_trx ORDER BY trx_started;

-- ③ 主从延迟判读：先看 IO/SQL 线程，再对位置差，别只信 Seconds_Behind
SHOW SLAVE STATUS\G

-- ④ 空间盘点：库表体积 + 大 data_free 表 + binlog 占用
SELECT table_schema, ROUND(SUM(data_length+index_length)/1024/1024,1) AS mb
FROM information_schema.tables GROUP BY table_schema ORDER BY mb DESC;
SELECT table_name, ROUND(data_length/1024/1024,1) data_mb,
       ROUND(data_free/1024/1024,1) free_mb, engine
FROM information_schema.tables WHERE table_schema='db' ORDER BY data_free DESC LIMIT 10;
```

```bash
# binlog 占用与清理
mysql -e "SHOW BINARY LOGS;"
PURGE BINARY LOGS BEFORE DATE_SUB(NOW(), INTERVAL 7 DAY);
mysql -e "SET GLOBAL binlog_expire_logs_seconds = 604800;"   # 7 天
```

### 输出怎么读

- **缓冲池命中率**：`Innodb_buffer_pool_reads / read_requests` < 1% 健康；占比高说明池不够或访问随机。
- **临时表落盘比例**：`Created_tmp_disk_tables / Created_tmp_tables` < 25% 健康；偏高说明排序/分组超出 `tmp_table_size`。
- **Threads_running**：个位数正常，持续两位数说明有阻塞或慢语句压着。
- **`data_free` 大但空间不降**：InnoDB 不会自动归还操作系统，需要 `OPTIMIZE TABLE`（会锁表/重建，大表用 pt-online-schema-change）。
- **Seconds_Behind_Master 不可靠**：主库无新写时它可能显示 0，但回放仍积压；以两个位置的差值为准。

### 空间与崩溃恢复

```bash
# 启动失败先看错误日志
tail -100 /var/log/mysql/error.log
```

| 报错 | 处置 |
| --- | --- |
| `InnoDB: Database page corruption` | 从备份恢复；`innodb_force_recovery=1..6` 尝试导出数据 |
| `Cannot allocate memory` | buffer pool 太大 / 系统内存不足 |
| `Disk full` | 清 binlog、扩盘 |
| `Another process is using ...` | 残留 pid/socket，确认无进程后删除 |

```ini
# 应急只读模式（抢数据用），用完必须删掉这行
[mysqld]
innodb_force_recovery = 3
```

备份恢复：小库 `mysqldump --single-transaction --routines --triggers`；大库用 xtrabackup `--backup` → `--prepare` → `--copy-back`。`--single-transaction` 是 InnoDB 在线备份的关键，不加会锁表。

### 判据表

| 现象 | 先看什么 | 结论 |
| --- | --- | --- |
| 连接被拒 | `Threads_connected` 与用户分级 | 打满或泄漏，先找泄漏源再调上限 |
| 锁等待超时 | `innodb_trx` 最老事务 | 长事务阻塞，先中断它再排查业务 |
| 从库延迟 | 位置差与 `Last_*_Error` | IO/SQL 线程问题，不只看延迟数字 |
| 删数据后磁盘没降 | `data_free` 与引擎 | InnoDB 不自动还空间，需 OPTIMIZE |
| 启动即崩 | error.log 与内存/磁盘 | 页损坏走备份，OOM/满盘先解资源 |

### 五个坑

1. **8.0 认证插件兼容**：`caching_sha2_password` 在老客户端/旧驱动上连不上；别一上来改全局密码策略，先确认客户端版本，必要时对兼容账号单独用 `mysql_native_password`。
2. **`sql_slave_skip_counter` 盲目跳错**：跳过一条主从错误可能造成数据不一致；先看清 `Last_SQL_Error` 内容，GTID 模式走 GTID 跳过流程，确认影响面再跳。
3. **`innodb_force_recovery` 忘删**：应急只读模式下继续写入会加重损坏；抢完数据必须移除该参数并正常重启。
4. **无索引更新锁全表**：`UPDATE/DELETE` 条件没走索引会锁大量行甚至全表，放大锁等待；先核对执行计划再执行写操作。
5. **备份只备数据不备日志**：逻辑备份不含 binlog 点位，无法做 PITR；大库要配 xtrabackup + binlog 归档，恢复演练要验证表数、行数与抽样查询。
