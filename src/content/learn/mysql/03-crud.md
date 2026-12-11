---
title: 第 3 章 · 增删改查：把 SQL 写对，而不是写多（手把手）
module: 入门篇
summary: 先背下 SQL 执行顺序，再逐条练 INSERT/SELECT/UPDATE/DELETE，重点讲"改之前先 SELECT 验证范围"和怎么用 EXPLAIN 看清有没有走索引。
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

## 一、先弄懂：SQL 的执行顺序不是书写顺序

你写的：

```sql
SELECT status, COUNT(*) AS c
FROM orders
WHERE created_at >= '2026-12-01'
GROUP BY status
HAVING COUNT(*) > 10
ORDER BY c DESC
LIMIT 5;
```

数据库实际按这个顺序执行：

```
FROM → WHERE → GROUP BY → HAVING → SELECT → ORDER BY → LIMIT
```

**三个直接后果**：

1. `WHERE` 里不能用 `SELECT` 里起的别名（那时还没算）；
2. `HAVING` 过滤聚合结果，`WHERE` 过滤原始行；
3. `LIMIT` 最后生效，所以"分页越深越慢"。

## 二、动手 A：INSERT（先准备数据）

```sql
USE shop;
INSERT INTO users (name,email) VALUES
  ('小红','hong@example.com'),
  ('小刚','gang@example.com');

INSERT INTO orders (user_id,amount,status,created_at) VALUES
  (1, 99.90, 1, '2026-12-01 10:00:00'),
  (1, 15.00, 0, '2026-12-05 12:30:00'),
  (2, 240.00, 1, '2026-12-06 09:15:00');
SELECT * FROM orders;
# 预期：3 行，id 自增
```

**批量插入比逐条快一个量级**：一次 `INSERT` 多组值，减少往返与事务开销。

## 三、动手 B：SELECT（五个最常用招式）

```sql
-- 1 选列，不要 SELECT *
SELECT id, amount, status FROM orders WHERE user_id = 1;

-- 2 条件：范围 + 排序
SELECT id, amount FROM orders
WHERE created_at >= '2026-12-01' AND amount > 50
ORDER BY amount DESC;

-- 3 聚合 + 分组
SELECT user_id, COUNT(*) AS cnt, SUM(amount) AS total
FROM orders GROUP BY user_id;

-- 4 连接（JOIN）
SELECT o.id, u.name, o.amount
FROM orders o
JOIN users u ON u.id = o.user_id
WHERE o.status = 1;

-- 5 分页
SELECT id FROM orders ORDER BY id LIMIT 10 OFFSET 20;
```

**JOIN 的三种**要分清：

| 类型 | 结果 |
| --- | --- |
| `INNER JOIN` | 两边都匹配的行 |
| `LEFT JOIN` | 左表全保留，右表没匹配补 NULL |
| `RIGHT JOIN` | 反之（可用 LEFT 改写） |

**`SELECT *` 为什么不好**：多读列、可能带大字段、索引覆盖失效、表结构变了应用会崩。

## 四、动手 C：UPDATE（改之前先验证）

```sql
-- 第 1 步：先 SELECT 同样的 WHERE，确认影响范围
SELECT id, status FROM orders WHERE status = 0 AND created_at < '2026-12-06';
# 预期：只有你打算改的那几行

-- 第 2 步：开事务改
START TRANSACTION;
UPDATE orders SET status = 2
WHERE status = 0 AND created_at < '2026-12-06';
# 预期：Rows matched: 1  Changed: 1
SELECT id, status FROM orders WHERE id IN (2);
COMMIT;   -- 确认无误再提交；不对就 ROLLBACK;
```

**红线三条**：

1. `UPDATE` 不带 `WHERE` 会改全表；
2. 生产必须先 `SELECT` 同条件验证行数；
3. 大批量改分批做（每批几千行），避免长事务与锁等待。

## 五、动手 D：DELETE 与"软删除"

```sql
START TRANSACTION;
DELETE FROM orders WHERE status = 2 AND created_at < '2026-01-01';
SELECT ROW_COUNT();   -- 确认删了几行
ROLLBACK;             -- 先回滚演练，确认后再真正 COMMIT
```

**生产更推荐软删除**：加 `deleted_at DATETIME NULL`，查询带 `WHERE deleted_at IS NULL`。好处是可恢复、可审计。

```sql
ALTER TABLE orders ADD COLUMN deleted_at DATETIME NULL;
UPDATE orders SET deleted_at = NOW() WHERE id = 2;
SELECT * FROM orders WHERE deleted_at IS NULL;
```

## 六、动手 E：用 EXPLAIN 看有没有走索引

```sql
EXPLAIN SELECT id, amount FROM orders WHERE user_id = 1 ORDER BY created_at DESC;
```

看四列就够：

| 列 | 关注点 |
| --- | --- |
| `type` | `const`/`ref`/`range` 好；`ALL` 是全表扫 |
| `key` | 实际用了哪个索引；`NULL` = 没走 |
| `rows` | 预估扫描行数，越小越好 |
| `Extra` | `Using index` 好；`Using filesort`/`Using temporary` 要警惕 |

```sql
-- 对比：有索引 (user_id, created_at)
EXPLAIN SELECT * FROM orders WHERE user_id = 1;
-- 预期：type=ref, key=idx_user_created

-- 反例：对索引列做函数运算
EXPLAIN SELECT * FROM orders WHERE DATE(created_at) = '2026-12-01';
-- 预期：type=ALL —— 索引失效
```

**索引失效的常见写法**：列上做函数、隐式类型转换（字符串列传数字）、`LIKE '%x'` 前置通配、`OR` 跨不同列。

## 七、动手 F：看会话是在跑还是等锁

```sql
SHOW PROCESSLIST;
-- 或
SELECT id,user,time,state,LEFT(info,60) FROM information_schema.processlist
WHERE command <> 'Sleep' ORDER BY time DESC;
```

`state` 里出现 `Waiting for ... lock` 就是被锁住了；`time` 很大说明长查询。处置：先 `EXPLAIN` 优化，别一上来 `KILL`。

## 八、判据表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `UPDATE` 影响 0 行 | WHERE 太严或值不匹配 | 先 `SELECT` 同条件 |
| 修改后数据没变 | 忘了 `COMMIT` | 检查事务是否提交 |
| `Lock wait timeout exceeded` | 长事务占锁 | 查 `processlist`，缩短事务 |
| 查询突然变慢 | 没走索引/数据量涨 | `EXPLAIN` 看 `type`/`rows` |
| 分页越翻越慢 | 深 `OFFSET` | 用"上次最大 id"游标分页 |
| `DELETE` 后空间没降 | InnoDB 不归还磁盘 | 属正常，需重建表才回收 |

## 九、五个坑

1. **`UPDATE`/`DELETE` 不带 `WHERE`**
   现象：全表被改/被删。
   怎么避免：先 `SELECT` 验证，事务里执行，必要时先备份。

2. **`SELECT *` + 大表**
   现象：IO 与网络放大。
   怎么避免：只取需要的列。

3. **在索引列上做函数**
   现象：全表扫。
   怎么避免：改写成范围条件（`>= 当日 00:00 AND < 次日 00:00`）。

4. **长事务不提交**
   现象：锁堆积、undo 膨胀。
   怎么避免：事务尽量短，改完立刻提交。

5. **`LIKE '%关键词'`**
   现象：索引失效。
   怎么避免：前置通配改用全文索引或搜索引擎。

## 十、本章要点与练习

**要点**

- 执行顺序：FROM → WHERE → GROUP BY → HAVING → SELECT → ORDER BY → LIMIT。
- `WHERE` 过滤行，`HAVING` 过滤聚合。
- UPDATE/DELETE 必须先 SELECT 验证范围，事务内执行。
- 软删除优于物理删除。
- `EXPLAIN` 看 `type`、`key`、`rows`、`Extra` 四列。

**练习**

1. 造 10 条订单，用 GROUP BY 统计每个用户的订单数与总金额。
2. 用 `LEFT JOIN` 找出"没有任何订单的用户"。
3. 对 `UPDATE` 做一次"SELECT 验证 → 事务 → 检查 ROW_COUNT → COMMIT"的完整流程。
4. 用 `EXPLAIN` 对比"索引列直接比较"与"索引列套函数"的 `type` 差异。
5. 用游标分页（`WHERE id > 上次最大 id LIMIT 10`）替代深 OFFSET，比较耗时。
