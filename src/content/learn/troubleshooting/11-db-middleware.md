---
title: 第 11 章 · 数据库与中间件慢在哪：连接、语句、存储三层拆
module: 进阶篇
summary: 数据库慢从来不是一个原因，这一章把"连接层 / 语句层 / 存储层"拆开，每一层给出可验证的判据。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「troubleshooting」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

类比餐厅排队：客人在门口等位（连接层），下单后后厨做菜慢（语句层），仓库缺货或搬运慢（存储层）。这一章把数据库与中间件的慢拆成连接层、语句层、存储层，每一层给命令与判据；应用侧线程栈与连接池在应用排错那一章，这里不展开。

```
连接层：连接是否被占满、等待建立连接
语句层：单条 SQL 慢、锁等待、执行计划差
存储层：磁盘 IO、持久化阻塞、副本同步延迟
中间件：Kafka 积压、Redis 延迟与阻塞
```

先判断慢在哪一层，再深入该层；不要一上来就调大连接池或加机器。

### 连接层：连接池耗尽

连接被慢查询、长事务占住不释放，新请求排队等待连接。判据：应用侧等待连接的线程多，数据库侧活跃连接数接近上限。

### 语句层：慢查询与锁等待

```
慢查询：缺索引、回表、扫描行数过大
锁等待：行锁/表锁被长事务持有，后续语句排队
执行计划：type 为 ALL 是全表扫描，重点看 key、rows、Extra
```

### 存储层：IO 与持久化阻塞

磁盘 IO 打满、刷盘阻塞、副本同步延迟都会让语句变慢；Redis 的 RDB/AOF 持久化在 fork 与写盘期间可能阻塞主线程。

### Kafka 消费积压

消费 TPS 低于生产 TPS，lag 持续上涨；先区分是单条处理慢、分区不足还是下游阻塞。Kafka 分区、副本与顺序在中间件深入那一章，这里只讲积压定位。

### Redis 延迟与持久化阻塞

```
延迟高：大 key、热 key、慢命令、阻塞式操作
持久化阻塞：fork RDB、AOF 重写期间主线程被卡住
```

一套合格的 DB/中间件排障与一套不合格的，差别在分层定位、命令取证、先证伪再深入：

- 合格：先分层再深入，每层有命令输出，慢查询看执行计划，积压按消费 TPS 定位。
- 不合格：上来就加连接池或加机器，锁等待与慢查询混为一谈，Redis 延迟不查持久化。

**底线：先分层再深入；连接看占用，语句看执行计划与锁，存储看 IO；积压先看消费 TPS；阻塞先查持久化与大 key。**

## 二、动手：逐层取证据

1. 连接层：查看数据库当前连接与活跃会话：

```
$ mysql -uroot -e "SELECT id,user,host,time,state FROM information_schema.processlist;"
Id   User    Host      Time  State
101  app     10.0.2.15 180   Sleep
102  app     10.0.2.15 42    Waiting for table metadata lock
103  app     10.0.2.16 11    Sending data
```

预期：Sleep 长时间占用连接、State 处于锁等待的会话逐个标出；活跃连接接近 `max_connections` 即连接层瓶颈，先找占住连接的长事务。

2. 语句层：看慢查询与锁等待，核对执行计划：

```
$ mysql -e "SHOW ENGINE INNODB STATUS\G" | grep -A5 "TRANSACTIONS"
---TRANSACTION 128749, ACTIVE 38 sec
mysql tables in use 1, locked 1
LOCK WAIT 2 lock(s)
```

```
$ mysql -e "EXPLAIN SELECT * FROM orders WHERE user_id=88;"
id  select_type  type  key  rows  Extra
1   SIMPLE       ALL   NULL  120000  Using where
```

预期：`type=ALL`、rows 十万级是全表扫描，缺索引；锁等待段能看到持锁事务与等待事务，先处理长事务再看语句。

3. Redis：查延迟、大 key 与持久化阻塞：

```
$ redis-cli --latency -h 127.0.0.1 -p 6379
min=1, max=12, avg=3.45 (1000 samples)

$ redis-cli INFO persistence | grep -E "loading|rdb_bgsave_in_progress|aof_rewrite_in_progress"
loading:0
rdb_bgsave_in_progress:1
aof_rewrite_in_progress:0
```

预期：延迟均值持续偏高先查慢命令与大 key；`bgsave`/`aof_rewrite` 进行中且主线程卡顿，是持久化阻塞信号；再用 `--bigkeys` 扫描大 key。

4. Kafka：定位消费积压是消费慢还是分区不足：

```
$ kafka-consumer-groups.sh --bootstrap-server localhost:9092 --describe --group order-consumer | awk 'NR>1 {print $1,$5,$6}'
orders 1600 1420
orders 1600 1388
orders 1600 1501
```

预期：各分区 LAG 对照消费 TPS；lag 持续上涨先看单条处理耗时与下游阻塞，分区不足再评估扩分区。

**演练要求**：连接占用与会话状态核对过；慢查询有执行计划；锁等待定位到持锁事务；Redis 延迟与持久化状态查过；Kafka lag 按消费 TPS 判断；先分层再深入。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 新请求拿不到数据库连接 | 连接被长事务/慢查询占满 | PROCESSLIST 活跃连接与 Sleep 时长 |
| 语句长时间卡在锁等待 | 长事务持有行锁/表锁 | INNODB STATUS 持锁与等待事务 |
| 查询扫描行数巨大 | 缺索引或回表 | EXPLAIN 的 type、key、rows、Extra |
| Redis 延迟周期性升高 | 持久化 fork/重写阻塞主线程 | INFO persistence 与 bgsave/aof 状态 |
| Redis 偶发卡顿 | 大 key 或慢命令 | --bigkeys 与 SLOWLOG GET |
| Kafka lag 持续上涨 | 消费 TPS 低于生产 TPS | 单条处理耗时、下游阻塞、分区数 |
| 副本同步延迟大 | 存储 IO 或网络瓶颈 | 副本延迟指标与磁盘水位 |
| 磁盘 IO 打满 | 日志/临时表/刷盘集中 | iostat 与 IO 等待占比 |

## 四、五个坑

1. **连接慢就调大连接池**
   现象：连接池调大后数据库更慢。
   原因：瓶颈在慢查询与长事务，加连接只是排队更多请求。
   怎么避免：先看占住连接的语句与事务，释放后再评估池大小。

2. **锁等待与慢查询混为一谈**
   现象：把等锁的语句当成 SQL 本身慢去优化索引。
   原因：语句在排队等锁，并非执行计划差。
   怎么避免：先看 State 与 INNODB STATUS，区分等锁与真慢。

3. **Redis 卡顿只查网络**
   现象：延迟高，怀疑网络，忽略持久化阻塞。
   原因：fork RDB、AOF 重写会卡住主线程。
   怎么避免：先看 INFO persistence 与慢日志，再查网络。

4. **Kafka 积压就扩分区**
   现象：扩分区后 lag 依旧。
   原因：根因是单条处理慢或下游阻塞，不是并行度不足。
   怎么避免：先看消费 TPS 与下游耗时，分区不足再扩。

5. **不看执行计划就加索引**
   现象：加了索引仍慢，或索引无效。
   原因：没看 type/rows/Extra，可能是回表或函数包裹列。
   怎么避免：先 EXPLAIN 定位扫描方式，再决定索引与改写。

## 五、检查清单

```
[ ] 先分连接/语句/存储/中间件层，再深入
[ ] PROCESSLIST 标出长 Sleep 与锁等待会话
[ ] 慢查询有 EXPLAIN，type/key/rows/Extra 已读
[ ] 锁等待定位到持锁事务并优先处理
[ ] Redis 延迟对照 INFO persistence 与慢日志
[ ] 大 key 与热 key 已扫描
[ ] Kafka lag 对照消费 TPS 与下游耗时
[ ] 副本延迟与磁盘水位有监控
[ ] 不盲目调大连接池或加机器
[ ] 每层结论有命令输出作为依据
```
