---
title: 数据库监控指标：连接、慢查询、锁等待与复制延迟
description: 数据库连接、慢查询、锁等待、复制延迟四类指标采集与阈值，MySQL 与 PG 取值，组合查看避免误判。
date: 2026-04-18
tags: [监控, 数据库, 可观测]
---

### 起因：只盯连接数告警，误判了数据库故障

监控面板只接了连接数，连接冲高就告警，却没看慢查询、锁等待与复制状态；结果连接堆积其实是慢查询卡住会话导致，单独看连接数无法定位，告警响了几次仍不知根因。本篇聚焦数据库核心指标：连接、慢查询、锁等待、复制延迟四类怎么采集、阈值依据，MySQL 与 PG 取值方式，以及哪些指标要一起看才不误判。

### 四类指标与各自含义

连接指标反映当前会话与连接容量使用，判断是否接近最大连接、是否有会话堆积；慢查询指标反映执行效率，数量与平均耗时上升说明查询或负载在恶化；锁等待指标反映并发冲突，事务互相阻塞会拖慢整体并堆积会话；复制延迟反映主从同步差距，延迟过大时从库读到旧数据，故障切换还可能丢数据。

四类指标相互关联：慢查询长事务持有锁，引发锁等待，进而堆积连接；主从延迟可能源于大事务或从库回放压力。单看一类只能看到表象，组合起来才能判断是查询问题、并发冲突还是复制瓶颈。指标要按实例、库或慢查询维度拆分，避免聚合后掩盖热点表。

### MySQL 取值方式

MySQL 通过状态变量与视图获取连接、慢查询与锁等待：

```sql
SHOW GLOBAL STATUS LIKE 'Threads_connected';
SHOW GLOBAL STATUS LIKE 'Slow_queries';
SELECT * FROM information_schema.INNODB_LOCK_WAITS;
SELECT * FROM performance_schema.threads WHERE PROCESSLIST_STATE <> '';
```

`Threads_connected` 是当前已连接会话数，对照 `max_connections` 看余量；`Slow_queries` 是慢查询累计计数，配合慢查询日志看具体语句与耗时。锁等待看 InnoDB 锁等待视图，记录等待行、持有事务与阻塞关系；活跃会话从 processlist/performance_schema 看状态，区分空闲与运行中。

复制延迟看 `SHOW REPLICA STATUS`（旧版本 `SHOW SLAVE STATUS`）的Seconds_Behind_Source，结合 IO/SQL 线程状态判断延迟来自拉取还是回放。状态变量是累计值，要按周期采样算增量，不能直接拿累计数当当前量。锁等待视图在不同版本字段名有差异，核对当前版本可用字段。

### PostgreSQL 取值方式

PG 用系统视图取活动会话、查询统计与复制状态：

```sql
SELECT count(*) FROM pg_stat_activity WHERE state = 'active';
SELECT query, calls, mean_exec_time, total_exec_time
  FROM pg_stat_statements ORDER BY mean_exec_time DESC LIMIT 10;
SELECT client_addr, state, wait_event_type, wait_event FROM pg_stat_activity;
SELECT write_lag, flush_lag, replay_lag FROM pg_stat_replication;
```

`pg_stat_activity` 看会话状态（active/idle/idle in transaction）与等待事件，`idle in transaction` 长期持有连接和锁也要关注；`pg_stat_statements` 提供语句级调用次数、平均与总耗时，是慢查询定位的主要来源。锁等待从 `pg_locks` 与 `pg_stat_activity` 的 wait_event 关联，找出阻塞链。

复制延迟用 `pg_stat_replication` 的 lag 字段，按复制槽与主库发送状态判断。`pg_stat_statements` 需要预先安装扩展并开启统计；视图数据是累计统计，按时间窗口对比增量。长事务、 vacuum 堆积这类问题在活动会话与等待事件里有线索，结合日志一起看。

### 哪些指标要一起看才不误判

连接数冲高时必须同时看活跃会话状态、慢查询与锁等待：如果连接多是 idle，可能是连接池未释放；如果 active 会话都在等锁或跑慢查询，根因在查询或并发冲突，而不是单纯连接不够。复制延迟上升时要对照主库写入量、长事务与从库负载，判断是写入高峰还是回放瓶颈。

慢查询增多时结合锁等待与行数变化：新上线的慢 SQL 可能同时造成锁堆积。锁等待严重时回溯持有锁的事务，看它是不是长事务或未提交。指标之间交叉验证，避免把症状当病因；例如扩连接数不能解决被慢查询卡住的会话，只会让堆积更多。

```text
组合判断：
连接冲高 + active 多 + 慢查询高  → 查询拖累会话，先优化 SQL
连接冲高 + idle 多               → 连接回收/连接池问题
锁等待高 + 长事务持有           → 事务粒度与提交时机问题
复制延迟高 + 主库写入峰值        → 回放跟不上，评估从库负载
```

### 阈值依据与常见误配

阈值按容量与历史基线定，而不是拍固定数字。连接数阈值看 `max_connections` 余量与历史水位，预留突发空间；慢查询阈值对照业务可接受延迟与历史分布，分语句等级告警；锁等待看等待时长与等待数量，长等待比偶发等待更严重；复制延迟按业务对数据新鲜度的要求定，超过切换容忍度告警。

指标采集频率也要匹配变化速度：连接与等待类指标按秒级到分钟级采集，慢查询统计可按分钟聚合；保留足够历史才能对比同期高峰。告警分级区分瞬时抖动与持续异常，连续多个采集周期越限才告警，避免偶发尖峰刷屏。每类指标标注数据来源与采集口径，跨版本字段差异记录清楚，换人值班时能直接看懂面板含义。

基线要分时段观察：白天高峰与夜间批处理水位不同，告警阈值避开正常高峰误报，同时覆盖异常上涨趋势。指标采集周期与保留期够复盘，关键指标留历史曲线。常见误配：只采累计值不看增量、不区分 active 与 idle、复制延迟只看秒数不看线程状态、告警阈值一刀切不看负载背景。

监控还要覆盖连接失败、死锁次数、事务回滚等辅助信号，与核心四类互相印证。告警要带上下文：实例、库、热点语句、等待关系，便于值班直接定位，而不是只报一个数值。

复制延迟要区分主库发送延迟、网络延迟与从库回放延迟，单看秒数无法定位环节；结合从库 CPU、IO 与回放线程状态判断瓶颈。长事务与未提交会话也要纳入观察，它们占用连接与锁，是连接堆积和锁等待的常见上游原因。

| 指标类别 | 取数来源（MySQL / PG） | 配合查看 |
| --- | --- | --- |
| 连接 | Threads_connected 与 max_connections / pg_stat_activity 计数 | 活跃会话与空闲占比 |
| 慢查询 | Slow_queries 与慢日志 / pg_stat_statements | 锁等待与执行行数 |
| 锁等待 | InnoDB 锁等待视图 / pg_locks 与 wait_event | 持有事务与长事务 |
| 复制延迟 | Replica Status 秒延迟 / pg_stat_replication lag | 主库写入与从库负载 |
| 异常辅助 | 死锁回滚计数 / 会话状态与 vacuum 线索 | 对应应用日志 |

### 本章要点

- 连接、慢查询、锁等待、复制延迟四类分别对应容量、效率、并发冲突与数据一致，彼此关联，按实例和热点维度拆分。
- MySQL 用状态变量、InnoDB 锁等待视图与复制状态取值，累计状态变量按周期算增量；PG 用 pg_stat_activity、pg_stat_statements 与 pg_stat_replication。
- 连接冲高要并排看活跃状态、慢查询和锁等待，先区分 idle 堆积、慢 SQL 拖累还是锁冲突，别把症状当病因盲目扩连接。
- 阈值按容量余量、历史基线与业务新鲜度要求定，分时段避开正常高峰，告警附带热点语句与等待关系等上下文。
- 补充死锁、回滚、长事务等辅助信号，与四类核心指标交叉印证，保留足够历史曲线便于复盘。
