---
title: performance_schema：MySQL 里比慢日志更细的一层
description: 按 digest 聚合语句、按等待事件汇总 IO 与锁等待，给出全量分布，与慢日志的样本视角互补。
date: 2025-11-14
tags: [MySQL, 数据库, 性能, 排障]
---

### 起因：慢日志只抓到几条样本，却说不出哪类语句占了大头

慢日志按阈值记录超过时长的语句，低于阈值的快查询一律不进日志。线上想知道"到底哪类 SQL 执行最多、时间花在哪、卡在 IO 还是锁"，单靠慢日志给不出全量分布。performance_schema（简称 p_s）在数据库内部采集语句、等待、锁、IO 的运行时数据，按 digest 和事件名汇总成摘要表，覆盖所有语句而不只是超阈值样本。这篇只讲 p_s 的查询口径与开关，慢日志到执行计划的定位链路另见站内慢查询定位一文，不重复展开。

### 语句摘要：按 digest 聚合看高频语句

`events_statements_summary_by_digest` 是最常用的语句汇总表，按查询 digest 归并同类 SQL，列出执行次数、总耗时、平均耗时、扫描行数等指标。排序看总耗时还是看次数，决定先抓哪类语句：

```sql
SELECT digest, digest_text, count_star,
       avg_timer_wait, sum_timer_wait, rows_examined
FROM performance_schema.events_statements_summary_by_digest
ORDER BY sum_timer_wait DESC
LIMIT 10;
```

`digest_text` 是归一化后的语句模板，参数被抹平。除执行次数和耗时外，摘要表还带扫描行数、临时表、排序等指标，用来区分是全表扫描还是索引扫描带来的开销；digest 文本过长时只保留模板片段，定位具体语句要结合语句事件表或慢日志。表级访问情况可以用 `sys.schema_table_statistics` 视图看每张表的读写字节、索引使用与行访问量。怎么验证生效：先跑几条同类 SQL，再查摘要表，对应 digest 的 count_star 应随执行次数增长；视图有数据返回说明采集开关已打开。

### 等待事件：IO、锁与其他阻塞在哪一层

语句慢不一定慢在执行本身，可能在等 IO、等行锁、等元数据锁。`events_waits_summary_global_by_event_name` 按等待事件名汇总等待次数与等待时长，从事件名前缀判断阻塞类别：`wait/io/` 是 IO 等待，`wait/lock/` 是锁等待，其余按事件名归类。

```sql
SELECT event_name, count_star, sum_timer_wait, avg_timer_wait
FROM performance_schema.events_waits_summary_global_by_event_name
ORDER BY sum_timer_wait DESC
LIMIT 10;
```

事件名前缀按类别划分：`wait/io/` 落盘与 IO 等待，`wait/lock/` 行锁、表锁与元数据锁等待，`wait/synch/` 是互斥与条件变量类同步等待。定位到某一类等待后，再回到语句摘要和会话现场核对具体 SQL，不要停在事件名层面就下结论。怎么验证生效：制造一次全表扫描或锁等待后，对应事件类别的 sum_timer_wait 明显靠前；长期为空的事件类别说明相关 consumer 未开启。

### 开关、采集范围与内存开销

p_s 默认在 MySQL 8.0 开启，由 `performance_schema=ON` 控制。采集项通过 `setup_consumers` 和 `setup_instruments` 分层开关，不需要的类别可以关掉以降开销；排障前先确认目标摘要表对应的 consumer 是启用状态，否则表内为空不是数据库没活动，而是没采集。

```sql
SELECT name, enabled FROM performance_schema.setup_consumers
WHERE name LIKE 'events_statements%';
```

开销要按官方口径看：p_s 会占用一部分内存用于采集缓冲，具体大小随开启的 instrument 数量变化；生产环境不要为了"彻底干净"把所有 instrument 打开，也不要因为怕开销直接关掉 p_s，保留默认采集加必要的等待事件即可。consumer 分层开启：语句摘要类对应 statements 相关 consumer，等待事件类对应 waits 相关 consumer；排查某类问题前先确认对应开关，关掉的类别不会产生数据。用完专项采集后可以把非必要 instrument 复位，避免长期累积开销。

### 与慢日志的分工：样本与分布互补

慢日志给超阈值的语句样本，便于拿单条 SQL 去看执行计划；p_s 给全量语句的汇总分布，便于判断哪类语句、哪类等待占大头。两者配合：先在 p_s 摘要里找到耗时或次数靠前的 digest，再从慢日志或会话现场抓对应语句的执行计划。只看慢日志容易漏掉高频小查询，只看 p_s 摘要缺少单条语句的现场细节。

| 观测目标 | 先用的表或视图 | 不要先做的事 |
| --- | --- | --- |
| 哪类 SQL 总耗时靠前 | events_statements_summary_by_digest | 直接逐条加索引再看效果 |
| 哪张表访问最重 | sys.schema_table_statistics | 先怀疑网络或应用服务器 |
| 慢在 IO 还是锁 | events_waits_summary_global_by_event_name | 不区分等待类型就调内存参数 |
| 表内无数据 | 核对 setup_consumers 开关 | 断定业务没有产生查询 |

### 本章要点

- p_s 按 digest 聚合全量语句统计，慢日志只记超阈值样本，前者给分布，后者给样本
- 等待事件摘要按 IO、锁等类别归类阻塞，先定位等待层，再回头核对具体 SQL
- 采集由 setup_consumers 与 setup_instruments 控制，摘要表为空先查开关，不要先下结论
- p_s 有内存开销，按需开启 instrument，既不默认全量打开，也不为省内存整体关闭
- 定位路径是 p_s 摘要找大头，再用慢日志或现场抓单条计划，两层视角互补
