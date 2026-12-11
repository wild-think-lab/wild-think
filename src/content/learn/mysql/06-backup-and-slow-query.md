---
title: 第 6 章 · 备份与慢查询：能救回来，也能跑得更快（手把手）
module: 熟练篇
summary: 从 mysqldump 一致性备份与恢复演练开始，再打开慢日志、用 digest 聚合出最贵的 SQL、按 EXPLAIN 加索引验证提速，最后用 binlog 做时间点恢复。
minutes: 90
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 检查命令 |
| --- | --- | --- |
| MySQL | 8.0+ | `mysql -uroot -p -e "SELECT VERSION();"` |
| 库表 | `shop` 库、第 5 章的 `account` 表 | `USE shop; SHOW TABLES;` |
| 磁盘 | 至少 2 GB 空闲（备份文件） | `df -h /var/lib/mysql` |
| 权限 | root 或具备 `SELECT, LOCK TABLES, SHOW VIEW, TRIGGER, RELOAD, REPLICATION CLIENT` | — |

**MySQL 还没装？**

```bash
# Ubuntu / Debian
sudo apt install -y mysql-server && sudo systemctl enable --now mysql

# Rocky / Alma 9
sudo dnf install -y mysql-server && sudo systemctl enable --now mysqld

# 或 Docker（两种系统通用）
docker run -d --name mysql8 -e MYSQL_ROOT_PASSWORD='ChangeMe-2026' -p 3306:3306 mysql:8.0
docker exec -it mysql8 mysql -uroot -p'ChangeMe-2026' -e "SELECT VERSION();"
# 预期：8.0.x
```

**本章所有命令都在 shell 里跑**（`mysqldump` 是客户端程序），不是进 mysql 交互界面跑。

## 一、先弄懂：备份分两种，慢查询要看聚合

### 逻辑备份 vs 物理备份

| 类型 | 工具 | 产物 | 优点 | 缺点 | 适合 |
| --- | --- | --- | --- | --- | --- |
| 逻辑备份 | `mysqldump` | SQL 文本 | 跨版本、可读、可单表恢复 | 慢、占空间、恢复更慢 | 小库（< 50 GB）、迁移 |
| 物理备份 | `xtrabackup` / 冷拷贝 | 数据文件 | 快、大库友好 | 版本/平台绑定 | 大库、生产日常 |

**选型一句话**：库小用 `mysqldump` 图省心，库大用 `xtrabackup` 图速度。**两者都不能替代"定期恢复演练"**——没恢复过的备份等于没有。

### 一致性备份的关键参数

`mysqldump` 默认会锁表（`--lock-tables`），线上会阻塞写入。InnoDB 表要用：

```bash
--single-transaction     # 开一个一致性快照，不锁表
--routines --triggers --events   # 存储过程/触发器/事件，默认不导
--master-data=2          # 记录 binlog 位点（做时间点恢复用）
```

`--single-transaction` 只对 InnoDB 有效；表里混了 MyISAM，那部分还是会锁。

### 慢查询不是"打开开关就完事"

慢日志只是**原始记录**。真正要回答的是三个问题：

1. 哪类 SQL 最耗时？（按 fingerprint 聚合，不是一条条看）
2. 它扫了多少行？（`EXPLAIN` 的 `rows`）
3. 加索引能不能解决？还是 SQL 本身要改？

`performance_schema.events_statements_summary_by_digest` 就是按"归一化后的 SQL 模板"聚合的表，比 `mysqldumpslow` 更适合定位。

### binlog 是"时间点恢复"的唯一手段

全量备份只能恢复到备份那一刻。备份之后误删了数据，要靠 binlog 重放：

```
全量备份（周一 2:00） + binlog（周一 2:00 → 误删前 1 秒） = 恢复到误删前
```

前提：`log_bin = ON`，且 binlog 没被过早清理。

## 二、动手 A：做一次能救命的备份

### 第 1 步：确认 binlog 开着

```sql
SHOW VARIABLES LIKE 'log_bin';
SHOW VARIABLES LIKE 'binlog_format';
-- 预期：log_bin = ON，binlog_format = ROW（MySQL 8 默认）
```

不是 ON 就要改 `my.cnf`（`log_bin=mysql-bin`）并重启，生产环境谨慎。

### 第 2 步：全量逻辑备份

```bash
mkdir -p /backup/mysql && cd /backup/mysql

mysqldump -uroot -p \
  --single-transaction \
  --routines --triggers --events \
  --master-data=2 \
  --databases shop \
  > shop-$(date +%F-%H%M).sql
# 输入密码后无输出即成功
```

```bash
ls -lh /backup/mysql/
# 预期：shop-2026-xx-xx-xxxx.sql，大小几 MB

head -30 /backup/mysql/shop-*.sql | grep -E 'CHANGE MASTER|CREATE DATABASE'
# 预期：-- CHANGE MASTER TO MASTER_LOG_FILE='mysql-bin.000003', MASTER_LOG_POS=157;
#       CREATE DATABASE /*!32312 IF NOT EXISTS*/ `shop`;
```

**记下 binlog 文件名与位点**，时间点恢复要用。

**出了错怎么办**：

| 报错 | 原因 | 处置 |
| --- | --- | --- |
| `Access denied; you need the PROCESS privilege` | 账号权限不足 | 用 root，或补 `PROCESS, RELOAD, REPLICATION CLIENT` |
| `mysqldump: command not found` | 只装了 server 没装 client | Ubuntu `apt install mysql-client`；Rocky `dnf install mysql` |
| 备份文件 0 字节 | 密码错但被重定向吞了错误 | 去掉 `>` 先看屏幕输出 |
| `Table 'shop.xxx' doesn't exist` | 库名写错 | `SHOW DATABASES;` 核对 |

### 第 3 步：恢复演练（最重要的一步）

**在另一台机器或另一个实例上恢复**，绝不覆盖生产：

```bash
# 模拟灾难：删掉 account 表
mysql -uroot -p -e "USE shop; DROP TABLE account;"
mysql -uroot -p -e "USE shop; SHOW TABLES;"
# 预期：account 不见了

# 恢复
mysql -uroot -p < /backup/mysql/shop-2026-xx-xx-xxxx.sql
# 预期：无输出即成功（有 ERROR 会打印）

mysql -uroot -p -e "USE shop; SELECT COUNT(*) FROM account;"
# 预期：4
```

**恢复常见坑**：备份里带 `CREATE DATABASE`，目标库已存在时不会报错但会 `USE` 过去；如果只想恢复单表，用 `--one-database` 或从 SQL 里截取表段。

### 第 4 步：单表恢复与只导结构

```bash
# 只备份一张表
mysqldump -uroot -p shop account > account-$(date +%F).sql

# 只要结构，不要数据（建测试库用）
mysqldump -uroot -p --no-data shop > shop-schema.sql

# 只要数据，不要建表语句
mysqldump -uroot -p --no-create-info shop account > account-data.sql
```

### 第 5 步：时间点恢复（PITR）演练

前提：有全量备份 + 备份之后的 binlog。

```bash
# 1. 查看当前 binlog 列表
mysql -uroot -p -e "SHOW BINARY LOGS;"
# 预期：mysql-bin.000001 ... 000003

# 2. 导出某段时间的 binlog（从备份位点之后开始）
mysqlbinlog --start-datetime="2026-12-11 10:00:00" \
            --stop-datetime="2026-12-11 10:30:00" \
            /var/lib/mysql/mysql-bin.000003 > /tmp/pitr.sql
# 注意：binlog 路径按实际 datadir 改

# 3. 恢复到临时实例验证（生产别直接灌主库）
mysql -uroot -p < /tmp/pitr.sql
```

真正做 PITR 时顺序是：恢复全量 → 从记录的位点开始重放 binlog → 到误操作前一条 `COMMIT` 停。

## 三、动手 B：把慢 SQL 揪出来并提速

### 第 1 步：打开慢日志

```sql
SET GLOBAL slow_query_log = ON;
SET GLOBAL long_query_time = 0.5;      -- 超过 0.5 秒就记，实验用
SET GLOBAL log_output = 'TABLE';       -- 写进 mysql.slow_log 表，方便查
SET GLOBAL log_queries_not_using_indexes = ON;   -- 顺便抓没走索引的

SHOW VARIABLES LIKE 'slow_query_log%';
SHOW VARIABLES LIKE 'long_query_time';
-- 预期：slow_query_log=ON，long_query_time=0.5
```

**注意**：`SET GLOBAL` 重启即失效。要永久生效写进 `my.cnf`：

```ini
[mysqld]
slow_query_log = 1
slow_query_log_file = /var/log/mysql/slow.log
long_query_time = 1
log_output = FILE
```

### 第 2 步：造几条慢 SQL

先造一张没索引的大表：

```sql
USE shop;
DROP TABLE IF EXISTS big_orders;
CREATE TABLE big_orders (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  status VARCHAR(20) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

-- 生成 20 万行（用递归 CTE，MySQL 8 支持）
SET SESSION cte_max_recursion_depth = 300000;
INSERT INTO big_orders (user_id, amount, status)
WITH RECURSIVE seq AS (
  SELECT 1 AS n
  UNION ALL SELECT n + 1 FROM seq WHERE n < 200000
)
SELECT n % 5000, ROUND(RAND() * 1000, 2),
       ELT(1 + n % 3, 'paid', 'pending', 'cancel')
FROM seq;

SELECT COUNT(*) FROM big_orders;
-- 预期：200000
```

跑三条会慢的查询：

```sql
SELECT COUNT(*) FROM big_orders WHERE status = 'paid';                 -- 无索引
SELECT * FROM big_orders WHERE user_id = 1234 ORDER BY created_at DESC LIMIT 20;  -- 无复合索引
SELECT COUNT(*) FROM big_orders WHERE DATE(created_at) = '2026-12-11'; -- 函数包住列
```

### 第 3 步：从 slow_log 表里捞出来

```sql
SELECT
  COUNT(*) AS cnt,
  ROUND(AVG(query_time), 3) AS avg_sec,
  ROUND(MAX(query_time), 3) AS max_sec,
  SUM(rows_examined) AS rows_examined,
  LEFT(sql_text, 80) AS sql_head
FROM mysql.slow_log
GROUP BY LEFT(sql_text, 80)
ORDER BY rows_examined DESC
LIMIT 10;
-- 预期：三条测试 SQL 出现，rows_examined 约 20 万
```

**看 `rows_examined` 比看耗时更有用**：扫 20 万行返回 1 行，问题一眼就看出来。

### 第 4 步：用 digest 表做全局聚合（生产更常用）

```sql
SELECT
  DIGEST_TEXT,
  COUNT_STAR AS exec_count,
  ROUND(SUM_TIMER_WAIT/1e12, 2) AS total_sec,
  ROUND(AVG_TIMER_WAIT/1e9, 2) AS avg_ms,
  SUM_ROWS_EXAMINED AS rows_examined,
  SUM_ROWS_SENT AS rows_sent
FROM performance_schema.events_statements_summary_by_digest
ORDER BY SUM_TIMER_WAIT DESC
LIMIT 10;
-- 预期：按总耗时排前 10，能看到你的测试 SQL
```

**重点看 `rows_examined / rows_sent` 的比值**，大于 100 基本就是"扫了一大片只取几行"。

### 第 5 步：EXPLAIN，然后加索引

```sql
EXPLAIN SELECT * FROM big_orders WHERE user_id = 1234 ORDER BY created_at DESC LIMIT 20;
```

预期看到：

```text
type: ALL          <- 全表扫
key: NULL          <- 没走索引
rows: 199xxx       <- 要扫 20 万行
Extra: Using where; Using filesort   <- 还额外排序
```

加复合索引（顺序很重要：等值条件在前，排序字段在后）：

```sql
ALTER TABLE big_orders ADD INDEX idx_user_created (user_id, created_at);
```

```sql
EXPLAIN SELECT * FROM big_orders WHERE user_id = 1234 ORDER BY created_at DESC LIMIT 20;
# 预期：type=ref，key=idx_user_created，rows 变成几十，Extra 里 Using filesort 消失
```

```sql
-- 实测耗时对比（开 profiling 或直接看 slow_log）
SELECT * FROM big_orders WHERE user_id = 1234 ORDER BY created_at DESC LIMIT 20;
```

**函数包列那条**：`WHERE DATE(created_at) = ...` 无法走索引，改成范围查询：

```sql
-- 改法
SELECT COUNT(*) FROM big_orders
WHERE created_at >= '2026-12-11 00:00:00'
  AND created_at <  '2026-12-12 00:00:00';
```

```sql
ALTER TABLE big_orders ADD INDEX idx_created (created_at);
EXPLAIN SELECT COUNT(*) FROM big_orders
WHERE created_at >= '2026-12-11 00:00:00' AND created_at < '2026-12-12 00:00:00';
# 预期：type=range，key=idx_created
```

### 第 6 步：收尾

```sql
SET GLOBAL slow_query_log = OFF;   -- 实验完关掉，避免日志表涨太快
TRUNCATE TABLE mysql.slow_log;     -- 清空实验数据（可选）
DROP TABLE big_orders;             -- 20 万行占空间，实验完删掉
```

## 四、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `mysqldump` 卡住不动 | 有 MyISAM 表被锁 / 大表导出慢 | `SHOW PROCESSLIST` 看状态，确认是否 MyISAM |
| 备份文件比库还小很多 | 漏了 `--routines/--triggers` 或库名写错 | `grep -c "CREATE TABLE"` 数表数量 |
| 恢复报 `Table already exists` | 目标库已有同名表 | 先 `DROP DATABASE` 或加 `--add-drop-table` |
| 恢复后数据少一截 | 备份时正在写入 / 没用 `--single-transaction` | 重做一致性备份 |
| 慢日志里没记录 | `long_query_time` 太大 / `log_output` 配错 | `SHOW VARIABLES LIKE 'long_query_time'` |
| 慢日志表暴涨 | `log_output=TABLE` 且没清理 | 定期 `TRUNCATE mysql.slow_log`，或改用 FILE |
| `EXPLAIN` 显示 `type=ALL` | 没索引 / 条件带函数 | 加索引或改写 SQL |
| 加索引后仍全表扫 | 索引选择性太低 / 条件类型不匹配 | `SHOW INDEX`，检查隐式类型转换 |
| PITR 重放报错 | binlog 位点不对 / 格式是 STATEMENT | 核对 `--master-data` 记录的位点 |

## 五、五个坑

1. **备份从不做恢复演练**
   现象：真出事时才发现备份是空的 / 恢复报错。
   原因：只验证"文件生成了"，没验证"能恢复"。
   怎么避免：每月一次恢复演练，恢复到独立实例并核对行数。

2. **线上用默认 `mysqldump`**
   现象：备份期间业务写入被锁，接口超时。
   原因：默认 `--lock-tables` 锁表。
   怎么避免：InnoDB 加 `--single-transaction`，并避开业务高峰。

3. **只备份不备 binlog**
   现象：能恢复到昨晚，恢复不到"误删前 1 秒"。
   原因：没有 binlog 就无法做时间点恢复。
   怎么避免：确认 `log_bin=ON`，binlog 保留天数 ≥ 备份周期 × 2。

4. **慢日志开了不看**
   现象：慢查询一直有，没人治理。
   原因：`log_output=FILE` 且没人分析，文件被轮转删掉。
   怎么避免：用 `digest` 表定期出 Top 10，纳入每周巡检。

5. **见慢就加索引**
   现象：索引越加越多，写入变慢、优化器选错索引。
   原因：没先看 `rows_examined` 与 SQL 本身是否可改写。
   怎么避免：先 `EXPLAIN`，优先改 SQL（去函数、加范围条件），再加必要索引，一次只加一个并复测。

## 六、本章要点与练习

**要点**

- 逻辑备份 `mysqldump` 图省心，物理备份 `xtrabackup` 图速度，两者都要演练恢复；
- InnoDB 一致性备份三件套：`--single-transaction --routines --triggers`；
- binlog + 全量备份 = 时间点恢复；
- 慢查询先看 `rows_examined`，再看 `EXPLAIN` 的 `type/key/rows`；
- 索引顺序：等值列在前、排序列在后；函数包列必然失效。

**练习**

1. 用 `--no-data` 导一份纯结构，在另一个库导入，验证表结构一致。
2. 删掉 `big_orders` 的一个索引，对比 `EXPLAIN` 的 `rows` 与执行时间。
3. 把 `long_query_time` 调到 0.1，跑 10 条查询，统计有几条进慢日志。
4. 从 `events_statements_summary_by_digest` 里找出 `rows_examined/rows_sent` 最大的一条，写出优化方案。
5. 用全量备份 + binlog 把一条被误删的记录恢复到删除前，记录完整命令序列。
