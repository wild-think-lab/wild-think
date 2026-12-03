---
title: PostgreSQL 与 MySQL 怎么选：不看热度看场景
description: 默认隔离级别差别，多版本存储与膨胀清理，执行计划读法，会话阻塞视图，复制模型差异与选型场景对照。
date: 2022-03-30
tags: [PostgreSQL,MySQL,数据库,选型]
---

### 起因：新项目在选库，团队只按社区热度讨论，没看清两者在隔离级别、版本存储、执行计划与复制上的实际差别

新项目偏复杂查询，评审有人凭经验推 MySQL，有人主张 PostgreSQL，却说不出各自在并发、膨胀、排障视图上的差异。选型不能只看热度，要落到默认隔离行为、多版本存储与回收、执行计划读法、阻塞会话查询，以及复制模型对架构的影响。本篇按对照维度拉开两者，行锁死锁细节另文展开，聚焦选库的结构性差别。

### 默认隔离级别与实际差别

两者默认隔离级别不同：MySQL InnoDB 默认可重复读（RR），PostgreSQL 默认读已提交（RC）。这个差别直接影响默认行为：RR 下事务内重复读同一快照，范围查询带间隙锁；RC 下每条语句读自己的已提交快照，锁范围通常更小。

业务上要核对应用依赖哪种一致性：需要事务内多次读结果一致，PG 要显式提高隔离级别；只要求语句读到已提交结果，MySQL 也可降到 RC。隔离级别对应的脏读、不可重复读、幻读现象在事务一文中详述，这里只强调默认值不同带来的初始行为差异，不能假设两库开箱行为一致。切换级别前回归依赖可重复读的逻辑，避免升级后读到不同值。

### MVCC 实现：undo 与多版本行的膨胀清理

| 对照维度 | PostgreSQL | MySQL InnoDB |
| --- | --- | --- |
| 默认隔离级别 | 读已提交 RC | 可重复读 RR |
| 旧版本存储 | 表内多版本元组 | undo log 回滚段 |
| 版本回收 | autovacuum 清理死元组 | purge 线程清理 undo |
| 执行计划 | 树状节点，ANALYZE 取实测 | 表格 type/key/rows 估算 |
| 活动会话视图 | pg_stat_activity | information_schema.processlist |

两者都用多版本并发控制，但版本存储与回收机制不同。MySQL InnoDB 的旧版本放在 undo log 里，回滚段回滚版本，purge 线程清理旧版本；PG 把多版本行（元组）留在数据表中，旧元组靠 vacuum 清理。

由此带来的运维差别：PG 长期不 vacuum 会出现表膨胀（bloat），死元组堆积占用空间并拖慢扫描，需要关注 autovacuum 节奏与手动 analyze；MySQL 侧关注 undo 保留长度与 purge 是否跟得上。判断膨胀看 PG 的表与索引死元组比例、MySQL 的 undo 历史列表长度。写入频繁、长事务阻碍版本回收时，两库都会积累旧版本，只是回收对象与观测指标不同。大批量更新或删除后，PG 要评估 vacuum 与可能的表重建，MySQL 关注回滚段与磁盘增长。

判断膨胀：PG 查表与索引的死元组比例及上次 autovacuum 时间，长期不清理的表扫描要读大量死元组；MySQL 关注 undo 历史列表长度与 purge 进度。长事务是两库共同的回收阻碍：事务不提交，旧版本无法清理，空间与性能一起下降。大批量改写后 PG 可能要手动 vacuum 或重建表回收空间，MySQL 则盯回滚段膨胀与磁盘增长。

### EXPLAIN 输出结构差别

执行计划的读法结构不同。MySQL `EXPLAIN` 以表格一行一个访问节点，关键字段是 type（访问类型）、key（命中索引）、rows（扫描估算）、Extra；PG `EXPLAIN` 以缩进树状节点表达计划层级，节点含代价估算、行数与实际执行信息（加 `ANALYZE` 时跑一遍取真实行数与耗时）。

对照判断：两库都先找全表扫描、估算行数偏大、索引未命中的节点；MySQL 看 type 是否 ALL、key 是否为空，PG 看 Seq Scan 与节点行数估算。PG 的代价模型按成本估算，`ANALYZE` 输出实际 loops 与耗时，便于对比估算与真实偏差；MySQL 的 rows 是优化器估算，不一定是真实扫描行数。排障时不要直接套另一库的字段名，先认输出结构再定位慢节点。统计信息过旧会让计划失真，两库都要在数据大量变更后更新统计信息。查看计划的入口命令：

```sql
-- PostgreSQL：ANALYZE 实际执行取真实行数与耗时
EXPLAIN ANALYZE SELECT * FROM orders WHERE id = 1;
-- MySQL：EXPLAIN 输出估算访问计划
EXPLAIN SELECT * FROM orders WHERE id = 1;
```

### 活动会话与阻塞查询对照

查看当前会话与阻塞的视图不同。PG 用 `pg_stat_activity` 看会话状态、查询与等待；MySQL 用 `SHOW PROCESSLIST` 或 `information_schema.processlist`：

```sql
-- PostgreSQL
SELECT pid, state, wait_event_type, wait_event, query
FROM pg_stat_activity
WHERE state <> 'idle';

-- MySQL
SHOW FULL PROCESSLIST;
SELECT id, user, host, db, command, time, state, info
FROM information_schema.processlist
WHERE command <> 'Sleep';
```

判断思路一致：先找运行最久、处于等待状态的会话，再沿阻塞关系找到持锁者。PG 的 `wait_event_type` 标明等待类别（锁、IO、日志等）；MySQL 的 `State` 字段描述当前阶段。阻塞链深度与持锁事务时长是共同关注点；具体行锁、间隙锁与死锁日志在事务锁一文中详述。会话里空闲但事务未提交的连接是共同隐患，两库都要核对连接池是否正确归还连接。除活动会话外还要看阻塞链：PG 用阻塞关系视图找到持锁者，MySQL 查锁等待与线程关系；SQL 文本、执行时长与来源客户端一并记录，便于回溯是哪类业务连接长期占用。锁等待与死锁的具体机制在事务锁一文中展开，这里只取会话视图这一对照维度。选型时不唯热度：复杂查询、多表关联、JSON 与扩展能力偏 PG；以事务为主、生态成熟、现成托管服务多的业务偏 MySQL。两者都能支撑常规业务，真正差异在运维习惯、备份恢复工具链与团队经验，落地前先在测试环境跑通典型查询与备份恢复流程。

### 复制模型差异

复制架构差别影响高可用与读扩展设计。MySQL 传统主从基于 binlog 异步或半同步复制，从库重放事件；PG 基于 WAL（预写日志）流复制，主库发送 WAL 段，从库回放。两者都支持主从读扩展与故障切换，但日志来源、同步方式与切换工具链不同。

MySQL 复制按 binlog 事件，逻辑上可做库表过滤；PG 流复制以 WAL 块为基础，物理拷贝为主，逻辑复制另立通道。选型时核对：同步强度（异步/半同步/同步）对主库写入延迟的影响、从库延迟观测方式、切换是否有成熟工具链。复制一致性需求强时评估同步复制的代价；读扩展场景确认从库回放延迟能否接受。两者都要监控复制延迟与中断，不能只配好主从就默认一致。选型还要看生态与工具链：PG 流复制配套的高可用切换工具、MySQL 主从与中间件方案成熟度各不相同；逻辑复制两库都支持但能力边界不同。一致性要求强时评估同步复制对主库写入延迟的影响，读扩展先确认从库回放延迟能否接受。

### 本章要点

- 默认级别不同：MySQL 为 RR、PG 为 RC，初始一致性行为不能假设一致，提级或降级前回归业务预期
- MVCC 回收对象不同：MySQL 旧版本在 undo 由 purge 清理，PG 旧元组靠 vacuum，关注膨胀/undo 长度与长事务阻碍
- EXPLAIN 结构不同：MySQL 表格看 type/key/rows，PG 树状节点看代价与 ANALYZE 实测，先认结构再定位慢节点
- 活动会话视图不同：PG pg_stat_activity 按 wait_event 分类，MySQL PROCESSLIST 看 State，判断思路都是找久等与会话持锁者
- 复制日志来源不同：MySQL 基于 binlog 事件可过滤，PG 基于 WAL 流复制，选型核对同步强度、延迟观测与切换工具链
