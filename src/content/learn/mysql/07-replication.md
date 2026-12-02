---
title: 第 7 章 · 复制与高可用：主从、延迟与切换
module: 熟练篇
summary: 讲清主从搭建步骤与复制状态关键列，归纳延迟三类来源，理解读写分离与强制走主库的场景。
minutes: 50
---

## 一、先弄懂它是什么

想象复印店：主库是那份原稿，从库是几份复印件，原稿每改一笔，复印件都要跟着描一遍才一致。MySQL 主从复制就是主库把变更写进自己的变更日志，从库连上去拉取日志、按顺序重放，从而得到一份持续更新的数据副本；读流量可以分摊到从库，但副本追上主库需要时间，延迟是常态而不是故障。

一句话定义：复制由主库写 binlog、从库 IO 线程拉取落地成 relay log、从库 SQL 线程回放三步组成；它解决读扩展和冗余备份，但不保证从库与主库实时一致。本章讲搭建、延迟来源与读写分离，自动切换与脑裂防护在第 11 章展开。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| binlog | 主库记录每次数据变更的日志，复制的源头，格式常见为 ROW |
| relay log | 从库 IO 线程拉回的 binlog 先落地成中继日志，SQL 线程再回放它 |
| 回放 | 从库把 relay log 里的变更按顺序重新执行一遍，追上主库进度 |
| server-id | 实例唯一编号，主从之间必须不同，复制靠它识别节点 |
| GTID | 全局事务 ID，每个事务在集群内有唯一编号，从库按编号自动定位位点 |
| 异步复制 | 主库提交后不等从库确认就返回，主库宕机可能丢最后一段未传的日志 |
| 半同步复制 | 至少一个从库确认收到 binlog 主库才返回，超时后退化为异步 |
| 读写分离 | 写走主库、读分摊到从库的部署方式，要接受副本延迟 |
| 复制位点 | binlog 文件名加偏移量标记回放进度；GTID 模式下用事务编号代替 |
| 脑裂 | 两个节点都被当成主库接受写入，导致数据分叉，详见第 11 章 |

正文再补一句：**GTID** 模式下不用手工记 file 加 pos，从库连上主库后用 `SOURCE_AUTO_POSITION=1` 自动补齐缺失的事务；旧版本语法是 `CHANGE MASTER TO` 加 `START SLAVE`，作用相同。

## 二、动手：搭一套主从并读懂复制状态

**Step 1｜确认前提：版本、编号与网络互通**

主库用 `192.0.2.10`，从库用 `192.0.2.11`，先核对两边编号不冲突、主库已开 binlog。

```sql
SELECT @@server_id, @@log_bin, @@gtid_mode;
-- 预期：主库 server_id 为 1，log_bin 为 ON，gtid_mode 为 ON（或与当前部署一致）
```

编号相同会让复制混乱，网络不通则 IO 线程一直连不上；先在从库上用复制账号试连主库端口，通了再往下配。

**Step 2｜主库创建复制账号并写配置**

复制账号只需要复制权限，按从库来源网段授权，不放宽到所有地址。

```sql
CREATE USER 'repl'@'192.0.2.11' IDENTIFIED BY 'repl-pass-001';
GRANT REPLICATION SLAVE ON *.* TO 'repl'@'192.0.2.11';
-- 预期：账号创建成功，SHOW GRANTS 能看到 REPLICATION SLAVE 权限
```

主库配置文件需要这几项（改完重启或按参数范围生效）：

```ini
server_id = 1
log_bin = /var/lib/mysql/binlog
gtid_mode = ON
enforce_gtid_consistency = ON
binlog_format = ROW
```

`binlog_format = ROW` 记录行级前后镜像，回放结果最确定；`enforce_gtid_consistency` 保证语句在 GTID 模式下可被安全复制。

**Step 3｜从库指向主库并启动复制**

从库保存主库连接信息，再启动复制线程。

```sql
CHANGE REPLICATION SOURCE TO
  SOURCE_HOST='192.0.2.10',
  SOURCE_USER='repl',
  SOURCE_PASSWORD='repl-pass-001',
  SOURCE_AUTO_POSITION=1;
START REPLICA;
-- 预期：语句执行成功；旧版本写法是 CHANGE MASTER TO 加 START SLAVE
```

`SOURCE_AUTO_POSITION=1` 表示用 GTID 自动定位位点；如果是非 GTID 部署，这里要换成文件名与偏移量。提示账号或主机错误，回到 Step 2 核对授权网段与密码。

**Step 4｜读复制状态的关键列**

启动后立刻看状态，四个关键列决定链路是否正常。

```sql
SHOW REPLICA STATUS\G
-- 预期：Replica_IO_Running 与 Replica_SQL_Running 均为 Yes，Seconds_Behind_Source 为 0 或很小，Last_Error 为空
```

IO 线程负责拉 binlog，SQL 线程负责回放，两个都是 Yes 才算链路通；`Last_Error` 有内容先看报错行与对应的位点。IO 线程停在 Connecting 多为网络或账号问题，SQL 线程停多为回放冲突。

**Step 5｜观察延迟并判断来源**

在主库造一批写入，观察从库的延迟秒数与 relay 积压，对照下面三类来源定位。

```sql
SHOW REPLICA STATUS\G
-- 预期：看 Seconds_Behind_Source 与 Relay_Log_Space；relay 持续增长说明回放跟不上
```

并行复制参数写在从库配置里：

```ini
replica_parallel_workers = 8
replica_parallel_type = LOGICAL_CLOCK
```

延迟的三类主要来源：一是**大事务与长 DDL**，主库一条更新百万行或改表结构，从库只能等整条事务回放完，延迟集中出现；二是**回放线程粒度**，老版本 SQL 线程单线程串行重放，主库并发写入在从库排队，开并行复制能缓解，但按组提交粒度并行，跨组事务仍串行；三是**从库自身慢查询与锁**，从库跑报表、长查询占 CPU/IO 或持锁，回放线程被挤在后面。第四类是网络与 IO 抖动，IO 线程拉取或 relay 写盘变慢，属于补充来源。

**读写分离怎么落**：写走主库、读分摊从库，常见两种做法——应用侧多数据源（代码里维护两个数据源，查走从库、写走主库），或中间件代理层按语句类型路由。延迟期间从库是旧数据，写后立即读、资金核对、刚下单要看订单这类场景必须强制走主库。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Replica_IO_Running 是 Connecting | 网络不通、账号密码错，或主库 binlog 被清理 | 用 repl 账号从从库 `mysql -h 192.0.2.10` 试连，核对 Last_IO_Error |
| Replica_SQL_Running 是 No | 回放冲突：主键重复、表不存在、主从结构不一致 | 看 Last_SQL_Error 与位点，逐表核对主从结构 |
| Seconds_Behind_Source 持续几百秒 | 大事务、回放单线程，或从库被查询挤占 | 看 Relay_Log_Space 与从库 CPU/IO，核对并行复制参数 |
| 延迟只在业务高峰出现 | 并行复制没开，或并行度不够 | 检查 replica_parallel_workers 与 replica_parallel_type |
| 刚写完主库，从库读到旧值 | 读写分离命中了延迟中的从库 | 该场景强制走主库，或读前核对回放位点 |
| 从库被业务写入后数据分叉 | read_only 没开，有人直连从库改数据 | `SELECT @@read_only, @@super_read_only;` 核对 |

## 四、五个坑

1. **只看延迟秒数为 0 就认为没延迟**：新版本语义下秒数可能临时归零，relay log 却还在积压；判断要同时看 Relay_Log_Space、回放位点与主库写入量，不能只信一个秒数列。
2. **主从表结构或过滤规则不一致**：主库有的库表从库没有，回放到对应语句直接停止；搭建后逐表核对结构，`replicate-do-db` 一类过滤规则两边要严格一致。
3. **把所有读都压到从库、不管延迟**：延迟期间读到旧数据，下单后看不到订单、余额对不上。写后立即读和资金查询必须走主库，普通列表读才分摊到从库。
4. **在从库上跑大报表不做限流**：报表占满从库资源，回放线程被挤住，延迟越拉越大。分析型查询走独立只读实例或离线链路，不要和回放抢资源。
5. **复制账号授权范围过宽**：`repl` 账号按来源网段限定到从库地址，不要用 `%`；密码避免直接留在命令行历史里，生产用配置文件或密钥管理方式存放。

## 五、检查清单

```text
[ ] 能说出复制三步：主库写 binlog、从库 IO 拉取、SQL 线程回放
[ ] 会配置 server_id、log_bin、gtid_mode、binlog_format 等主库参数
[ ] 能用 CHANGE REPLICATION SOURCE TO 指向主库并 START REPLICA
[ ] 会读 Replica_IO_Running、Replica_SQL_Running、Seconds_Behind_Source、Last_Error
[ ] 能归纳延迟三类主要来源，并说出并行复制缓解的是哪一类
[ ] 知道读写分离的两种做法，以及哪些场景必须强制走主库
[ ] 会核对从库 read_only、表结构与过滤规则是否一致
[ ] 有自己的两台练习实例（或单机多实例），敢反复停启复制对照状态列变化
```
