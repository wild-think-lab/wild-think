---
title: 连接数打满之前：pgbouncer 的三种池模式怎么选
description: 三种池模式决定连接归还时机，transaction 模式下预编译与会话级状态失效，梳理容量估算与泄漏排查。
date: 2024-06-15
tags: [PostgreSQL, 数据库, 性能, 架构]
---

### 起因：应用实例扩了一倍，数据库连接数直接顶到上限

应用从十几个实例扩到几十个，每个实例连接池又开了十几条，PostgreSQL 的 `max_connections` 被顶满，新连接直接被拒。数据库进程按连接吃内存，不能把上限一味调高。中间加一层 pgbouncer 做连接复用：应用连到 pgbouncer 的客户端连接可以很多，真正到数据库的后端连接按池大小收敛。选型第一步是搞清三种池模式的归还时机，模式选错，应用的会话级状态就会悄悄失效。

### 三种池模式：连接什么时候还给池子

`pool_mode` 三个取值，差别只在后端连接什么时候归还：

- `session`：客户端连接建立期间独占后端连接，客户端断开才归还。复用度最低，但会话状态最完整。
- `transaction`：一个事务结束就归还后端连接，下一个事务可能拿到另一条后端连接。复用度高，是 Web 业务最常用的模式。
- `statement`：单条语句执行完就归还，连事务内的多条语句之间也会换连接，适用面很窄。

```ini
[databases]
shop = host=10.0.0.10 port=5432 dbname=shop

[pgbouncer]
pool_mode = transaction
max_client_conn = 2000
default_pool_size = 25
```

`max_client_conn` 是 pgbouncer 接受的客户端连接上限，`default_pool_size` 是每个库默认到后端的连接数。怎么验证生效：连上 pgbouncer 执行 `SHOW CONFIG;`，这两项取值与配置文件一致；再 `SHOW POOLS;` 看后端连接数是否被压在池大小附近。

### 容量怎么估：客户端连接与后端连接分开算

客户端连接数按应用实例数乘每实例连接池估算，上限给足余量；后端池大小不是越大越好，它决定数据库同时承受的连接数，要结合 `max_connections`、内存和业务并发定。经验口径是后端连接数控制在数据库能稳定承载的范围，而不是把应用并发直接透传成后端连接。粗略估算时，后端连接总数按数据库内存与进程数能稳定承载的上限留余量，应用侧并发靠排队和超时消化。池不够用时先看 `SHOW STATS` 里的等待情况，再决定调大 `default_pool_size`，不要一上来把后端池拉满。多个业务库共用一个 pgbouncer 时，按库分别设池大小，避免一个大库占光后端连接。

### transaction 模式下哪些会话状态会失效

这是踩坑最集中的地方。transaction 模式下事务结束连接就换人持有，以下三类状态不能跨事务保留：

- prepared statement：预编译语句绑定在后端连接上，连接归还后下一个事务拿到别的连接，语句不存在，报未定义错误。
- `SET` 会话级参数：设置只对当前后端连接生效，连接归还后被下一个使用者看到或覆盖，不能当会话配置用。
- `LISTEN`：订阅状态挂在连接上，连接归还后监听断开，`NOTIFY` 收不到。

应用如果依赖这三类行为，要么改用 session 模式，要么把状态改成事务内显式设置、用应用层维护预编译。补充一点：transaction 模式下 `SET` 即便在事务内设置，连接归还后也可能被下一个使用者覆盖，跨事务保留会话参数本身就不可靠；`LISTEN` 订阅状态挂在连接上，连接一换监听就断，需要长连接维持的通知场景应直接走 session 模式。配置改完在 admin 控制台执行 `RELOAD;` 让新配置生效，发 `SIGHUP` 等价；在线重启升级用 `pgbouncer -R`，它会保住已建立的连接。

### 观测与泄漏：SHOW POOLS、SHOW STATS 与 idle in transaction

日常观测两条命令：`SHOW POOLS` 看每个库的连接数、等待队列、空闲连接；`SHOW STATS` 看请求量、等待时间、复用次数。POOLS 里 cl_active 是已用客户端连接、cl_waiting 是排队等待的客户端，sv_active 是后端连接；STATS 里的平均等待时间能反映后端池是否长期不够用。后端连接长期不释放、客户端挂着事务不提交，就是连接泄漏。这类泄漏在数据库侧表现为 `idle in transaction` 状态：

```sql
SELECT pid, state, now() - xact_start AS xact_age, query
FROM pg_stat_activity
WHERE state = 'idle in transaction'
ORDER BY xact_age DESC;
```

按事务持续时间排序，找出长时间挂起事务的会话，先确认是应用忘记提交还是连接被借走没还。怎么验证生效：`SHOW POOLS` 里 cl_waiting 不为零说明后端池排队，对应到上面 SQL 里长事务会话；杀掉确认泄漏的会话后，池内空闲连接应逐步回收。

| 场景 | 建议模式 | 别这么用 |
| --- | --- | --- |
| Web 短事务、无会话状态 | transaction | 用 session 模式白白占住后端连接 |
| 依赖预编译语句或 LISTEN | session，或改造应用 | 在 transaction 模式下假设状态跨事务保留 |
| 单语句批量任务、无事务上下文 | statement 仅在确认无状态需求时 | 把 statement 模式当通用默认值 |
| 后端连接打满 | 先查等待队列与长事务 | 直接调高 max_connections 了事 |

### 本章要点

- 三种池模式的差别是归还时机：session 断开才还、transaction 事务结束还、statement 语句结束还，复用度依次升高
- 客户端连接上限与后端池大小分开估算，后端池大小决定数据库实际承受的并发连接数
- transaction 模式下 prepared statement、会话级 SET、LISTEN 都不能跨事务保留，这是最常见的隐性失效
- SHOW POOLS 看连接与排队，SHOW STATS 看复用与等待；idle in transaction 长事务是连接泄漏的主要来源
- 配置变更在 admin 控制台 `RELOAD;` 生效，`pgbouncer -R` 是在线重启；调池大小前先看等待队列，避免把应用并发直接透传给数据库
