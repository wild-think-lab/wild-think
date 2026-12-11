---
title: 第 10 章 · 常见故障排查：从"连不上"到"越来越慢"（手把手）
module: 进阶篇
summary: 把 MySQL 故障分成"连不上、变慢、写入被拒、数据异常"四类，每类给一条从外到内的排查路径，配可达的最小复现命令与处置动作，最后整理成值班手册。
minutes: 110
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| MySQL | 8.0+（第 5–9 章同一实例） | 不重启即可做大部分实验 |
| 慢日志 | 能开 | `slow_query_log=ON` |
| 权限 | root | 要看 `performance_schema` |
| 系统工具 | `top / ss / df / iostat` | 装 `sysstat` 才有 iostat |

```bash
mysql -uroot -p -e "SELECT @@slow_query_log, @@long_query_time;"
# 预期：1 | 1.000000 或 10.000000

mysql -uroot -p -e "SET GLOBAL slow_query_log=ON; SET GLOBAL long_query_time=1;"
```

**装 sysstat：** `sudo dnf install -y sysstat`（Rocky）或 `sudo apt install -y sysstat`（Ubuntu）。

## 一、先弄懂：四类故障，四条路径

| 类型 | 典型现象 | 第一个动作 |
| --- | --- | --- |
| **连不上** | `Can't connect`、`Too many connections` | 查进程、端口、认证 |
| **变慢** | 查询超时、CPU 高 | 抓正在跑的 SQL |
| **写入被拒** | `Disk full`、`Read-only` | 查磁盘与只读状态 |
| **数据异常** | 主从不一致、行数不对 | 查复制状态与 binlog |

**核心原则**：**先看正在发生什么，再看历史**。`SHOW PROCESSLIST` 是 MySQL 的 `top`，任何时候第一眼看它。

### 排查顺序（从外到内）

```
网络/端口 → 服务进程 → 认证与权限 → 连接数 → SQL 执行 → 锁 → 磁盘 → 复制
```

**别跳步**：直接上去看慢日志，很可能漏掉"服务根本没起来"这种最简单的原因。

## 二、动手 A：连不上

### 第 1 步：确认服务在不在

```bash
sudo systemctl status mysql 2>/dev/null || sudo systemctl status mysqld
# 预期：active (running)

sudo ss -lntp | grep 3306
# 预期：0.0.0.0:3306 或 127.0.0.1:3306 有进程监听
```

**只有 `127.0.0.1:3306`**：`bind-address` 限制为本机，外部连不上是设计如此。

```bash
mysql -uroot -p -e "SHOW VARIABLES LIKE 'bind_address';"
# 预期：127.0.0.1 或 *
```

改成 `0.0.0.0`（或具体网卡 IP）并重启，同时确认防火墙放行：

```bash
# Rocky
sudo firewall-cmd --add-port=3306/tcp --permanent && sudo firewall-cmd --reload
# Ubuntu
sudo ufw allow 3306/tcp
```

### 第 2 步：区分四类认证错误

```bash
mysql -h 127.0.0.1 -u app -p'wrong' -e "SELECT 1"
# 预期：ERROR 1045 (28000): Access denied for user 'app'@'localhost'
```

| 错误码 | 含义 | 处置 |
| --- | --- | --- |
| 1045 | 用户名/密码错 | 核对账号与密码，注意 `@host` 部分 |
| 1130 | 该 host 不允许连接 | `CREATE USER 'u'@'%'` 或补对应 host |
| 2003 | 连不上（端口/网络） | 查端口、防火墙、bind-address |
| 1129 | 因多次失败被锁 | `FLUSH HOSTS` 或等 `max_connect_errors` 重置 |

**`@localhost` 与 `@%` 是两个不同账号**：`app@localhost` 存在不代表 `app@192.168.1.%` 能用。

```bash
mysql -uroot -p -e "SELECT user, host, plugin FROM mysql.user WHERE user='app';"
# 预期：看清到底有哪些 host 的 app 账号
```

**MySQL 8 默认 `caching_sha2_password`**，老客户端会报 `Authentication plugin cannot be loaded`。处置：升级客户端，或对该账号改用 `mysql_native_password`（仅在必须兼容旧客户端时）。

### 第 3 步：`Too many connections`

```bash
mysql -uroot -p -e "SHOW STATUS LIKE 'Threads_connected'; SHOW VARIABLES LIKE 'max_connections';"
# 预期：比如 151 | 151
```

```bash
mysql -uroot -p -e "SHOW PROCESSLIST;" | head -30
# 看 Command 列：大量 Sleep 说明连接没释放；大量 Query 说明 SQL 卡住
```

```bash
# 统计各状态连接数
mysql -uroot -p -e "
SELECT command, COUNT(*) c FROM information_schema.processlist GROUP BY command ORDER BY c DESC;"
# 预期：Sleep 占大头 → 应用连接池没复用或泄漏
```

**临时救急**（能进得去的前提下）：

```bash
mysql -uroot -p -e "SET GLOBAL max_connections=500;"
```

**根治**：查应用连接池配置（最大连接数 × 实例数 ≤ max_connections × 0.8），并确认没有连接泄漏。

### 第 4 步：连接被莫名断开

```bash
mysql -uroot -p -e "SHOW VARIABLES LIKE 'wait_timeout'; SHOW VARIABLES LIKE 'interactive_timeout';"
# 预期：28800（8 小时）
```

应用连接池如果有闲置 8 小时以上的连接，会被服务端断开，客户端拿到 `MySQL server has gone away`。

**处置**：连接池设置 `maxLifetime` 小于 `wait_timeout`（例如 25 分钟），并开启连接有效性检测。

## 三、动手 B：越来越慢

### 第 1 步：先抓正在跑的 SQL

```bash
mysql -uroot -p -e "
SELECT id, user, time, state, LEFT(info, 80) AS sql_text
FROM information_schema.processlist
WHERE command='Query' AND time > 2
ORDER BY time DESC LIMIT 10;"
# 预期：列出执行超过 2 秒的 SQL
```

**`state` 列是判断关键**：

| state | 含义 |
| --- | --- |
| `Sending data` | 正在读数据/排序（多为缺索引、全表扫） |
| `Locked` | 等表锁 |
| `Waiting for ... lock` | 等行锁/元数据锁 |
| `Copying to tmp table` | 临时表太大 |
| `Sorting result` | 排序耗内存/磁盘 |
| `Opening tables` | 频繁开关表（少见） |

### 第 2 步：EXPLAIN 看执行计划

```bash
mysql -uroot -p -e "USE shop; EXPLAIN SELECT * FROM account WHERE name='A'\G"
# 预期：type=ALL（全表扫）、rows≈表行数、key=NULL
```

**三个字段定生死**：

| 字段 | 好 | 坏 |
| --- | --- | --- |
| `type` | `const/ref/range` | `ALL`（全表扫）、`index`（全索引扫） |
| `rows` | 小 | 接近总行数 |
| `Extra` | `Using index` | `Using filesort`、`Using temporary` |

```bash
# 加索引再对比
mysql -uroot -p -e "USE shop; ALTER TABLE account ADD INDEX idx_name(name);"
mysql -uroot -p -e "USE shop; EXPLAIN SELECT * FROM account WHERE name='A'\G"
# 预期：type=ref，key=idx_name，rows 很小
```

**索引不是越多越好**：每个索引都拖慢写入并占空间。用 `sys.schema_unused_indexes` 找没人用的索引。

```bash
mysql -uroot -p -e "SELECT * FROM sys.schema_unused_indexes LIMIT 10;"
# 预期：列出未被使用的索引（需要有查询历史）
```

### 第 3 步：锁等待

```bash
mysql -uroot -p -e "
SELECT * FROM sys.innodb_lock_waits\G"
# 预期：blocking_pid / waiting_pid / waiting_query 一目了然
```

```bash
# 看谁在等、谁在挡
mysql -uroot -p -e "
SELECT r.trx_id waiting_trx, r.trx_mysql_thread_id waiting_thread,
       b.trx_id blocking_trx, b.trx_mysql_thread_id blocking_thread,
       r.trx_query waiting_query, b.trx_query blocking_query
FROM performance_schema.data_lock_waits w
JOIN information_schema.innodb_trx b ON b.trx_id = w.blocking_engine_transaction_id
JOIN information_schema.innodb_trx r ON r.trx_id = w.requesting_engine_transaction_id;"
```

**处置顺序**：

1. 找出长事务（`trx_started` 很早的）；
2. 优先 kill **阻塞方**（`blocking_thread`），不是等待方；
3. 事后优化：把大事务拆小，确保更新走索引（否则会锁全表）。

```bash
mysql -uroot -p -e "KILL <blocking_thread>;"
```

**`KILL` 前确认它不是在跑重要批处理**，否则可能造成更大的回滚开销。

### 第 4 步：慢日志定位历史问题

```bash
mysql -uroot -p -e "SHOW VARIABLES LIKE 'slow_query_log_file';"
# 预期：/var/lib/mysql/xxx-slow.log

sudo tail -50 /var/lib/mysql/*-slow.log
# 预期：能看到 # Query_time / # Rows_examined / 具体 SQL
```

**`Rows_examined` 远大于 `Rows_sent`** 是最典型的"扫了很多只返回几条"，几乎一定是缺索引。

```bash
# 用 mysqldumpslow 汇总
sudo mysqldumpslow -s t -t 10 /var/lib/mysql/*-slow.log
# 预期：按总耗时排前 10 的 SQL
```

**MySQL 8 也可以用 `sys.statement_analysis`**：

```bash
mysql -uroot -p -e "SELECT query, exec_count, total_latency, rows_examined_avg FROM sys.statement_analysis ORDER BY total_latency DESC LIMIT 10;"
```

## 四、动手 C：写入被拒与数据异常

### 第 1 步：磁盘满

```bash
mysql -uroot -p -e "SHOW VARIABLES LIKE 'datadir';"
df -h /var/lib/mysql
# 预期：Use% 接近 100%
```

```bash
sudo du -sh /var/lib/mysql/* | sort -h | tail -10
# 预期：找出最大的库/表/日志
```

**先别删文件**，按顺序处置：

1. 清理 binlog：`PURGE BINARY LOGS BEFORE DATE_SUB(NOW(), INTERVAL 7 DAY);`
2. 清理慢日志/错误日志（可 truncate）；
3. 清理大表历史数据（`DELETE` 分批 + 后续 `OPTIMIZE`）；
4. 扩容磁盘。

```bash
mysql -uroot -p -e "PURGE BINARY LOGS BEFORE DATE_SUB(NOW(), INTERVAL 7 DAY);"
# 预期：Query OK
```

**删 binlog 前确认没有从库还在用**：`SHOW REPLICA STATUS` 看 `Relay_Master_Log_File`。

### 第 2 步：误入只读

```bash
mysql -uroot -p -e "SELECT @@read_only, @@super_read_only;"
# 预期：1 | 1 说明被设为只读
```

```bash
mysql -uroot -p -e "SET GLOBAL super_read_only=OFF; SET GLOBAL read_only=OFF;"
# 顺序不能反：super_read_only=ON 时会忽略 read_only=OFF
```

**为什么会被设成只读**：主从切换后旧主被降级、运维手工保护、云数据库主备切换中。

### 第 3 步：主从不一致

```bash
mysql -uroot -p -e "SHOW REPLICA STATUS\G" | grep -E "Running|Behind|Last_Error|SQL_Delay"
# 预期：Replica_IO_Running: Yes，Replica_SQL_Running: Yes，Seconds_Behind_Source 接近 0
```

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| `IO_Running: Connecting` | 网络/账号/权限 | 看 `Last_IO_Error` |
| `SQL_Running: No` | 主从数据冲突 | 看 `Last_SQL_Error`，`SET GLOBAL sql_replica_skip_counter` 或重建 |
| `Seconds_Behind_Source` 持续增大 | 从库跟不上 | 看从库 IO/CPU，考虑并行复制 |
| 1062 主键冲突 | 主库写了从库也有的数据 | 定位差异行，修复后跳过 |

```bash
mysql -uroot -p -e "SHOW REPLICA STATUS\G" | grep -A2 "Last_SQL_Error"
```

**根治主从不一致**：用 `pt-table-checksum` 校验 + `pt-table-sync` 修复，或直接重做从库（最稳）。

### 第 4 步：把排查写成值班手册

```text
【连不上】
1. systemctl status mysql
2. ss -lntp | grep 3306
3. 错误码 1045/1130/2003/1129 对表处置
4. Threads_connected vs max_connections
5. wait_timeout 与连接池 maxLifetime

【变慢】
1. processlist 抓 time>2 的 SQL，看 state
2. EXPLAIN 看 type/rows/Extra
3. sys.innodb_lock_waits 找阻塞方
4. 慢日志 + mysqldumpslow 排 TOP10

【写入被拒】
1. df -h datadir
2. read_only / super_read_only
3. PURGE BINARY LOGS（确认从库已消费）

【数据异常】
1. SHOW REPLICA STATUS 四个关键字段
2. Last_IO_Error / Last_SQL_Error
3. 校验工具或重建
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `ERROR 2003` | 服务没起/端口不通 | `ss -lntp`、防火墙 |
| `ERROR 1045` | 密码或 host 不匹配 | `mysql.user` 的 user/host |
| `ERROR 1130` | 该来源 IP 无账号 | 建对应 `'u'@'ip'` |
| `Too many connections` | 连接泄漏/池太小 | `processlist` 的 Sleep 数量 |
| `server has gone away` | 连接被 `wait_timeout` 断 | 池 `maxLifetime` 调小 |
| 查询偶发慢 | 缺索引/统计信息旧 | `EXPLAIN`、`ANALYZE TABLE` |
| 大批 `Locked` | 长事务阻塞 | `sys.innodb_lock_waits` |
| `Disk full` | binlog/数据增长 | `du -sh` 定位 |
| `Read-only` | 被降级或手工设 | `read_only` 变量 |
| 从库延迟增大 | 大事务/单线程回放 | `SHOW REPLICA STATUS` |

## 六、五个坑

1. **一上来就重启**
   现象：重启后问题消失，几天后又来，且丢掉了现场。
   怎么避免：先抓 `processlist` 与慢日志，再决定是否重启。

2. **只看慢日志不看实时**
   现象：当前卡死的 SQL 还没写进慢日志（没执行完）。
   怎么避免：先 `processlist` 看 `time` 列。

3. **KILL 等待方**
   现象：杀了没用，业务还是超时。
   怎么避免：kill 阻塞方（`blocking_thread`），或先提交/回滚长事务。

4. **`max_connections` 一路加大**
   现象：内存吃紧，问题依旧。
   怎么避免：先看是不是慢 SQL 占着连接，治根不治表。

5. **直接删 binlog 救磁盘**
   现象：从库断了，要重建。
   怎么避免：先看从库消费位点，再 `PURGE ... BEFORE`。

## 七、本章要点与练习

**要点**

- 四类故障四条路径，第一条命令永远是"看进程 + 看 `processlist`"；
- `state` 列告诉你 SQL 卡在哪一步；
- `EXPLAIN` 看 `type/rows/Extra`，`Using filesort` 与 `ALL` 是红灯；
- 锁等待找**阻塞方**，不是等待方；
- 磁盘满先清 binlog（确认从库已消费），再谈删数据；
- 从库异常先看 `Last_IO_Error` / `Last_SQL_Error`。

**练习**

1. 故意用错密码连库，记录 1045 错误，再建一个 `'app'@'%'` 账号验证 1130。
2. 写一个不带索引的 `WHERE`，用 `EXPLAIN` 看到 `ALL`，加索引后再看 `ref`。
3. 开两个会话制造行锁等待，用 `sys.innodb_lock_waits` 找出阻塞方并 kill。
4. 把 `long_query_time=0` 打开跑几条 SQL，用 `mysqldumpslow` 汇总。
5. 把 `read_only` 设为 ON 后尝试写入，记录报错并恢复。
