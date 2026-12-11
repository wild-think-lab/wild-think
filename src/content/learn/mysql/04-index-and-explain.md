---
title: 第 4 章 · 索引与 EXPLAIN：为什么这条 SQL 慢（手把手定位）
module: 入门篇
summary: 用查字典的比喻讲 B+ 树索引，从一条慢查询出发开慢日志、看 EXPLAIN 四列、加对索引、再验证，并列出七种索引失效写法。
minutes: 80
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **MySQL 8.0+**：已按 [第 1 章](/wild-think/learn/mysql/01-what-is-a-database/) 装好，`mysql -uroot -p -e "SELECT VERSION();"` 有输出
- **库表**：已建 `shop` 库（第 1、2 章）
- **权限**：能建库建表（root 或有 DDL 权限的账号）

**还没装？两条路**：

- **路线 A（裸机）**：`sudo dnf install -y mysql-server` 或 `sudo apt install -y mysql-server`，然后 `systemctl enable --now mysqld`。
- **路线 B（Docker）**：`docker run -d --name mysql8 -e MYSQL_ROOT_PASSWORD=*** -p 3306:3306 mysql:8.0`，再用 `docker exec -it mysql8 mysql -uroot -p` 进入。

> 两种方式 SQL 完全一样，只是"怎么进到客户端"不同。

## 一、先弄懂：索引为什么快

没有索引 = **逐行翻书找关键词**（全表扫，`type=ALL`）；有索引 = **先查目录再翻到那一页**。

InnoDB 的索引是 **B+ 树**：非叶子节点存键，叶子节点存数据（主键索引）或主键值（二级索引）。特点：

- **有序**，所以范围查询快；
- **层数少**（几百万行通常 3 层），查一次最多几次磁盘读；
- 二级索引查完还要**回表**（用主键再查一次主键索引）—— 所以 `SELECT *` 比 `SELECT id` 慢。

**代价**：每个索引都占空间、拖慢写入（INSERT/UPDATE 要维护索引树）。所以"索引不是越多越好"。

## 二、动手 A：造数据、找慢查询

```sql
USE shop;
-- 造 10 万行（用递归 CTE，MySQL 8 支持）
SET SESSION cte_max_recursion_depth = 100000;
INSERT INTO orders (user_id, amount, status, created_at)
WITH RECURSIVE seq(n) AS (
  SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < 100000
)
SELECT n % 500 + 1, ROUND(RAND()*500,2), n % 3, NOW() - INTERVAL n MINUTE FROM seq;
```

### 开慢查询日志

```sql
SET GLOBAL slow_query_log = ON;
SET GLOBAL long_query_time = 1;
SHOW VARIABLES LIKE 'slow_query_log_file';
```

```bash
sudo tail -20 /var/lib/mysql/*-slow.log
# 预期：Query_time、Rows_examined、Rows_sent 与 SQL
```

**看 `Rows_examined` 与 `Rows_sent` 的比例**：扫 10 万行只返回 10 行 = 典型缺索引。

## 三、动手 B：读懂 EXPLAIN 四列

```sql
EXPLAIN SELECT id, amount FROM orders WHERE user_id = 500 ORDER BY created_at DESC LIMIT 10;
```

| 列 | 看什么 | 好/坏 |
| --- | --- | --- |
| `type` | 访问方式 | `const`/`eq_ref`/`ref`/`range` 好；`index` 一般；**`ALL` 全表扫最差** |
| `key` | 用了哪个索引 | `NULL` = 没走索引 |
| `rows` | 预估扫描行数 | 越小越好，接近总行数就是问题 |
| `Extra` | 附加信息 | `Using index` 好（覆盖索引）；`Using filesort`/`Using temporary` 要警惕 |

进阶用 `EXPLAIN ANALYZE`（MySQL 8.0.18+）看真实耗时：

```sql
EXPLAIN ANALYZE SELECT id FROM orders WHERE user_id = 500;
# 预期：actual time=... rows=... loops=...
```

## 四、动手 C：加对索引

```sql
-- 现状：只有主键，user_id 无索引 → type=ALL
EXPLAIN SELECT id, amount FROM orders WHERE user_id = 500;

-- 加复合索引，顺序：等值列在前，排序列在后
ALTER TABLE orders ADD KEY idx_user_created (user_id, created_at);
ANALYZE TABLE orders;

EXPLAIN SELECT id, amount FROM orders WHERE user_id = 500 ORDER BY created_at DESC LIMIT 10;
# 预期：type=ref，key=idx_user_created，rows 大幅下降
```

**复合索引的最左前缀原则**：`(user_id, created_at)` 能支撑 `WHERE user_id=?`、`WHERE user_id=? ORDER BY created_at`，但**不能**单独支撑 `WHERE created_at=?`。

**排序方向**：`ORDER BY created_at DESC` 若与索引方向相反，8.0 之前会 filesort；MySQL 8 支持降序索引 `(user_id, created_at DESC)`。

## 五、动手 D：七种索引失效写法

| 写法 | 为什么失效 | 改法 |
| --- | --- | --- |
| `WHERE DATE(created_at)='2026-12-01'` | 列上套函数 | 改范围 `>= '2026-12-01' AND < '2026-12-02'` |
| `WHERE user_id = '500'`（列是数字） | 隐式类型转换 | 传数字 |
| `WHERE name LIKE '%红'` | 前置通配 | 改 `LIKE '红%'` 或用全文索引 |
| `WHERE a=1 OR b=2`（不同列） | 无法单索引 | 拆成 UNION 或建联合索引 |
| `WHERE user_id + 1 = 501` | 列参与运算 | 把运算移到右边 |
| `WHERE status != 1` | 选择性低/不等于 | 改 `IN` 或加更优索引 |
| 复合索引只用第二列 `WHERE created_at=?` | 违反最左前缀 | 补第一列或新建索引 |

验证一条：

```sql
EXPLAIN SELECT * FROM orders WHERE DATE(created_at) = '2026-12-01';
# 预期：type=ALL
EXPLAIN SELECT * FROM orders WHERE created_at >= '2026-12-01' AND created_at < '2026-12-02';
# 预期：type=range，key=idx_user_created（若该索引可用）
```

## 六、动手 E：覆盖索引减少回表

```sql
-- 需要 amount，但索引是 (user_id, created_at) → 要回表
EXPLAIN SELECT amount FROM orders WHERE user_id = 500;
-- 改成覆盖索引
ALTER TABLE orders ADD KEY idx_user_amount (user_id, amount);
EXPLAIN SELECT amount FROM orders WHERE user_id = 500;
# 预期：Extra 出现 Using index
```

**代价**：多一个索引 = 写入更慢、空间更大。只给高频查询建。

## 七、判据表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `type=ALL` 且 rows 很大 | 没索引或失效 | 按 WHERE/ORDER 建索引 |
| `key` 有值但仍慢 | 回表多/扫描行多 | 覆盖索引或收窄条件 |
| `Using filesort` | 排序无索引支撑 | 建含排序列的复合索引 |
| `Using temporary` | GROUP BY 无索引 | 让分组列走索引 |
| 加了索引没生效 | 统计信息旧 | `ANALYZE TABLE` |
| 写入变慢 | 索引过多 | 删低价值索引 |

## 八、五个坑

1. **给每个列都建单列索引**
   现象：写入慢、优化器选错。
   怎么避免：按真实查询建复合索引。

2. **复合索引顺序随意**
   现象：最左前缀不满足，白建。
   怎么避免：等值列在前、范围/排序列在后。

3. **`SELECT *` 破坏覆盖索引**
   现象：本可避免的回表又回来了。
   怎么避免：只取需要的列。

4. **不看 `rows` 只看 `type`**
   现象：以为 `ref` 就快，实际扫几十万行。
   怎么避免：`rows` 与 `filtered` 一起看。

5. **生产直接 `ALTER` 大表**
   现象：锁表数分钟。
   怎么避免：`pt-online-schema-change`/`gh-ost`，或低峰执行。

## 九、本章要点与练习

**要点**

- 索引是 B+ 树，有序所以快；二级索引要回表。
- `EXPLAIN` 四列：`type`、`key`、`rows`、`Extra`。
- 复合索引遵守最左前缀，等值在前、排序在后。
- 七种失效写法，最常见是列上套函数与隐式转换。
- 覆盖索引能免回表，但索引越多写入越慢。

**练习**

1. 造 10 万行数据，用慢日志找出一条 `Rows_examined` 远大于 `Rows_sent` 的 SQL。
2. 对该 SQL 做 `EXPLAIN`，记录四列，加索引后再对比。
3. 逐个复现七种失效写法，用 `EXPLAIN` 证明并写出改法。
4. 建一个覆盖索引，验证 `Extra` 出现 `Using index`。
