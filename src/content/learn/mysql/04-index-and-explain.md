---
title: 第 4 章 · 索引与 EXPLAIN：为什么这条 SQL 慢（手把手定位）
module: 基础篇
summary: 从"加了索引还是慢"讲起，先弄清 B+ 树与最左前缀，再用 EXPLAIN 逐列读懂执行计划，然后亲手造一条慢查询、加对索引、看 type 从 ALL 变 ref，最后讲覆盖索引、索引失效的六个真实原因与线上加索引的正确姿势。
minutes: 115
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky 用 `dnf`，Ubuntu 用 `apt`；**MySQL 版本差异很大**：8.0 的 EXPLAIN 有 `EXPLAIN ANALYZE`、`type=index_merge` 行为更聪明，5.7 **没有** `EXPLAIN ANALYZE`，也**不支持** 8.0 的 `utf8mb4_0900_ai_ci` 排序规则。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| MySQL | 5.7 / 8.0 | 本章示例兼容两者，差异处标注 |
| 数据量 | 至少 10 万行 | 数据太少优化器会走全表 |
| 权限 | 建表/建索引 | |

### 第 0 步：造一张有 10 万行的表

```bash
mysql -uroot -p lab -e "DROP TABLE IF EXISTS orders;"
mysql -uroot -p lab <<'SQL'
CREATE TABLE orders (
  id         BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id    INT UNSIGNED NOT NULL,
  status     TINYINT NOT NULL DEFAULT 0,
  amount     DECIMAL(10,2) NOT NULL,
  created_at DATETIME NOT NULL,
  remark     VARCHAR(128) DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
SQL
# 预期：无输出即成功
```

```bash
# 用存储过程批量插入 10 万行（避免一条条 insert）
mysql -uroot -p lab <<'SQL'
SET SESSION cte_max_recursion_depth = 200000;
INSERT INTO orders (user_id, status, amount, created_at, remark)
WITH RECURSIVE seq AS (
  SELECT 1 AS n
  UNION ALL SELECT n+1 FROM seq WHERE n < 100000
)
SELECT (n % 5000) + 1,
       (n % 5),
       ROUND(10 + (n % 900) / 7, 2),
       TIMESTAMPADD(MINUTE, -n, NOW()),
       CONCAT('note-', n)
FROM seq;
SQL

mysql -uroot -p lab -e "SELECT COUNT(*) FROM orders;"
# 预期：100000
```

**MySQL 5.7 没有 CTE**：改用 `INSERT ... SELECT FROM information_schema.columns a, ... b` 交叉连接生成行，或 `mysqlslap` 造数。

## 一、先弄懂：B+ 树与最左前缀

### InnoDB 索引长什么样

```
        [根节点: 20 | 50]
        /        |        \
 [2|5|9]     [22|30]     [55|80]      ← 非叶子只存键
   ↓            ↓            ↓
 叶子节点：键 + 主键值，双向链表串联（支持范围扫描与排序）
```

| 索引类型 | 存什么 | 回表 |
| --- | --- | --- |
| 聚簇索引（主键） | 整行数据 | 不需要 |
| 二级索引 | 索引列 + 主键值 | 通常需要 |
| 覆盖索引 | 查询列都在索引里 | 不需要 |

**这就是"覆盖索引快"的根源**：省掉一次按主键回表。

### 最左前缀原则

```sql
INDEX idx_abc (a, b, c)
```

| 查询条件 | 能用索引吗 |
| --- | --- |
| `a=?` | 能 |
| `a=? AND b=?` | 能 |
| `a=? AND b=? AND c=?` | 能 |
| `b=?` | **不能**（跳过最左列） |
| `a=? AND c=?` | 只能用 `a` |
| `a=? AND b>? AND c=?` | `c` 用不上（范围后中断） |

### EXPLAIN 的列（只看六个就够）

| 列 | 关注点 |
| --- | --- |
| `type` | 访问类型，`ALL` 最差、`ref`/`range` 尚可、`const` 最好 |
| `key` | 实际用了哪个索引，`NULL` = 没用 |
| `rows` | 预估扫描行数，越小越好 |
| `filtered` | 扫描后剩余比例 |
| `Extra` | `Using index`（覆盖）、`Using filesort`、`Using temporary` 是重点 |

## 二、动手 A：先看一条"没索引"的查询

### 第 1 步：查一个用户的所有订单

```bash
mysql -uroot -p lab -e "EXPLAIN SELECT id, amount FROM orders WHERE user_id = 123 ORDER BY created_at DESC LIMIT 20\G"
# 预期：type=ALL，key=NULL，rows≈100000，Extra 含 Using where; Using filesort
```

### 第 2 步：实测耗时

```bash
mysql -uroot -p lab -e "
SET profiling = 1;
SELECT id, amount FROM orders WHERE user_id = 123 ORDER BY created_at DESC LIMIT 20;
SHOW PROFILES;"
# 预期：Duration 明显偏大（数十毫秒级）
```

**MySQL 8.0 默认没有 profiling**：用 `EXPLAIN ANALYZE` 看实际耗时（5.7 用 `SHOW PROFILES` 或 `SELECT BENCHMARK`）。

### 第 3 步：加索引再对比

```bash
mysql -uroot -p lab -e "ALTER TABLE orders ADD INDEX idx_user_created (user_id, created_at);"
# 预期：Query OK, 0 rows affected（10 万行大约几百毫秒）

mysql -uroot -p lab -e "EXPLAIN SELECT id, amount FROM orders WHERE user_id = 123 ORDER BY created_at DESC LIMIT 20\G"
# 预期：type=ref，key=idx_user_created，rows 大幅下降，Extra 无 filesort
```

**索引顺序不能反**：`(created_at, user_id)` 对 `WHERE user_id=?` 几乎没用。

### 第 4 步：验证排序也被索引接管

```bash
mysql -uroot -p lab -e "EXPLAIN SELECT id FROM orders WHERE user_id = 123 ORDER BY created_at DESC LIMIT 20\G" | grep -E "key|Extra"
# 预期：key=idx_user_created，Extra 无 Using filesort
```

**`Using filesort` 消失的条件**：`WHERE` 与 `ORDER BY` 列组合符合索引最左前缀。

## 三、动手 B：六种索引失效的真实场景

### 场景 1：对索引列做函数/运算

```bash
mysql -uroot -p lab -e "EXPLAIN SELECT id FROM orders WHERE DATE(created_at) = '2026-12-01'\G" | grep -E "type|key"
# 预期：type=ALL，key=NULL（失效）

mysql -uroot -p lab -e "EXPLAIN SELECT id FROM orders WHERE created_at >= '2026-12-01' AND created_at < '2026-12-02'\G" | grep -E "type|key"
# 预期：type=range，key=idx_user_created（范围改写后可用）
```

### 场景 2：隐式类型转换

```bash
# user_id 是 INT，传字符串会转换
mysql -uroot -p lab -e "EXPLAIN SELECT id FROM orders WHERE user_id = '123'\G" | grep -E "type|key"
# 预期：仍能用索引（常量侧转换）

# 反过来：VARCHAR 列传数字才会失效
mysql -uroot -p lab -e "EXPLAIN SELECT id FROM orders WHERE remark = 123\G" | grep -E "type|key"
# 预期：type=ALL（数字转字符串导致列被函数包裹）
```

### 场景 3：前导通配符

```bash
mysql -uroot -p lab -e "EXPLAIN SELECT id FROM orders WHERE remark LIKE '%note-99%'\G" | grep -E "type|key"
# 预期：type=ALL
mysql -uroot -p lab -e "EXPLAIN SELECT id FROM orders WHERE remark LIKE 'note-99%'\G" | grep -E "type|key"
# 预期：前提是有 remark 索引才走 range；无索引仍 ALL
```

### 场景 4：OR 连接非索引列

```bash
mysql -uroot -p lab -e "EXPLAIN SELECT id FROM orders WHERE user_id=1 OR status=2\G" | grep -E "type|key|Extra"
# 预期：type=ALL（OR 有一侧无索引就退化为全表）
```

### 场景 5：跳最左列

```bash
mysql -uroot -p lab -e "EXPLAIN SELECT id FROM orders WHERE created_at > '2026-12-01'\G" | grep -E "type|key"
# 预期：type=ALL，key=NULL（idx_user_created 最左是 user_id）
```

### 场景 6：范围条件后接等值

```bash
mysql -uroot -p lab -e "ALTER TABLE orders ADD INDEX idx_status_user (status, user_id);"
mysql -uroot -p lab -e "EXPLAIN SELECT id FROM orders WHERE status=2 AND user_id=123\G" | grep -E "type|key"
# 预期：type=ref，key=idx_status_user
mysql -uroot -p lab -e "EXPLAIN SELECT id FROM orders WHERE status>2 AND user_id=123\G" | grep -E "type|key"
# 预期：type=range，只有 status 起作用
```

## 四、动手 C：覆盖索引与线上加索引

### 第 1 步：制造回表

```bash
mysql -uroot -p lab -e "EXPLAIN SELECT id, amount, remark FROM orders WHERE user_id=123\G" | grep -E "key|Extra"
# 预期：key=idx_user_created，Extra 里没有 Using index（要回表取 amount/remark）
```

### 第 2 步：用覆盖索引消掉回表

```bash
mysql -uroot -p lab -e "ALTER TABLE orders ADD INDEX idx_cover (user_id, created_at, amount);"
mysql -uroot -p lab -e "EXPLAIN SELECT id, amount FROM orders WHERE user_id=123 ORDER BY created_at DESC LIMIT 20\G" | grep -E "key|Extra"
# 预期：key=idx_cover，Extra 含 Using index
```

**覆盖索引的代价**：索引变大、写入变慢。只给热点查询用。

### 第 3 步：看索引基数与选择度

```bash
mysql -uroot -p lab -e "SHOW INDEX FROM orders\G" | grep -E "Key_name|Cardinality"
# 预期：status 基数约 5（低选择度），user_id 基数约 5000
```

**低选择度列单独建索引意义不大**（优化器可能直接不用），要放在组合索引的后面。

### 第 4 步：线上加索引不锁表

```bash
# MySQL 5.6+ InnoDB 支持 Online DDL
mysql -uroot -p lab -e "ALTER TABLE orders ADD INDEX idx_status_created (status, created_at), ALGORITHM=INPLACE, LOCK=NONE;"
# 预期：Query OK

# 大表更稳的做法：pt-online-schema-change（Percona Toolkit）
# pt-online-schema-change --alter "ADD INDEX idx_x (col)" D=lab,t=orders --execute
```

| 方式 | 锁表 | 适用 |
| --- | --- | --- |
| `ALGORITHM=INPLACE, LOCK=NONE` | 原则上不锁 DML | 多数加索引场景 |
| `pt-online-schema-change` | 不锁，建影子表 | 超大表、老版本 |
| `ALGORITHM=COPY` | 锁写 | 不得已 |

### 第 5 步：一条完整的"定位到优化"记录

```bash
mysql -uroot -p lab <<'SQL'
-- ① 找慢 SQL（需开 slow_query_log）
SELECT id, user_id, status FROM orders WHERE status = 3 ORDER BY created_at DESC LIMIT 50;
SQL

mysql -uroot -p lab -e "EXPLAIN SELECT id, user_id, status FROM orders WHERE status=3 ORDER BY created_at DESC LIMIT 50\G" | grep -E "type|key|rows|Extra"
# 预期：可能 type=ALL 或 key=idx_status_created 但 Extra 有 filesort

mysql -uroot -p lab -e "ALTER TABLE orders ADD INDEX idx_status_created_id (status, created_at, id);"
mysql -uroot -p lab -e "EXPLAIN SELECT id, user_id, status FROM orders WHERE status=3 ORDER BY created_at DESC LIMIT 50\G" | grep -E "key|Extra"
# 预期：key=idx_status_created_id，Extra 无 filesort
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `type=ALL` | 无可用索引 | `key=NULL` |
| `key=NULL` 但有索引 | 索引失效（函数/隐式转换/最左） | 改写条件 |
| `rows` 很大但结果少 | 选择度差 | 看 `filtered` |
| `Using filesort` | 排序无索引支撑 | 调整索引列序 |
| `Using temporary` | GROUP BY/UNION 需临时表 | 加覆盖索引或改写 |
| 加了索引反而慢 | 索引太大/写放大 | 看索引体积与写入量 |
| 优化器不用索引 | 基数低或回表成本高 | `FORCE INDEX` 验证再决定 |

## 六、五个坑

1. **只加索引不看顺序**
   现象：`(created_at, user_id)` 对 `WHERE user_id` 无效。
   怎么避免：等值列在前、范围列在后。

2. **对列做函数**
   现象：`DATE(created_at)=?` 全表扫。
   怎么避免：改成范围区间。

3. **以为索引越多越好**
   现象：写入变慢、磁盘涨。
   怎么避免：只留热点，定期清理无用索引。

4. **小表测优化**
   现象：几千行永远走全表，看不出差别。
   怎么避免：造 10 万行以上再测。

5. **生产直接 `ALTER TABLE` 大表**
   现象：锁表或主从延迟。
   怎么避免：`LOCK=NONE` 或 pt-osc，并在低峰执行。

## 七、本章要点与练习

**要点**

- InnoDB 二级索引存"索引列 + 主键"，覆盖索引可免回表；
- 最左前缀决定组合索引能不能用；
- EXPLAIN 六列：type、key、rows、filtered、Extra；
- 六种失效：函数、隐式转换、前导 `%`、OR、跳最左、范围中断；
- 线上加索引用 `ALGORITHM=INPLACE, LOCK=NONE` 或 pt-osc。

**练习**

1. 造 10 万行表，对比有无 `(user_id, created_at)` 索引的 EXPLAIN 与耗时。
2. 用 `DATE(created_at)=?` 与范围写法各查一次，比较 type。
3. 造一个覆盖索引，让 Extra 出现 `Using index`。
4. 把组合索引列序反过来，验证最左前缀失效。
5. 用 `SHOW INDEX` 找出表里基数最低的索引列并说明是否该保留。
