---
title: 第 3 章 · 增删改查：把 SQL 写对，而不是写多
module: 入门篇
summary: 理清查询执行顺序与表连接分工，更新前先验证范围，会看会话状态分辨在跑还是等锁。
minutes: 35
---

## 一、先弄懂它是什么

想象快递分拣线：先从车上卸包（FROM），按地址分出本区包裹（WHERE），再按线路捆成组（GROUP BY），最后贴上面单、按发车时间排序（SELECT、ORDER BY）。SQL 写在纸上的顺序和它实际执行的顺序不是一回事——按执行顺序想问题，很多“为什么别名不能用”“为什么分页很慢”的疑问自己就解开了。

一句话定义：增删改查就是对表中的行做四种操作：SELECT 找行、INSERT 加行、UPDATE 改行、DELETE 删行。这一章重点是把查询条件写准、把改动范围先框住，避免一条语句误伤全表。它不负责第 4 章的索引优化，索引是让同一条 SQL 跑得更快的手段。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 执行顺序 | 数据库解析语句的先后：FROM/JOIN → WHERE → GROUP BY → HAVING → SELECT → ORDER BY → LIMIT |
| WHERE | 分组、取列之前先筛行的条件子句，这里用不上 SELECT 刚起的别名 |
| JOIN | 把两张表按关联列拼成一张宽结果，分内连接与左连接 |
| 内连接（INNER JOIN） | 只保留两边都匹配上的行 |
| 左连接（LEFT JOIN） | 以左表为准，右表匹配不到的列补 NULL |
| 游标分页 | 用 `WHERE id < 上一页最后 id` 翻页，避免深翻页扫大量行 |
| 批量操作 | 一条语句处理多行；行数过大会长时间持锁、占 binlog |
| 行锁 | InnoDB 改动一行时锁住该行，别的会话改同一行就得排队 |
| PROCESSLIST | 当前实例上正在跑或挂着的会话列表，能看到谁在干什么 |
| State | 会话当前所处的内部状态，等锁、排序、发送数据都会写成不同字样 |

正文再补一句：**批量插入**一条语句塞几千行比循环单行插快得多，但单条太大反而占锁、占内存，需要分批。

## 二、动手：在订单表上跑通查询、更新与会话查看

**Step 1｜准备订单与用户数据**

沿用上一章的 `shop` 库，补一张 `users` 表并造几行订单，后面 JOIN、更新都在这套数据上复现。

```sql
USE shop;
CREATE TABLE IF NOT EXISTS users (
  id    BIGINT UNSIGNED PRIMARY KEY,
  name  VARCHAR(50) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO users (id, name) VALUES (1001, '张三'), (1002, '李四');
INSERT INTO orders (order_no, user_id, amount, status, created_at) VALUES
('NO20261201002', 1001, 199.00, 1, '2026-12-01 09:10:00'),
('NO20261201003', 1002, 58.50, 0,  '2026-12-01 09:20:00');
-- 预期：orders 共 3 行，users 共 2 行
```

若提示表已存在且结构不同，先 `DROP TABLE` 练习表重建；数据对不上就重新跑一遍 INSERT。

**Step 2｜按执行顺序写一条查询，分清 WHERE 与 JOIN**

先想“要哪些行、哪些列”，关联条件写在 `ON` 里，筛主表的条件写在 `WHERE` 里。

```sql
SELECT o.id, o.order_no, u.name, o.amount
FROM orders o
JOIN users u ON u.id = o.user_id
WHERE o.status = 1
ORDER BY o.created_at DESC
LIMIT 20;
-- 预期：只返回 status=1 的订单，应看到 1 行（199.00 那条）
```

注意 `WHERE` 在 `SELECT` 之前执行，所以 `WHERE` 里不能用 `SELECT` 刚起的别名；`ORDER BY` 在其后，可以用别名。若左连接后又在 `WHERE` 里写右表条件，左连接会退化成内连接，右表条件要放进 `ON`。

**Step 3｜更新前先 SELECT 验证范围**

改数据前先用同样的条件查一遍，确认命中的就是要改的行，再执行 UPDATE。

```sql
-- 第一步：看影响范围与样本
SELECT id, order_no, status, created_at
FROM orders
WHERE status = 0 AND created_at < '2026-12-01 10:00:00';
-- 预期：应看到 1 行待支付订单（58.50 那条），确认无误再往下走

-- 第二步：带同样条件执行更新
UPDATE orders
SET status = 2, updated_at = NOW(3)
WHERE status = 0 AND created_at < '2026-12-01 10:00:00';
-- 预期：Query OK，影响 1 行；再 SELECT 复核该行 status 已变为 2
```

大表更新要分批，按 `id BETWEEN ? AND ?` 每批约 1000 行，批间短暂停顿；业务高峰不要做大范围更新，否则会长时间持锁并产生大量 binlog。

**Step 4｜用 SHOW PROCESSLIST 读懂当前会话**

新开一个会话执行长一点的查询，再在另一个会话看 PROCESSLIST，对照各列含义与 State。

```sql
SHOW PROCESSLIST;
-- 预期：返回多行，每行包含 Id、User、Host、db、Command、Time、State、Info 八列
```

各列读法：`Id` 是会话编号，`KILL` 加会话编号可终止；`User` 是登录账号；`Host` 是来源地址与端口；`db` 是当前库；`Command` 多为 `Query`（正在跑）或 `Sleep`（空闲挂着）；`Time` 是该状态持续秒数；`State` 是内部状态；`Info` 是正在执行的语句。State 写着 `Waiting for table metadata lock`、`Waiting for row lock` 一类字样，说明在等锁；写着 `Sending data`、`Sorting result` 说明正在跑。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `Unknown column '别名' in 'where clause'` | WHERE 里用了 SELECT 才起的别名，执行顺序上 WHERE 在前 | 把别名挪到 ORDER BY，或在 WHERE 里写原列表达式 |
| 左连接结果只剩两边都匹配的行 | `WHERE` 里写了右表非空条件，把 LEFT JOIN 退化成 INNER JOIN | 右表条件移到 `ON` 子句，再核对结果行数 |
| UPDATE 后发现改错了一批行 | 没先 SELECT 验证，条件过宽命中全表 | 立刻用备份或 binlog 回滚；以后先 SELECT 看样本与行数 |
| 一条更新卡住不动，别的会话也跟着堵 | 大范围更新持锁，或在等别人释放行锁 | `SHOW PROCESSLIST` 看 State 是否含 Waiting for lock |
| 深翻页 `OFFSET 100000` 很慢 | 先取出前 100010 行再丢掉，扫描量随页码变大 | 改成游标分页：`WHERE id < last_id ORDER BY id DESC LIMIT 20` |
| PROCESSLIST 里某会话 Time 很大、Command 是 Sleep | 事务开着没提交，或连接闲置未释放 | 看 Info 与 `information_schema.innodb_trx`，确认是否长事务 |

## 四、五个坑

1. **`SELECT *` 全列取**：多取用不上的字段会增加网络传输与缓存占用，表结构一改还容易让下游字段错位。练习时就养成写明确列名的习惯，只取当前页面真正要展示的几列。
2. **关联列类型不一致**：`orders.user_id` 是大整数，`users.id` 却是字符串，JOIN 时发生隐式类型转换，索引用不上，退化成逐行比对。建表时关联列类型、长度对齐，并用 `EXPLAIN` 确认两边都走索引。
3. **不验证就 UPDATE/DELETE**：MySQL 不会提示“你这次要改 50 万行”，条件写错就是全表改。任何写操作先跑同条件 SELECT，核对行数和样本；大表分批执行，避免一条语句长时间持锁。
4. **把批量操作当成越快越好**：一条 INSERT 塞几千行确实比循环快，但单条过大占内存、占锁，中途失败回滚代价也高。按每批几百到一千行分组插入，主键顺序递增写入，减少页分裂。
5. **只看语句不看会话状态**：查询慢就怀疑索引，却没先看它是不是在等锁。遇到卡顿先 `SHOW PROCESSLIST`，用 State 和 Time 判断是在跑还是在等；等锁的问题靠缩短事务、对齐加锁顺序解决，加索引治不好锁等待。

## 五、检查清单

```text
[ ] 能背出 SELECT 的执行顺序，并解释 WHERE 为何不能用 SELECT 别名
[ ] 能分清内连接与左连接，知道右表条件要放进 ON 才不退化
[ ] 写 UPDATE 前能先 SELECT 出样本与行数，确认范围再执行
[ ] 大表更新知道分批按 id 切，不在业务高峰做大范围改动
[ ] 能读懂 SHOW PROCESSLIST 的 Id、User、Host、db、Command、Time、State、Info
[ ] 能根据 State 字样判断会话是在跑还是在等锁
[ ] 深翻页知道用游标分页替代大 OFFSET
[ ] 有自己的练习表 shop.orders，敢反复改条件验证影响行数
```
