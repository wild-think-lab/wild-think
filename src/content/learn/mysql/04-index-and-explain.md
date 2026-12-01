---
title: 第 4 章 · 索引与 EXPLAIN：为什么这条 SQL 慢
module: 入门篇
summary: 讲清索引加速原理与失效写法，读懂执行计划的访问类型、扫描行数，走完慢查询到加索引的流程。
minutes: 40
---

## 一、先弄懂它是什么

想象图书馆找书：没有索引就是从第一排书架走到最后一排，一本本翻书名；有索引就是先查卡片柜，按分类号定位到某一排某一格，几步就到。数据库的索引就是这套卡片柜——用一棵 B+ 树把有序的键值和位置串起来，查找时顺着树层往下走，而不是全表翻一遍。

一句话定义：索引是为加速查找而维护的有序数据结构，代价是占空间、写入时要同步维护；EXPLAIN 是数据库给这条查询打的一份执行计划，告诉你它打算怎么找行。它不保证 SQL 写得符合业务，索引也救不了条件本身写错的查询。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| B+ 树 | 索引的底层结构，键值有序排在树节点上，3–4 层就能定位到目标行 |
| 全表扫描 | 没有可用索引，从第一行扫到最后一行，数据量越大越慢 |
| 执行计划 | 优化器估算出的访问路径，用 EXPLAIN 输出，type/rows/key 都在里面 |
| type | 访问类型，从好到坏大致 const、eq_ref、ref、range、index、ALL |
| rows | 优化器预估要扫描的行数，越大越接近全表扫 |
| filtered | 预估扫描后被条件过滤掉的比例（百分比），rows × filtered/100 是最终行数 |
| 最左前缀 | 联合索引按列顺序生效，从第一列开始连续用得上才走索引 |
| 覆盖索引 | 查询需要的列都在索引里，不用再回表读主键行 |
| 索引失效 | 写法让优化器放弃索引，退化成全表扫描 |
| 慢查询日志 | 把执行时间超过阈值的 SQL 记下来，用来定位真实慢语句 |

正文再补一句：**回表**指先在二级索引找到主键值，再拿主键去聚簇索引读整行；覆盖索引省去这一步。

## 二、动手：造数据、读执行计划、走完慢查询到加索引

**Step 1｜准备一张带索引的订单表并造测试数据**

沿用上一章的 `shop` 库，确认联合索引存在，后面的 EXPLAIN 都在这套数据上对照。

```sql
USE shop;
CREATE TABLE IF NOT EXISTS orders (
  id         BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  order_no   CHAR(20)        NOT NULL,
  user_id    BIGINT UNSIGNED NOT NULL,
  status     TINYINT         NOT NULL DEFAULT 0,
  amount     DECIMAL(12,2)  NOT NULL,
  created_at DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uk_order_no (order_no),
  KEY idx_user_status (user_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO orders (order_no, user_id, status, amount)
VALUES ('NO20261201004', 1001, 1, 120.00),
       ('NO20261201005', 1002, 0, 66.00);
-- 预期：插入成功，SELECT COUNT(*) 至少 2 行
```

练习数据量小，rows 估值不准属正常；重点看 type 和 key 的走向，而不是纠结具体行数。

**Step 2｜用 EXPLAIN 读 type、rows、filtered**

先跑一条能走索引的等值查询，再跑一条无索引条件的查询，对比两行计划的差别。

```sql
EXPLAIN SELECT id, amount FROM orders WHERE user_id = 1001 AND status = 1\G
-- 预期：type 至少为 ref，key 为 idx_user_status，rows 很小，filtered 接近 100

EXPLAIN SELECT * FROM orders WHERE order_no LIKE '%004%'\G
-- 预期：type 为 ALL，key 为 NULL，rows 接近全表行数，左侧通配让索引失效
```

type 从好到坏：`const` 是主键或唯一索引等值命中，最多一行；`ref` 是普通索引等值匹配；`range` 是索引上的范围扫描（`>`、`<`、`BETWEEN`）；`index` 是扫整棵索引树；`ALL` 是全表扫描，必须处理。`rows` 预估很大而实际只要几行，说明索引没起作用；`filtered` 很低表示扫出来的行大部分被条件丢掉。

**Step 3｜验证最左前缀原则**

在联合索引 `(user_id, status, created_at)` 上分别跑不同条件，看哪些能用、用到哪一列。

```sql
ALTER TABLE orders ADD KEY idx_u_s_c (user_id, status, created_at);

EXPLAIN SELECT * FROM orders WHERE user_id = 1001\G
-- 预期：用到第一列 user_id

EXPLAIN SELECT * FROM orders WHERE user_id = 1001 AND status = 1\G
-- 预期：用到前两列 user_id、status

EXPLAIN SELECT * FROM orders WHERE status = 1\G
-- 预期：用不上 idx_u_s_c，因为跳过了最左列 user_id

EXPLAIN SELECT * FROM orders WHERE user_id = 1001 AND created_at > '2026-12-01'\G
-- 预期：只用到 user_id；范围条件之后的列不再连续生效
```

规律：联合索引 `(a,b,c)` 能服务 `a=`、`a= AND b=`、`a= AND b= AND c=`；跳过 `a` 直接用 `b` 或 `c` 不行；`a` 上出现范围条件后，`b`、`c` 不再被连续使用。

**Step 4｜开慢查询日志，定位慢 SQL 再加索引对比**

先打开慢日志并把阈值设成 1 秒，跑一条故意慢的查询，用 `mysqldumpslow` 汇总，再按计划加索引。

```sql
SET GLOBAL slow_query_log = ON;
SET GLOBAL long_query_time = 1;
-- 预期：两条变量设置成功，SHOW VARIABLES LIKE 'slow_query%' 显示 ON
```

```bash
# 按总耗时排出最慢的前 10 条语句
mysqldumpslow -s t -t 10 /var/log/mysql/slow.log
# 预期：输出按聚合后的耗时排序，能看到那条全表扫描的 SQL 模板
```

拿到具体 SQL 后回到 Step 2 用 EXPLAIN 看 type 和 rows：`ALL` 就给条件列建索引；`Using filesort` 就让排序列对齐索引顺序；rows 巨大就检查条件列与索引顺序。加完索引再跑一次 EXPLAIN，对比 rows 是否下降、type 是否从 `ALL` 升到 `range` 或 `ref`，最后观察插入更新是否被索引拖慢。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| EXPLAIN 的 type 是 `ALL` | 条件列没索引，或写法让索引失效 | 看 key 是否为 NULL，再核对条件是否包函数、左侧通配、类型不匹配 |
| `rows` 几十万而实际只要几行 | 优化器没选对索引，或统计信息过期 | 对比 key 与 possible_keys，必要时 `ANALYZE TABLE orders;` |
| 联合索引只用上第一列 | 中间列是范围条件，或跳过了最左列 | 对照最左前缀规则，检查 WHERE 列顺序与范围写法 |
| `WHERE name LIKE '%张%'` 走全表 | 左侧通配无法定位索引起点 | 改成 `LIKE '张%'`，或按需用全文索引 |
| `WHERE DATE(created_at) = '2026-12-01'` 索引失效 | 列被函数包裹，优化器不能用索引值 | 改成 `created_at >= '2026-12-01' AND created_at < '2026-12-02'` |
| 慢日志里看不到明明很慢的 SQL | 阈值设得过高，或慢日志没打开 | `SHOW VARIABLES LIKE 'long_query_time';` 与 `slow_query_log` 核对 |

## 四、五个坑

1. **把索引当万能药**：一条查询条件本身写错、返回的数据量本来就大，加索引也快不起来；索引只减少找行的成本。先看 EXPLAIN 是不是真的全表扫描，再决定建索引，而不是慢就堆索引。
2. **列上套函数或做计算**：`WHERE DATE(created_at) = ...`、`WHERE id + 1 = 100` 让索引里存的原始值用不上，优化器只能逐行算。条件要写成对裸列的比较，把换算放到另一侧常量上。
3. **类型隐式转换打断索引**：字符串列拿数字去匹配（`WHERE phone = 13800000000`），数据库对每一行做转换，索引失效。建表时关联列类型对齐，查询参数类型与列一致。
4. **违反最左前缀还指望联合索引**：建了 `(a,b,c)` 却只按 `b` 查，或者 `a` 是范围条件后又想用上 `c`，结果只走了第一列甚至全表扫。建索引前先列出真实高频查询的条件列顺序，按最左前缀排。
5. **只加索引不看写入代价**：每个索引在 INSERT、UPDATE 时都要同步维护，索引过多会拖慢写入、占空间，还可能让优化器选错。定期复盘每张表的索引：长期没人用的删掉，重复的合并成联合索引。

## 五、检查清单

```text
[ ] 能说清 B+ 树为何比全表扫快，以及索引占空间、拖写入的代价
[ ] 读 EXPLAIN 能说出 const、ref、range、index、ALL 的好坏顺序
[ ] 会看 rows 与 filtered，能判断预估扫描量是否合理
[ ] 能写出最左前缀规则，判断 (a,b,c) 各条查询用得上哪几列
[ ] 能列出至少三种让索引失效的写法并改成可用索引的形式
[ ] 知道打开 slow_query_log、设置 long_query_time，并用 mysqldumpslow 找慢 SQL
[ ] 加索引后会再跑 EXPLAIN 对比 rows 与 type，并观察写入是否变慢
[ ] 有自己的练习表，敢反复加索引、删索引对照计划变化
```
