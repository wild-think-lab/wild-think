---
title: PostgreSQL 调优：从默认配置到"能撑住业务"
description: 四个核心内存连接参数量级关系，执行计划与慢查询定位，autovacuum 表膨胀治理，连接池与最大连接数取舍。
date: 2024-12-18
tags: [PostgreSQL,数据库,性能]
---

### 起因：默认配置能跑起来，但业务一上来就连接打满、查询变慢，不知道先动哪个参数

PostgreSQL 默认配置面向通用小机器，业务量上来后常见两类问题：连接数被短连接打满，慢查询与表膨胀拖垮响应。调优不是把内存参数填大就完事，参数之间有量级关系，慢查询要靠执行计划与统计定位，膨胀要靠 autovacuum 治理，连接压力靠连接池消化。本篇从四个核心参数讲起，到执行计划判读、慢查询定位、膨胀治理与连接池取舍；聚焦数据库侧调优，不展开应用层 SQL 改写细节。

### 四个核心参数的量级关系

`shared_buffers` 是数据库共享缓存，放常用表与索引页，经验值为物理内存的四分之一左右；`effective_cache_size` 是给规划器估计的可用缓存大小（含操作系统页缓存），用于估算代价，不实际分配内存，可设为内存的一半到四分之三；`work_mem` 是单个排序、哈希、聚合操作可用内存，按会话内并发操作数累积，不能盲目设大；`max_connections` 是允许的最大连接数，每个连接都占后端进程内存，连接越多单连接可支配资源越紧。

```ini
# postgresql.conf 示例（按内存 16G 的机器估算，需结合负载）
shared_buffers = 4GB
effective_cache_size = 10GB
work_mem = 16MB
maintenance_work_mem = 1GB
max_connections = 100
```

四个参数互相牵制：`shared_buffers` 过大挤压 OS 页缓存，`work_mem` 设太高在多个排序并发时累计吃满内存；`max_connections` 抬高会增加进程开销，真正高并发应走连接池而非堆连接数。先看机器内存、业务读写比与连接模型，再定参数量级，而不是照抄大内存模板。改内存类参数一般需要重启生效，记录变更前后配置便于回滚。

### EXPLAIN 判读与 pg_stat_statements 找慢查询

调优先定位慢点，不靠猜。`EXPLAIN (ANALYZE, BUFFERS)` 实际执行并输出每步耗时、行数与缓冲区命中，重点看顺序扫描大表、嵌套循环外层行数过多、排序落盘、哈希溢出。代价估算与实际行数偏差大，往往是统计信息过期，先 `ANALYZE` 更新统计。`pg_stat_statements` 按 SQL 聚合总耗时、调用次数与平均耗时，先找总耗时占比最高的语句，再看单次最慢的查询。

```sql
-- 看执行计划与缓冲命中
EXPLAIN (ANALYZE, BUFFERS)
SELECT * FROM orders WHERE user_id = 1001 ORDER BY created_at DESC;

-- 找累计耗时最高的慢查询
SELECT queryid, calls, total_time, mean_time, rows
FROM pg_stat_statements
ORDER BY total_time DESC LIMIT 10;
```

执行计划里顺序扫描大表通常缺索引，索引缺失或选择性差是慢点主因；排序、哈希落盘说明 `work_mem` 不足或数据量过大。`pg_stat_statements` 要提前加载（`shared_preload_libraries`），统计按归一化 SQL 聚合，同一语句不同参数合并。定位到语句后先看索引、统计信息与计划节点，再决定是加索引、调 work_mem 还是改 SQL；不要一上来调数据库全局参数。

### autovacuum 与表膨胀

PostgreSQL 的多版本机制让更新、删除产生旧版本元组，不清理会造成表与索引膨胀：表体积变大、扫描变慢、缓存命中率下降。autovacuum 自动回收死元组并更新统计，但默认阈值对高更新表偏宽松，大表可能长期膨胀。监控表的 `n_dead_tup`、表与索引大小、最后 vacuum 时间，对高频更新表单独调 `autovacuum_vacuum_scale_factor` 与阈值，让回收更及时。

```ini
# 高频更新表示例（针对特定表 ALTER 更稳妥）
autovacuum_vacuum_scale_factor = 0.05
autovacuum_analyze_scale_factor = 0.02
```

膨胀严重的表需要 `VACUUM (VERBOSE, ANALYZE)` 或在线重建（pg_repack）回收空间，普通 vacuum 只标记可复用空间，不一定把文件还给操作系统。长事务会阻止 vacuum 回收早期死元组，排查长时间运行的事务与空闲事务。索引也会膨胀，重复建删索引后评估重建。治理目标是让表体积稳定在合理范围、统计信息新鲜，而不是追求表越小越好。

### 连接池与 max_connections 取舍

每个 PostgreSQL 连接是一个独立后端进程，内存与上下文开销不小；短连接、应用服务器多实例叠加，很容易把 `max_connections` 打满，新连接被拒。高并发场景不在数据库侧堆 `max_connections`，而是引入连接池（如 PgBouncer）：应用连到池，池复用少量数据库连接，按事务或会话复用。池配置要平衡空闲连接数、最大池大小与排队行为，避免池成为单点瓶颈。

```text
应用服务器 → PgBouncer（连接复用） → PostgreSQL（少量常驻连接）
max_connections 按池后端连接数 + 管理连接设定，不为前端并发直接放大
```

判断连接压力：看当前连接数、连接来源分布与空闲连接比例。大量空闲连接说明连接没释放或池层缺失；连接频繁建立断开说明应用用短连接。`max_connections` 设到满足池后端与备份、迁移等管理连接即可，剩余并发由池排队消化。部署池后监控池等待时间与数据库实际连接，调整池大小直到既不浪费连接、也不排队过长。

### 调优顺序与常见误配

合理顺序：先看资源基线（内存、连接、慢查询、膨胀），再调四个核心参数量级；用执行计划与 pg_stat_statements 定位慢查询，补索引与统计；治理 autovacuum 与表膨胀；最后用连接池消化并发连接。常见误配包括：`shared_buffers` 设成大半内存挤占页缓存；`work_mem` 全局设很大被并发操作累积；`max_connections` 盲目抬高；只调参数不看执行计划，漏掉缺索引的全表扫描；忽视长事务导致 vacuum 失效。

| 参数 | 推荐量级 | 主要作用 |
| --- | --- | --- |
| shared_buffers | 内存约 1/4 | 常用表索引页的共享缓存 |
| effective_cache_size | 内存 1/2–3/4 | 规划器估计可用缓存，不实际分配 |
| work_mem | 按并发操作评估，默认起步 | 排序/哈希/聚合单操作内存 |
| max_connections | 配合连接池设定 | 后端进程上限，连接越多单连接越紧 |

调优后要回归验证：慢查询耗时、表膨胀趋势、连接数与池等待、缓存命中率。参数变更分批进行，一次只动一组，观察指标再继续，避免多个改动叠加后无法归因。备份与迁移窗口单独预留连接，不要被业务连接占满。数据库性能问题往往是索引、统计、膨胀、连接模型共同作用，参数只是其中一环，脱离 SQL 与数据分布调参收益有限。

### 本章要点

- shared_buffers 约内存 1/4，effective_cache_size 是规划器估计值不分配内存，work_mem 按并发累积，max_connections 受进程开销约束。
- 用 `EXPLAIN (ANALYZE, BUFFERS)` 看节点耗时与缓冲，pg_stat_statements 按总耗时定位慢 SQL，先补索引与统计再谈全局参数。
- autovacuum 回收死元组，高频更新表收紧阈值；长事务阻碍回收，严重膨胀走 vacuum 或在线重建。
- 高并发用 PgBouncer 复用连接，max_connections 按池后端与管理连接设定，不靠堆连接数扛并发。
- 调优顺序：资源基线 → 核心参数 → 慢查询与索引 → 膨胀治理 → 连接池；分批改动并回归指标。
- 常见误配：缓存过大挤占页缓存、work_mem 被并发累积、盲目抬连接数、忽视缺索引扫描与长事务。
