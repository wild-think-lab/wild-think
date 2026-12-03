---
title: 数据库监控指标：连接、慢查询、锁等待与复制延迟
description: 连接、慢查询、锁等待、复制延迟四组指标，MySQL 与 PG 取数方式、早期信号及指标到告警映射。
date: 2026-04-18
tags: [监控, 数据库, 可观测]
---

### 起因：连接数突增打满数据库，应用侧只报"获取连接超时"，事前没有任何告警

故障前半小时数据库连接数持续上涨，应用开始报获取连接超时，监控却只有一条笼统存活告警，连接使用率、慢查询、锁等待都没铺。连接池打满后业务成片报错，回溯发现是一条慢 SQL 长期占着连接不放。这篇按连接、慢查询、锁等待、复制延迟四组指标，梳理 MySQL 与 PG 取数方式、早期信号和告警映射。

### 第一组：连接数与使用率

连接是最容易被打满的资源。先看最大连接配置、当前连接数与使用率，再区分活跃连接与空闲连接。

```sql
-- MySQL：最大连接、当前连接、线程连接数
SHOW VARIABLES LIKE 'max_connections';
SHOW GLOBAL STATUS LIKE 'Threads_connected';
SHOW GLOBAL STATUS LIKE 'Threads_running';

-- PostgreSQL：最大连接与当前连接
SHOW max_connections;
SELECT count(*) AS current FROM pg_stat_activity;
SELECT state, count(*) FROM pg_stat_activity GROUP BY state;
```

早期信号：`Threads_connected` 或 `pg_stat_activity` 行数持续贴近 `max_connections`；活跃连接数（running/active）上涨而空闲连接被反复占住；应用连接池等待时间变长。连接打满的常见原因是慢查询占住连接不放、连接池配置过大、或异常重试把连接反复占用。告警按使用率设两级阈值，而不是等全部打满才触发。

### 第二组：QPS 与慢查询

吞吐与慢查询一起看：QPS 突涨不一定是问题，配合慢查询比例和执行时间才能判断是否恶化。

```sql
-- MySQL： Questions 与慢查询计数
SHOW GLOBAL STATUS LIKE 'Questions';
SHOW GLOBAL STATUS LIKE 'Slow_queries';

-- PostgreSQL：按用户/状态统计会话与等待事件
SELECT datname, state, count(*) FROM pg_stat_activity GROUP BY datname, state;
SELECT wait_event_type, wait_event, count(*) FROM pg_stat_activity GROUP BY 1, 2;
```

慢查询阈值不要一刀切：OLTP 主库把超过 200ms 的语句列入观察，分析型报表库另设标准；阈值以业务能接受的响应时间为准。除了计数，还要采集慢语句的扫描行数、执行计划变化和来源应用，避免只看到"慢了多少条"却不知道慢在哪。

### 第三组：锁等待与事务

锁等待表现为会话长时间卡住、互相阻塞。MySQL 看 InnoDB 行锁等待与当前事务，PostgreSQL 看 `pg_locks` 与阻塞链。

```sql
-- MySQL：InnoDB 行锁等待计数
SHOW GLOBAL STATUS LIKE 'Innodb_row_lock_waits';
SHOW ENGINE INNODB STATUS;

-- PostgreSQL：阻塞关系与等待锁
SELECT blocked.pid, blocked.query, blocking.pid, blocking.query
FROM pg_stat_activity blocked
JOIN pg_locks bl ON bl.pid = blocked.pid
JOIN pg_locks l ON l.locktype = bl.locktype AND l.granted = false
JOIN pg_stat_activity blocking ON blocking.pid = l.pid;
```

关注点：长事务持锁不提交、更新范围过大导致间隙锁或行锁堆积、死锁次数。锁等待时间拉长会直接传导成接口超时，告警要覆盖等待次数与最长等待时长，而不只是锁是否存在。

### 第四组：复制延迟：字段与局限

主从复制延迟决定只读副本能不能承担查询、故障切换时会不会丢数据。

| 指标 | MySQL 取数 | 局限 |
| --- | --- | --- |
| Seconds_Behind_Source | `SHOW REPLICA STATUS`（旧版为 `Seconds_Behind_Master`） | 基于 SQL 线程回放位置，网络抖动或中继日志缺失时可能显示为 0 |
| 复制线程状态 | `Replica_IO_Running`、`Replica_SQL_Running` | 只表示线程在跑，不代表数据已一致 |
| 真实数据差 | 对比主库与副本的位点或表内最大时间戳 | 最可靠，需在业务键上设计可对比的字段 |

`Seconds_Behind_Source` 是常用近似值，但不能单独当一致性结论；关键场景用位点对比或业务时间戳核对。PostgreSQL 流复制看 `pg_stat_replication` 的 replay LSN 与主库 WAL 位置差值，单位是 WAL 字节或 LSN。

### 指标到告警的映射

每条核心指标对应一条可执行的告警：连接使用率超阈值告警，附带当前连接与活跃连接数；慢查询率突增告警，附带 Top 慢语句来源；锁等待时长超阈值告警，附带阻塞链；复制延迟持续超阈值告警，先拦截切流到该副本。告警要能回答"哪张表、哪个应用、哪条语句"，而不是只报"数据库异常"。指标采集周期、默认阈值以对应数据库官方文档与 exporter 说明为准。

### 本章要点

- 连接监控看最大连接、当前连接、活跃与空闲分布，使用率分级告警，早期信号是连接持续贴近上限且等待变长
- QPS 必须和慢查询比例、扫描行数一起看，慢查询阈值按业务响应时间分场景设定
- 锁等待关注长事务、大范围更新与阻塞链，MySQL 看 InnoDB 状态，PostgreSQL 查 pg_locks 阻塞关系
- 复制延迟不能只信 Seconds_Behind_Source 的近似值，关键场景用位点或业务时间戳核对真实差值
- 告警要落到具体表、应用和语句，指标分组覆盖连接、慢查询、锁、复制四类，避免只有一条笼统存活告警
