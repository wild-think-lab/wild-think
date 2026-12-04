---
title: 第 2 章 · 库表设计与数据类型：一开始就别挖坑
module: 入门篇
summary: 讲清长度、金额、时间、主键、索引五类选择，并对比 InnoDB 与 MyISAM 的差别。
minutes: 35
---

## 一、先弄懂它是什么

想象盖仓库货架：先定好每层放什么规格的箱子、每箱装多少件，再往上摆货。表结构就是这套货架规格，一旦堆满货，再改层板宽度就等于把货全卸下来重摆。所以第一版把类型选对，比后来返工加索引、迁数据省事得多。建表是在用数据类型约束每个字段能存什么、占多大空间、能不能比较和索引；存储引擎决定这张表怎么落盘、支不支持事务和外键。本章讲类型选择与约束设计；增删改查语法在 CRUD 章节，索引原理在索引章节。

### 表、字段与数据类型

表是一类数据的集合，字段是表里每一列的名字与类型。数据类型是列允许存的种类，如整数、小数、字符串、日期。类型选对约束了取值范围、存储空间与可比较性；类型选错，后期改列要迁移数据并重建索引。

### 长度与字符串类型选择

VARCHAR 是变长存储，长度上限虽不直接占满空间，但会拉长联合索引长度、影响排序与临时表容量。手机号、编码这类定长用 CHAR，短名称给 50，长备注给 200，超长文本另用 TEXT。不要一律用 VARCHAR(255) 兜底，长度按实际给。

### 金额类型：DECIMAL 与浮点边界

DECIMAL 是定点小数，金额专用；FLOAT/DOUBLE 是浮点，会有精度误差。浮点存 0.1 实际是一个近似二进制小数，累加后出现几分钱偏差；对账系统里这种错误不会立刻报错，而是月结时才对不上账。余额、价格一律用 DECIMAL，精度和小数位在建表时定死。

### 时间类型与主键选择

时间列用 DATETIME(3) 保留毫秒，需要跨时区存储再评估 TIMESTAMP；用 VARCHAR 存日期做比较是按字典序排，顺序会乱，也无法走时间范围索引。主键是唯一标识一行的列，不能为空、不能重复，默认带索引。主键用 BIGINT UNSIGNED AUTO_INCREMENT，对外展示单独给业务单号列并加唯一索引；UUID 随机写入会让 B+ 树频繁分裂。

### 存储引擎：InnoDB 与 MyISAM

存储引擎是表在底层怎么存数据、用什么方式加锁，MySQL 最常见 InnoDB。InnoDB 支持事务、行锁、外键，断电后靠 redo log 恢复数据，是默认引擎。MyISAM 是老引擎，只支持表锁、不支持事务与外键，现在新表基本不用。事务是一组操作要么全成要么全回滚；行锁只锁改动那一行，表锁锁住整张表；外键由引擎强制引用完整；崩溃恢复靠日志把未落盘提交补回来。

### 字符集、排序规则与约束

字符集是字符存成字节的编码规则，练习统一用 utf8mb4。排序规则是同一字符集下字符串比较、排序的规则，如是否区分大小写；COLLATE 跟着字符集走，utf8mb4_0900_ai_ci 里 ci 表示比较时不区分大小写。外键是两张表之间引用完整性的约束，子表不能引用不存在的主表行。约束还包括非空、唯一、默认值与检查，在建表时把业务规则落到列上。

### 索引设计的基本边界

每个索引在写入时都要同步维护，索引太多会拖慢插入更新，还让优化器选错索引。先让高频查询能说出自己服务哪条 SQL，再按最左前缀建；一张表索引超过五个就要回头审视哪些可以合并或删除。联合索引只用上第一列，多与最左前缀不匹配有关。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 表 / 字段 | 表是一类数据集合，字段是列名与类型 |
| 数据类型 | 列允许存的种类，整数小数字符串日期 |
| 主键 | 唯一标识一行，非空不重复，默认带索引 |
| 存储引擎 | 表底层存数据与加锁方式 |
| InnoDB | 支持事务行锁外键，靠 redo log 恢复 |
| MyISAM | 老引擎，只支持表锁，不支持事务外键 |
| 字符集 | 字符存成字节的编码规则 |
| 排序规则 | 同字符集下比较排序规则，如区分大小写 |
| 外键 | 表间引用完整性约束 |
| DECIMAL | 定点小数，金额专用 |

合格表设计与一开始挖坑的差别在类型取舍、金额时间、主键引擎、字符集、索引边界：

- 合格：长度按实际给，金额用 DECIMAL，时间用 DATETIME，主键自增大整数，引擎 InnoDB，字符集 utf8mb4，索引服务明确查询。
- 不合格：VARCHAR 全写 255，金额用浮点，时间存字符串，主键用业务字段，索引乱加，老表沿用 MyISAM。

**底线：类型按取值范围与空间选；金额用 DECIMAL 不用浮点；时间用日期类型不用字符串；主键自增大整数、业务单号单独成列；新表用 InnoDB；字符集 utf8mb4；索引服务明确高频查询，别堆数量。**

## 二、动手：建一张规范的订单表，再踩一次金额误差

1. 查看默认引擎与字符集：

```sql
SELECT @@default_storage_engine, @@character_set_server, @@collation_server;
-- 预期：引擎为 InnoDB，字符集为 utf8mb4，排序规则为对应 utf8mb4 规则
```

2. 建一张类型选对的 orders 表：

```sql
CREATE DATABASE IF NOT EXISTS shop DEFAULT CHARACTER SET utf8mb4;
USE shop;
CREATE TABLE orders (
  id         BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  order_no   CHAR(20)        NOT NULL,
  user_id    BIGINT UNSIGNED NOT NULL,
  amount     DECIMAL(12,2)  NOT NULL,
  status     TINYINT         NOT NULL DEFAULT 0,
  remark     VARCHAR(200)    NOT NULL DEFAULT '',
  created_at DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uk_order_no (order_no),
  KEY idx_user_created (user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO orders (order_no, user_id, amount, status)
VALUES ('NO20261201001', 1001, 99.00, 0);
-- 预期：插入成功，SELECT 看到 1 行，amount 为 99.00
```

3. 看清 InnoDB 与 MyISAM 差别：

```sql
SHOW TABLE STATUS LIKE 'orders'\G
-- 预期：Engine 列为 InnoDB；若为 MyISAM，确认是否真的需要事务
```

| 能力 | InnoDB | MyISAM |
| --- | --- | --- |
| 事务提交与回滚 | 支持 | 不支持 |
| 加锁粒度 | 行锁为主，配合间隙锁 | 表锁 |
| 外键约束 | 支持 | 不支持 |
| 崩溃后恢复 | redo log 加 undo log 可恢复 | 只能靠备份，损坏风险高 |

4. 故意用 FLOAT 存金额复现误差：

```sql
CREATE TABLE money_float (v FLOAT);
INSERT INTO money_float VALUES (0.1), (0.2);
SELECT SUM(v) FROM money_float;
-- 预期：求和约为 0.30000001，不是精确 0.3
DROP TABLE money_float;
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 金额求和对账差几分钱 | 金额列用了 FLOAT 或 DOUBLE | SHOW CREATE TABLE 看 amount 类型，改 DECIMAL(12,2) |
| 存 emoji 或生僻中文报错变问号 | 字符集是老 utf8 即 utf8mb3 | 查 character_set 变量，库表统一改 utf8mb4 |
| 日期无法比较不能按时间排序 | 时间存成了 VARCHAR | 看列类型，改 DATETIME 或 TIMESTAMP 再迁数据 |
| 联合索引只用上第一列 | 最左前缀不匹配 | EXPLAIN 看 key 与 key_len，核对 WHERE 列顺序 |
| 两张表更新互相卡住很久 | 表是 MyISAM 只支持表锁 | SHOW TABLE STATUS 看 Engine，业务表评估迁 InnoDB |
| 字符串比较大小写分不开 | 排序规则用了 ai_ci 不区分大小写 | 看 Collation，需区分时选 as_cs 类规则 |
| 业务单号重复报错 | 单号列未加唯一约束 | 核对唯一索引是否建在 order_no 上 |

## 四、五个坑

1. **VARCHAR 用 255 万金油**
   现象：长度上限拉长联合索引，影响排序与临时表容量。
   原因：觉得字符串都写 255 最省事，未按实际给长度。
   怎么避免：定长用 CHAR，短名称给 50，长备注给 200，超长用 TEXT。

2. **金额用 FLOAT/DOUBLE**
   现象：累加后几分钱偏差，月结才对不上账。
   原因：浮点存近似二进制小数，不适合金额。
   怎么避免：余额价格一律用 DECIMAL，精度小数位建表定死。

3. **时间用字符串存**
   现象：按字典序排日期顺序乱，走不了时间范围索引。
   原因：VARCHAR 存日期，比较不是时间先后。
   怎么避免：时间列用 DATETIME(3)，已有字符串先解析成日期再迁移。

4. **主键用业务字段**
   现象：业务规则一变就要改主键，号码泄露暴露内部序号。
   原因：拿订单号、身份证、手机号当主键；UUID 随机写入加重分裂。
   怎么避免：主键用自增大整数，业务单号单独成列加唯一索引。

5. **索引乱加**
   现象：索引太多拖慢写入，优化器选错索引。
   原因：以为索引越多查询越快，未按高频查询建索引。
   怎么避免：每个索引说清服务哪条 SQL，按最左前缀建，超五个回头合并删除。

## 五、检查清单

```
[ ] 建表时能说出每个字段类型与理由，金额用 DECIMAL、时间用 DATETIME
[ ] 知道 InnoDB 支持事务行锁外键和崩溃恢复，MyISAM 只支持表锁
[ ] 能分清字符集与排序规则，新库统一 utf8mb4 并核对 COLLATE
[ ] 主键用自增大整数，业务单号单独成列加唯一索引
[ ] 能用 SHOW CREATE TABLE 核对表的引擎、字符集与索引
[ ] 能复现 FLOAT 存 0.1 加 0.2 的误差，说清金额不能用浮点
[ ] 给表设计索引时，能说出每个索引服务哪条查询
[ ] 知道定长编码用 CHAR、变长备注用 VARCHAR、超长文本用 TEXT
[ ] 理解外键与非空唯一默认值约束把业务规则落到列上
[ ] 有练习库 shop，敢删表重建反复改类型
```
