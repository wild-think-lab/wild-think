---
title: 第 3 章 · 增删改查：把 SQL 写对，而不是写多
module: 入门篇
summary: 理清查询执行顺序与表连接分工，更新前先验证范围，会看会话状态分辨在跑还是等锁。
minutes: 35
---

## 一、先弄懂它是什么

想象快递分拣线：先从车上卸包即 FROM，按地址分出本区包裹即 WHERE，再按线路捆成组即 GROUP BY，最后贴上面单、按发车时间排序即 SELECT、ORDER BY。SQL 写在纸上的顺序和它实际执行的顺序不是一回事，按执行顺序想问题，很多别名不能用、分页很慢的疑问自己就解开了。增删改查就是对表中的行做四种操作：SELECT 找行、INSERT 加行、UPDATE 改行、DELETE 删行。这一章重点是把查询条件写准、把改动范围先框住，避免一条语句误伤全表。索引优化是让同一条 SQL 跑得更快的手段，在索引章节展开。

### 查询执行顺序

数据库解析语句的先后是 FROM/JOIN → WHERE → GROUP BY → HAVING → SELECT → ORDER BY → LIMIT。写在纸上 SELECT 在最前，执行时它在 WHERE 之后，这决定了 WHERE 里用不上 SELECT 刚起的别名，而 ORDER BY 在其后可以用别名。按执行顺序理解，别名报错与分页慢的问题都能对上号。

### WHERE 筛行与 JOIN 分工

WHERE 是分组、取列之前先筛行的条件子句。JOIN 把两张表按关联列拼成一张宽结果，分内连接与左连接。内连接只保留两边都匹配上的行；左连接以左表为准，右表匹配不到的列补 NULL。关联条件写在 ON 里，筛主表的条件写在 WHERE 里；右表条件若放进 WHERE，左连接会退化成内连接。

### 更新前先框定范围

MySQL 不会提示这次要改多少行，条件写错就是全表改。任何写操作先跑同条件 SELECT，核对行数和样本，再执行 UPDATE 或 DELETE。大表更新要分批按 id 切，每批约一千行，批间短暂停顿；业务高峰不要做大范围更新，否则长时间持锁并产生大量 binlog。

### 行锁与会话状态

InnoDB 改动一行时锁住该行，别的会话改同一行就得排队。PROCESSLIST 是当前实例上正在跑或挂着的会话列表，能看到谁在干什么；State 是会话当前所处的内部状态，等锁、排序、发送数据都会写成不同字样。State 写 Waiting for lock 一类字样说明在等锁，写 Sending data、Sorting result 说明正在跑。

### 分页与批量操作

游标分页用 WHERE id 小于上一页最后 id 翻页，避免深翻页扫大量行。批量操作是一条语句处理多行，行数过大会长时间持锁、占 binlog。批量插入一条语句塞几千行比循环单行插快得多，但单条太大反而占锁占内存，需要分批。

### 内连接与左连接的退化边界

左连接后又在 WHERE 里写右表非空条件，匹配不到的左表行会被 WHERE 筛掉，左连接退化成内连接。要保留左表全部行，右表条件必须放进 ON。判断 JOIN 是否退化，看结果行数是否只剩两边都匹配的行。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 执行顺序 | FROM/JOIN→WHERE→GROUP BY→HAVING→SELECT→ORDER BY→LIMIT |
| WHERE | 取列分组前先筛行，用不上 SELECT 别名 |
| JOIN | 按关联列拼宽结果，分内连接与左连接 |
| 内连接 | 只保留两边都匹配的行 |
| 左连接 | 以左表为准，右表匹配不到补 NULL |
| 游标分页 | 用 id 条件翻页，避免深翻页扫大量行 |
| 批量操作 | 一条处理多行，过大会长时间持锁 |
| 行锁 | 改一行锁住该行，他会话排队 |
| PROCESSLIST | 当前正在跑或挂着的会话列表 |
| State | 会话内部状态，区分在跑还是等锁 |

合格 SQL 写法与把 SQL 写多的差别在执行顺序、连接分工、写前验证、会话判读、分页方式：

- 合格：条件精准写明确列名，关联列类型对齐，写操作先 SELECT 验证范围，大表分批，卡顿先看 PROCESSLIST State，深翻页用游标。
- 不合格：SELECT 取全列，关联列类型不一致隐式转换，不验证就 UPDATE，批量一条塞太大，慢了只怀疑索引不看锁等待。

**底线：按执行顺序理解语句，WHERE 在前不能用 SELECT 别名；JOIN 条件写 ON，右表条件别放进 WHERE；写操作先 SELECT 框范围；大表分批避开高峰；用 State 分辨在跑还是等锁；深翻页用游标分页替代大 OFFSET。**

## 二、动手：在订单表上跑通查询、更新与会话查看

1. 准备订单与用户数据：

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

2. 按执行顺序写查询，分清 WHERE 与 JOIN：

```sql
SELECT o.id, o.order_no, u.name, o.amount
FROM orders o
JOIN users u ON u.id = o.user_id
WHERE o.status = 1
ORDER BY o.created_at DESC
LIMIT 20;
-- 预期：只返回 status=1 的订单，应看到 1 行（199.00 那条）
```

3. 更新前先 SELECT 验证范围：

```sql
SELECT id, order_no, status, created_at
FROM orders
WHERE status = 0 AND created_at < '2026-12-01 10:00:00';
-- 预期：看到 1 行待支付订单（58.50 那条），确认无误再往下走

UPDATE orders
SET status = 2, updated_at = NOW(3)
WHERE status = 0 AND created_at < '2026-12-01 10:00:00';
-- 预期：Query OK，影响 1 行；再 SELECT 复核该行 status 已变为 2
```

4. 用 SHOW PROCESSLIST 读懂会话：

```sql
SHOW PROCESSLIST;
-- 预期：返回多行，含 Id、User、Host、db、Command、Time、State、Info 八列
```

5. 各列读法对照：

```text
Id 会话编号，KILL 加编号可终止；Command 多为 Query 或 Sleep
State 写 Waiting for lock 说明等锁，写 Sending data、Sorting result 说明在跑
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| where 子句报未知列别名 | WHERE 用了 SELECT 才起的别名，WHERE 在前 | 别名挪到 ORDER BY，WHERE 写原列表达式 |
| 左连接结果只剩两边匹配的行 | WHERE 写右表非空条件，LEFT JOIN 退化成 INNER | 右表条件移到 ON，核对结果行数 |
| UPDATE 后改错一批行 | 没先 SELECT 验证，条件过宽命中全表 | 用备份或 binlog 回滚；以后先 SELECT 看样本行数 |
| 更新卡住别的会话跟着堵 | 大范围更新持锁，或等别人放行锁 | PROCESSLIST 看 State 是否含 Waiting for lock |
| 深翻页 OFFSET 很大很慢 | 先取前 N 行再丢掉，扫描量随页码变大 | 改游标分页：WHERE id 小于 last_id 排序取限 |
| 会话 Time 很大 Command 是 Sleep | 事务开着没提交，或连接闲置 | 看 Info 与 innodb_trx，确认是否长事务 |
| JOIN 慢走不到索引 | 关联列类型不一致触发隐式转换 | EXPLAIN 看两边是否走索引，对齐列类型长度 |

## 四、五个坑

1. **SELECT 全列取**
   现象：多取用不上的字段，网络传输与缓存占用增加。
   原因：写习惯用星号，表结构一改下游字段容易错位。
   怎么避免：写明确列名，只取当前页面要展示的几列。

2. **关联列类型不一致**
   现象：JOIN 时索引用不上，退化成逐行比对。
   原因：关联列一个大整数一个字符串，发生隐式类型转换。
   怎么避免：建表时关联列类型长度对齐，EXPLAIN 确认两边走索引。

3. **不验证就 UPDATE 或 DELETE**
   现象：条件写错导致全表被改。
   原因：MySQL 不提示改动行数，写前没框范围。
   怎么避免：写操作先跑同条件 SELECT 核对行数样本，大表分批执行。

4. **把批量操作当成越快越好**
   现象：单条过大占内存占锁，中途失败回滚代价高。
   原因：一条 INSERT 塞几千行，未分批。
   怎么避免：每批几百到一千行分组插入，主键顺序递增写入。

5. **只看语句不看会话状态**
   现象：查询慢就怀疑索引，实际在等锁。
   原因：没先看 State 与 Time，误判成执行慢。
   怎么避免：卡顿先 SHOW PROCESSLIST，等锁靠缩短事务、对齐加锁顺序解决。

## 五、检查清单

```
[ ] 能背出 SELECT 执行顺序，解释 WHERE 为何不能用 SELECT 别名
[ ] 能分清内连接与左连接，知道右表条件放进 ON 才不退化
[ ] 写 UPDATE 前能先 SELECT 出样本与行数，确认范围再执行
[ ] 大表更新知道分批按 id 切，不在业务高峰做大范围改动
[ ] 能读懂 PROCESSLIST 的 Id、User、Host、db、Command、Time、State、Info
[ ] 能根据 State 字样判断会话在跑还是在等锁
[ ] 深翻页知道用游标分页替代大 OFFSET
[ ] 写查询养成列明确列名的习惯，不用星号取全列
[ ] 关联列类型长度对齐，用 EXPLAIN 确认 JOIN 走索引
[ ] 有练习表 shop.orders，敢反复改条件验证影响行数
```
