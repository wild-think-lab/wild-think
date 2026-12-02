---
title: pg_stat_statements：PostgreSQL 的慢查询账本
description: 按 queryid 聚合累计耗时与调用次数，区分低频慢查询与高频小查询，配合会话视图定位吃资源的语句。
date: 2023-01-15
tags: [PostgreSQL, 数据库, 性能, 排障]
---

### 起因：CPU 持续偏高，慢日志里却翻不出几条像样的慢 SQL

线上一台 PostgreSQL 库 CPU 长期在七八成，打开慢日志只抓到零星几条，单看都不算离谱。慢日志是采样加阈值过滤，抓的是"单次超过阈值的样本"，查不出那种单次十几毫秒、但一秒钟被调用几千次的语句。这种情况下需要一份历史累计账本：从进程启动或上次重置开始，每条 SQL 一共跑了多少次、累计耗了多少时间、命中了多少缓存。pg_stat_statements 就是干这个的，它和慢日志、pg_stat_activity 是三层不同视角，不能互相替代。

### 启用：preload 库、track 开关与扩展

pg_stat_statements 是一个 contrib 扩展，必须在实例启动前通过 `shared_preload_libraries` 加载，运行时 `CREATE EXTENSION` 只建视图，不加载底层库。配置项写在 postgresql.conf：

```ini
shared_preload_libraries = 'pg_stat_statements'
pg_stat_statements.track = all
```

`pg_stat_statements.track` 取值 `top`（只跟踪顶层语句，官方默认）、`all`（连存储过程内部调用一起跟踪，排障时用这个）、`none`（不跟踪）。改完 preload 项必须重启实例；track 这类参数可以重载。之后在目标库建扩展：

```sql
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
```

怎么验证生效：`SELECT name, setting FROM pg_settings WHERE name = 'shared_preload_libraries';` 能看到 `pg_stat_statements`，再 `SELECT * FROM pg_stat_statements LIMIT 1;` 视图有数据返回，说明统计已经在落账。

### queryid 聚合：为什么参数被抹平成一条

视图里最容易误解的一点是 `queryid` 聚合规则。同一个 SQL 模板，字面量换成不同参数，比如 `WHERE id = 1001` 和 `WHERE id = 2049`，归一化后参数被抹平成占位符，归并成同一条记录，`calls` 是这个模板被执行的总次数。好处是高频语句不会被海量参数打散；代价是单条记录里看不到具体是哪一行慢，要回到应用日志或 pg_stat_activity 按会话抓现场。`query` 列保留的是归一化后的文本，`queryid` 是哈希值，关联时用 queryid 而不是 query 文本。

```sql
SELECT queryid,
       calls,
       total_exec_time,
       mean_exec_time,
       rows,
       shared_blks_hit,
       shared_blks_read
FROM pg_stat_statements
ORDER BY total_exec_time DESC
LIMIT 10;
```

这条语句按累计耗时排序，看的是"谁把总时间吃掉了"。除了耗时，视图还带 `rows`（语句返回或处理的行数）、`shared_blks_hit` 与 `shared_blks_read`（共享缓冲区命中与读取块数）。命中占比低说明数据更多从磁盘读，常和全表扫描或大结果集一起出现；返回行数很大但 mean 不高的语句，先看是不是把分页写成了全量取数。多条语句对比时不要只盯 total_exec_time，把 calls、mean、rows 放在一起看，才分得清是单条重还是调用次数多。怎么验证生效：执行几次带不同参数的同类查询，再查视图，该模板的 calls 应随执行次数累加，而不是各记一行。

### 两种优先级：低频单次慢，还是高频小查询

排障时先把命中的语句分成两类，处理路径完全不同。第一类是 `calls` 不大但 `mean_exec_time` 很高的语句：单次就慢，多半是缺索引、执行计划选错、扫描行数过大，下一步走执行计划分析。第二类是 `calls` 极高、`mean_exec_time` 不高但 `total_exec_time` 靠前的语句：每条都快，架不住调用次数多，问题通常在往返次数、N+1 查询、连接层开销，而不是单条 SQL 写法。

| 观测信号 | 优先判断方向 | 不要先做的事 |
| --- | --- | --- |
| calls 少、mean_exec_time 高 | 单条计划与索引、扫描行数 | 先去改连接池大小或加机器 |
| calls 高、mean 低、total 靠前 | N+1、批量合并、往返次数 | 逐条给小查询加复杂索引 |
| shared_blks_read 占比高 | 缓存命中差、全表扫描 | 直接调大 shared_buffers 了事 |

### 与 pg_stat_activity 的分工，以及基线重置

pg_stat_activity 看的是此刻正在跑的会话：状态、等待事件、当前语句，是"现场"。pg_stat_statements 看的是从上次重置以来的累计分布，是"账本"。定位正在卡死的连接查 activity，复盘哪类语句长期吃资源查 statements，两者配合。做变更前后对比时，先取一次快照，用 `pg_stat_statements_reset()` 清零作为基线，观察窗口结束后再对比新累计值；不清零就没法把变更前的历史混在一起算。

```sql
SELECT pg_stat_statements_reset();
```

注意重置会清掉当前实例所有库的累计统计，不要在别人正在做性能复盘的时段随便执行。跨库对比时也要留意，统计按实例内数据库归集，不同库的语句分属不同记录，登录到具体库再查视图，避免把多库混在一张表里排序。怎么验证生效：重置后视图记录数明显减少，随后跑几条测试语句，calls 从 1 开始重新累加。

### 本章要点

- pg_stat_statements 是启动时预加载的累计统计视图，慢日志给样本、它给分布，两者视角不同不能互替
- queryid 把参数抹平后按模板聚合，calls 是总次数，所以高频语句不会被字面量打散，但也看不到具体哪一行慢
- 累计耗时高的语句要先分低频单次慢还是高频小查询：前者查计划与索引，后者查调用次数与往返
- pg_stat_activity 看当前现场，pg_stat_statements 看历史累计，做变更对比前用 reset 建基线
- 缓存命中偏低要先排查全表扫描与索引，再讨论内存参数，别把账本问题当成容量问题
