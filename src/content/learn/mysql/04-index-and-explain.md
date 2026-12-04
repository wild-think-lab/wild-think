---
title: 第 4 章 · 索引与 EXPLAIN：为什么这条 SQL 慢
module: 入门篇
summary: 讲清索引加速原理与失效写法，读懂执行计划的访问类型、扫描行数，走完慢查询到加索引的流程。
minutes: 40
---

## 一、先弄懂它是什么

想象图书馆找书：没有索引就是从第一排书架走到最后一排，一本本翻书名；有索引就是先查卡片柜，按分类号定位到某一排某一格，几步就到。数据库的索引就是这套卡片柜，用一棵 B+ 树把有序的键值和位置串起来，查找时顺着树层往下走，而不是全表翻一遍。索引是为加速查找而维护的有序数据结构，代价是占空间、写入时要同步维护；EXPLAIN 是数据库给这条查询打的一份执行计划，告诉你它打算怎么找行。它不保证 SQL 写得符合业务，索引也救不了条件本身写错的查询。本章讲索引原理、失效写法与执行计划读法；慢日志开关与聚合在慢查询章节。

### B+ 树索引与回表

B+ 树是索引的底层结构，键值有序排在树节点上，3–4 层就能定位到目标行。全表扫描是没有可用索引，从第一行扫到最后一行，数据量越大越慢。回表指先在二级索引找到主键值，再拿主键去聚簇索引读整行；覆盖索引省去这一步。

### 执行计划与 type 访问类型

执行计划是优化器估算出的访问路径，用 EXPLAIN 输出，type、rows、key 都在里面。type 从好到坏大致 const、eq_ref、ref、range、index、ALL。const 是主键或唯一索引等值命中，最多一行；ref 是普通索引等值匹配；range 是索引上的范围扫描；index 是扫整棵索引树；ALL 是全表扫描，必须处理。

### rows、filtered 与索引选择

rows 是优化器预估要扫描的行数，越大越接近全表扫。filtered 是预估扫描后被条件过滤掉的比例，rows × filtered/100 是最终行数。rows 预估很大而实际只要几行，说明索引没起作用；filtered 很低表示扫出来的行大部分被条件丢掉。优化器没选对索引或统计信息过期时，对比 key 与 possible_keys，必要时 ANALYZE TABLE 更新统计。

### 最左前缀原则

联合索引按列顺序生效，从第一列开始连续用得上才走索引。联合索引 (a,b,c) 能服务 a=、a= AND b=、a= AND b= AND c=；跳过 a 直接用 b 或 c 不行；a 上出现范围条件后，b、c 不再被连续使用。建索引前先列出真实高频查询的条件列顺序，按最左前缀排。

### 覆盖索引与索引失效

覆盖索引是查询需要的列都在索引里，不用再回表读主键行。索引失效是写法让优化器放弃索引，退化成全表扫描。常见失效写法：列上套函数或计算、左侧通配、关联列类型不一致触发隐式转换。条件要写成对裸列的比较，把换算放到另一侧常量上。

### 索引的写入代价

每个索引在 INSERT、UPDATE 时都要同步维护，索引过多会拖慢写入、占空间，还可能让优化器选错。先看 EXPLAIN 是不是真的全表扫描，再决定建索引，而不是慢就堆索引。定期复盘每张表的索引：长期没人用的删掉，重复的合并成联合索引。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| B+ 树 | 索引底层结构，有序键值，3–4 层定位目标行 |
| 全表扫描 | 无可用索引，从第一行扫到最后一行 |
| 执行计划 | 优化器估算的访问路径，EXPLAIN 输出 |
| type | 访问类型，const 到 ALL 由好到坏 |
| rows | 预估扫描行数，越大越接近全表扫 |
| filtered | 扫描后被条件过滤的比例 |
| 最左前缀 | 联合索引从第一列连续生效 |
| 覆盖索引 | 查询列都在索引里，免回表 |
| 索引失效 | 写法让优化器放弃索引退化成全表扫 |
| 回表 | 二级索引找到主键再去聚簇索引读整行 |

合格索引设计与慢就堆索引的差别在原理理解、计划读法、前缀匹配、失效识别、写入代价：

- 合格：用 B+ 树理解找行成本，EXPLAIN 看 type/rows/filtered，联合索引按最左前缀排，避开函数通配类型转换失效，定期复盘无用索引。
- 不合格：把索引当万能药，列套函数或计算，类型隐式转换打断索引，违反最左前缀还指望联合索引，只加索引不看写入代价。

**底线：索引减少找行成本，救不了条件写错或返回量本来就大；type 从 const 到 ALL 逐级判断；rows 大 filtered 低说明索引没起作用；联合索引按最左前缀连续生效，范围列之后不再连续；失效写法改裸列比较与类型对齐；索引有写入与空间代价，定期复盘删除无用重复索引。**

## 二、动手：造数据、读执行计划、走完慢查询到加索引

1. 准备带索引的订单表并造测试数据：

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

2. 用 EXPLAIN 读 type、rows、filtered：

```sql
EXPLAIN SELECT id, amount FROM orders WHERE user_id = 1001 AND status = 1\G
-- 预期：type 至少 ref，key 为 idx_user_status，rows 很小，filtered 接近 100

EXPLAIN SELECT * FROM orders WHERE order_no LIKE '%004%'\G
-- 预期：type 为 ALL，key 为 NULL，rows 接近全表，左侧通配让索引失效
```

3. 验证最左前缀原则：

```sql
ALTER TABLE orders ADD KEY idx_u_s_c (user_id, status, created_at);

EXPLAIN SELECT * FROM orders WHERE user_id = 1001\G
-- 预期：用到第一列 user_id

EXPLAIN SELECT * FROM orders WHERE user_id = 1001 AND status = 1\G
-- 预期：用到前两列 user_id、status

EXPLAIN SELECT * FROM orders WHERE status = 1\G
-- 预期：用不上 idx_u_s_c，跳过了最左列 user_id

EXPLAIN SELECT * FROM orders WHERE user_id = 1001 AND created_at > '2026-12-01'\G
-- 预期：只用到 user_id，范围条件之后的列不再连续生效
```

4. 从慢 SQL 到加索引对比：

```sql
-- 拿到慢查询模板后，回到 EXPLAIN 看 type 与 rows
EXPLAIN SELECT id, amount FROM orders WHERE user_id = 1001 AND status = 1\G
-- 预期：ALL 就给条件列建索引；Using filesort 让排序列对齐索引顺序
```

加完索引再跑一次 EXPLAIN，对比 rows 是否下降、type 是否从 ALL 升到 range 或 ref，最后观察插入更新是否被索引拖慢。慢日志开关与聚合流程见慢查询章节。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| EXPLAIN 的 type 是 ALL | 条件列没索引，或写法让索引失效 | 看 key 是否 NULL，核对条件是否包函数、左侧通配、类型不匹配 |
| rows 几十万而实际只要几行 | 优化器没选对索引，或统计信息过期 | 对比 key 与 possible_keys，必要时 ANALYZE TABLE |
| 联合索引只用上第一列 | 中间列是范围条件，或跳过最左列 | 对照最左前缀规则，检查 WHERE 列顺序与范围写法 |
| 列名 LIKE 百分号开头走全表 | 左侧通配无法定位索引起点 | 改成前缀匹配，或按需用全文索引 |
| 列被函数包裹索引失效 | 列上套函数或计算，索引原始值用不上 | 改成裸列比较，换算放到另一侧常量 |
| 关联列查询类型不一致 | 字符串列拿数字匹配触发隐式转换 | 建表对齐关联列类型，查询参数类型与列一致 |
| 加索引后写入明显变慢 | 索引过多同步维护成本高 | 复盘长期无用索引，重复项合并成联合索引 |

## 四、五个坑

1. **把索引当万能药**
   现象：条件写错或返回量本来就大，加索引也快不起来。
   原因：索引只减少找行成本，不改变结果集大小。
   怎么避免：先看 EXPLAIN 是否真全表扫描，再决定建索引，慢就堆索引。

2. **列上套函数或做计算**
   现象：索引里存的原始值用不上，优化器只能逐行算。
   原因：WHERE 对列包函数或运算，如 DATE(created_at)、id 加 1。
   怎么避免：条件写成对裸列的比较，换算放到另一侧常量上。

3. **类型隐式转换打断索引**
   现象：字符串列拿数字匹配，索引失效逐行转换。
   原因：查询参数类型与列不一致。
   怎么避免：建表关联列类型对齐，查询参数类型与列一致。

4. **违反最左前缀还指望联合索引**
   现象：建了 (a,b,c) 只按 b 查，或 a 是范围后又想用 c，只走第一列甚至全表扫。
   原因：索引列顺序与查询条件顺序不匹配。
   怎么避免：建索引前列出高频查询条件列顺序，按最左前缀排。

5. **只加索引不看写入代价**
   现象：插入更新被拖慢，空间占用大，优化器选错索引。
   原因：每个索引写入都要同步维护，未复盘清理。
   怎么避免：定期复盘，长期没人用的删掉，重复的合并成联合索引。

## 五、检查清单

```
[ ] 能说清 B+ 树为何比全表扫快，以及索引占空间、拖写入的代价
[ ] 读 EXPLAIN 能说出 const、ref、range、index、ALL 的好坏顺序
[ ] 会看 rows 与 filtered，判断预估扫描量是否合理
[ ] 能写出最左前缀规则，判断 (a,b,c) 各条查询用得上哪几列
[ ] 能列出至少三种让索引失效的写法并改成可用索引形式
[ ] 知道慢 SQL 定位与慢日志开关在慢查询章节，本章聚焦 EXPLAIN 读法
[ ] 加索引后会再跑 EXPLAIN 对比 rows 与 type，并观察写入是否变慢
[ ] 理解回表与覆盖索引的区别，能判断查询是否需要额外回表
[ ] 知道统计信息过期会让优化器选错索引，必要时 ANALYZE TABLE
[ ] 有练习表，敢反复加索引、删索引对照计划变化
```
