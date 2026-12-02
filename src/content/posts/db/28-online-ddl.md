---
title: MySQL 字符集与排序规则：迁移时最容易踩的四个坑
description: 梳理 utf8mb3 迁 utf8mb4 的截断风险、排序规则差异、索引前缀限制、唯一索引冲突与连接层错配的排查口径。
date: 2025-06-12
tags: [数据库, 字符集, 排序规则, 迁移]
---

### 起因：一张表迁到 utf8mb4 之后，两个库 JOIN 直接报 Illegal mix of collations

某次把一张老表从 utf8 迁到 utf8mb4，迁移脚本只改了表和列的字符集，没核对排序规则。上线后一个跨表 JOIN 直接报错：Illegal mix of collations，两个字段一个 general_ci、一个 0900_ai_ci，MySQL 不知道按哪套规则比较。这类问题在迁移前后最容易集中冒出来：字符集决定能存什么字，排序规则决定怎么比较和排序，两者要分开看。这篇按迁移顺序拆四个高频坑，附带排查语句。

### utf8mb3 与 utf8mb4：emoji 截断是怎么发生的

MySQL 里老的 `utf8` 别名实际是 utf8mb3，每个字符最多三个字节，存不下四字节的 emoji 和部分生僻汉字。写入这类字符时，默认配置下可能被截断或报错，读出来变成问号或半截符号，数据已经损坏。迁到 utf8mb4 的意义就是支持四字节字符，迁移前要先扫存量数据里有没有非 BMP 字符，迁移后再验证写入和读回是否完整。

排查存量字符集和表结构：

```sql
SELECT table_name, table_collation
FROM information_schema.tables
WHERE table_schema = 'shop'
  AND table_collation LIKE 'utf8%';

SELECT column_name, column_type, character_set_name, collation_name
FROM information_schema.columns
WHERE table_schema = 'shop' AND table_name = 'orders';
```

迁移用 `CONVERT TO` 统一字符集和排序规则，大表要评估重建耗时，安排在业务低峰；迁移后插入一个 emoji 再读回，确认没有截断。

### 排序规则差异：general_ci、0900_ai_ci 与 _bin 的行为差别

排序规则后缀里，`_ci` 表示大小写不敏感，`_bin` 按二进制字节比较，`_ai` 表示重音不敏感。`utf8mb4_general_ci` 是老版本常用规则，比较简化、速度快但排序结果与 Unicode 标准有出入；`utf8mb4_0900_ai_ci` 是 8.0 默认规则，按 Unicode 权重比较，对大小写、重音和中文排序的处理更细。

同一张表混用两套规则，JOIN 或 `=` 比较时就可能抛出 Illegal mix of collations。临时缓解可以在连接层 `SET collation_connection` 统一，但根治要把表和列的规则对齐。验证方式：拿几个包含大小写和重音的样例值，分别在两套规则下 `ORDER BY` 看结果顺序是否一致。

### 索引前缀长度：改字符集之后建索引报 1071

字符集从 utf8mb3 换到 utf8mb4，索引占用空间会变大：一个 varchar 列按字符数算长度，utf8mb4 每字符最多四字节。原来在 utf8mb3 下能建下的索引，换到 utf8mb4 后可能超过 InnoDB 索引前缀长度限制，报 `ERROR 1071: Specified key was too long; max key length is 3072 bytes`。

典型场景：varchar(255) 加 utf8mb4，单列索引长度接近一千字节；几个列组成联合索引时很容易顶到上限。处理办法是缩短前缀长度、用前缀索引，或者把联合索引里的长文本列换成更短的业务键。迁移前先跑一遍建索引语句，别等到上线时才发现索引建不出来。

### 大小写敏感与唯一索引冲突

唯一索引是否允许 `ABC` 和 `abc` 共存，由列的排序规则决定。`_ci` 规则下两者视为相同，插入第二行会被唯一索引拦截；`_bin` 或 `_cs` 规则下两者不同，可以共存。迁移换规则时，存量数据里如果本来就有大小写不同的同名记录，换成 `_ci` 会直接触发唯一键冲突，DDL 跑不过去。

上线前要先查重：

```sql
SELECT lower(name) AS name_key, COUNT(*)
FROM users
GROUP BY lower(name)
HAVING COUNT(*) > 1;
```

查出的重复项先合并或改名，再动排序规则；反过来，业务本来要求用户名大小写敏感，就不能默认用 `_ci`，否则同名账号会被规则悄悄合并。

### 连接层错配：character_set_client 与表对不上

字符集问题不一定出在表结构上，连接层也会错配。客户端发过来的 SQL 按 `character_set_client` 解码，服务端按 `character_set_connection` 转换，最后存进表。三者不一致时，中文写入变乱码，或者查询条件隐式转换导致索引失效。排查先看这几个变量：

```sql
SHOW VARIABLES LIKE 'character_set%';
SHOW VARIABLES LIKE 'collation%';
```

| 错配现象 | 排查方向 | 处理 |
| --- | --- | --- |
| 写入中文变问号 | client/connection 与表字符集不一致 | 连接串指定 utf8mb4，统一客户端编码，不只改表不改连接配置 |
| 查询条件不走索引 | 列被隐式转换排序规则 | 统一两侧规则，条件字面值加 COLLATE，不在应用层拼函数包裹索引列 |
| JOIN 报 Illegal mix | 两侧字段规则不同 | 对齐表规则或连接层临时统一，不长期靠连接层 SET 兜底 |
| 唯一索引误拦截同名 | 规则由 _bin 换成 _ci | 上线前按 lower 查重并清理，不查重直接跑 DDL |

验证连接层是否生效，用一条包含中文的插入加读回测试，再 `EXPLAIN` 确认查询命中索引。

### 本章要点

- utf8mb3 存不下四字节 emoji 和生僻字，迁移前先扫存量字符集，迁完要做写入读回验证
- 排序规则决定比较与排序行为，general_ci 与 0900_ai_ci 结果可能不同，混用会在 JOIN 时报错
- 换 utf8mb4 后索引按四字节算长度，联合索引容易顶到前缀上限，迁移前要预演建索引
- 唯一索引对大小写是否敏感取决于规则，换 _ci 之前必须按 lower 查重，否则 DDL 被存量重复项卡住
- 连接层 client、connection、表三者字符集要一致，错配会造成乱码和隐式转换丢索引
