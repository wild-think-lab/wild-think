---
title: 第 2 章 · 库表设计与数据类型：一开始就别挖坑
module: 入门篇
summary: 讲清长度、金额、时间、主键、索引五类选择，并对比 InnoDB 与 MyISAM 的差别。
minutes: 35
---

## 一、先弄懂它是什么

想象盖仓库货架：先定好每层放什么规格的箱子、每箱装多少件，再往上摆货。表结构就是这套货架规格——一旦堆满货，再改层板宽度就等于把货全卸下来重摆。所以第一版把类型选对，比后来返工加索引、迁数据省事得多。

一句话定义：建表是在用数据类型约束每个字段能存什么、占多大空间、能不能比较和索引；存储引擎决定这张表怎么落盘、支不支持事务和外键。它不负责把业务字段想全，字段缺漏要靠需求梳理补齐。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 表 / 字段 | 表是一类数据的集合，字段是表里每一列的名字与类型 |
| 数据类型 | 列允许存的种类，如整数、小数、字符串、日期 |
| 主键 | 唯一标识一行的列，不能为空、不能重复，默认带索引 |
| 存储引擎 | 表在底层怎么存数据、用什么方式加锁，MySQL 最常见 InnoDB |
| InnoDB | 支持事务、行锁、外键，断电后靠 redo log 恢复数据的默认引擎 |
| MyISAM | 老引擎，只支持表锁、不支持事务与外键，现在新表基本不用 |
| 字符集 | 字符存成字节的编码规则，练习统一用 `utf8mb4` |
| 排序规则 | 同一字符集下字符串比较、排序的规则，如是否区分大小写 |
| 外键 | 两张表之间引用完整性的约束，子表不能引用不存在的主表行 |
| DECIMAL | 定点小数，金额专用；`FLOAT/DOUBLE` 是浮点，会有精度误差 |

正文再补一句：**排序规则（COLLATE）**跟着字符集走，比如 `utf8mb4_0900_ai_ci` 里 `ci` 表示比较时不区分大小写。

## 二、动手：建一张规范的订单表，再踩一次金额误差

**Step 1｜查看默认引擎与字符集**

先确认实例默认用什么引擎、什么字符集，免得自己建表时无意识继承了不合适的默认值。

```sql
SELECT @@default_storage_engine, @@character_set_server, @@collation_server;
-- 预期：引擎为 InnoDB，字符集为 utf8mb4，排序规则为对应 utf8mb4 规则
```

若引擎不是 InnoDB，建表时要在 `ENGINE=` 显式指定；字符集不是 utf8mb4，库里既有中文又想存 emoji 时就会丢字。

**Step 2｜建一张类型选对的 orders 表并造一条数据**

金额用 `DECIMAL`，时间用带毫秒的 `DATETIME`，主键用自增大整数，长度按实际给，不用 255 兜底。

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
-- 预期：插入成功，SELECT 应看到 1 行，amount 为 99.00
```

若建表报 `Duplicate key`，说明 `order_no` 重复，换一个单号即可；报字符集错误，先回头核对库的 `CHARACTER SET`。

**Step 3｜看清 InnoDB 与 MyISAM 到底差在哪**

用一张对照把四个硬差别钉住：事务是一组操作要么全成要么全回滚；行锁只锁改动的那一行，表锁锁住整张表；外键由引擎强制引用完整；崩溃恢复靠日志把未落盘的提交补回来。

```sql
SHOW TABLE STATUS LIKE 'orders'\G
-- 预期：Engine 列为 InnoDB；若为 MyISAM，应确认这张表是否真的需要事务
```

| 能力 | InnoDB | MyISAM |
| --- | --- | --- |
| 事务提交与回滚 | 支持 | 不支持 |
| 加锁粒度 | 行锁为主，配合间隙锁 | 表锁 |
| 外键约束 | 支持 | 不支持 |
| 崩溃后恢复 | redo log + undo log 可恢复 | 只能靠备份，损坏风险高 |

练习里除了临时的统计宽表，新表一律选 InnoDB；看到老库用 MyISAM，重点评估它是否依赖了表锁场景，再考虑迁移。

**Step 4｜故意用 FLOAT 存金额，复现精度误差**

把 `0.1` 和 `0.2` 存进浮点列再求和，直接看结果为什么不等于 `0.3`。

```sql
CREATE TABLE money_float (v FLOAT);
INSERT INTO money_float VALUES (0.1), (0.2);
SELECT SUM(v) FROM money_float;
-- 预期：求和结果约为 0.30000001，不是精确的 0.3
DROP TABLE money_float;
```

对账、余额这类场景出现几分钱的偏差，根因通常就是金额用了浮点；改回 `DECIMAL(12,2)` 后，同样两条数据求和应正好是 `0.30`。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 金额求和与对账差几分钱 | 金额列用了 `FLOAT/DOUBLE` | `SHOW CREATE TABLE orders;` 看 amount 列类型，改为 `DECIMAL(12,2)` |
| 存 emoji 或生僻中文时报错或变问号 | 字符集是老 `utf8`（utf8mb3）而非 `utf8mb4` | `SHOW VARIABLES LIKE 'character_set%';`，库表统一改为 utf8mb4 |
| 日期无法比较、不能按时间排序 | 时间存成了 `VARCHAR` | 看列类型，改成 `DATETIME` 或 `TIMESTAMP`，再用 STR_TO_DATE 迁数据 |
| 联合索引只用上了第一列 | 排序规则或最左前缀不匹配（本章先记现象，第 4 章细讲） | `EXPLAIN` 看 key 与 key_len，核对 WHERE 条件列顺序 |
| 同一张表两个更新互相卡住很久 | 表是 MyISAM，只支持表锁 | `SHOW TABLE STATUS` 看 Engine，业务表评估迁到 InnoDB |
| 字符串比较时大小写混在一起分不出来 | 排序规则用了 `_ai_ci`（不区分大小写） | `SHOW TABLE STATUS` 看 Collation，需要区分时选 `_as_cs` 类规则 |

## 四、五个坑

1. **`VARCHAR(255)` 万金油**：觉得字符串都写 255 最省事，长度上限虽然是变长存储、不直接占满空间，但会拉长联合索引的长度、影响排序与临时表容量。手机号、编码这类定长用 `CHAR`，短名称给 50，长备注给 200，超长文本另用 `TEXT`。
2. **金额用 FLOAT/DOUBLE**：浮点存 `0.1` 实际是一个近似二进制小数，累加后出现几分钱偏差；对账系统里这种错误不会立刻报错，而是月结时才对不上账。余额、价格一律用 `DECIMAL`，精度和小数位在建表时定死。
3. **时间用字符串存**：`VARCHAR` 存日期做比较是按字典序排，`'2026-12-01'` 和 `'2026-1-1'` 顺序会乱，也无法走时间范围索引。时间列用 `DATETIME(3)` 保留毫秒，需要跨时区存储再评估 `TIMESTAMP`；已有字符串数据要先解析成日期再迁移。
4. **主键用业务字段**：拿订单号、身份证号、手机号当主键，业务规则一变就要改主键，号码泄露还会暴露内部序号；UUID 做主键是随机写入，会让 B+ 树频繁分裂、写性能下降。主键用 `BIGINT UNSIGNED AUTO_INCREMENT`，对外展示单独给一个业务单号列并加唯一索引。
5. **索引乱加**：以为索引越多查询越快，忽略了每个索引在写入时都要同步维护，索引太多会拖慢插入更新，还让优化器选错索引。先让高频查询能说出自己服务哪条 SQL，再按最左前缀建；一张表索引超过五个就要回头审视哪些可以合并或删除。

## 五、检查清单

```text
[ ] 建表时能说出每个字段的类型与理由，金额用 DECIMAL、时间用 DATETIME
[ ] 知道 InnoDB 支持事务、行锁、外键和崩溃恢复，MyISAM 只支持表锁
[ ] 能分清字符集与排序规则，新库统一用 utf8mb4 并核对 COLLATE
[ ] 主键用自增大整数，业务单号单独成列并加唯一索引
[ ] 能用 SHOW CREATE TABLE 核对一张表的引擎、字符集与索引
[ ] 能复现 FLOAT 存 0.1+0.2 的误差，并说清为什么金额不能用浮点
[ ] 给一张表设计索引时，能说出每个索引服务哪条查询
[ ] 有自己的练习库 shop，敢删表重建反复改类型
```
