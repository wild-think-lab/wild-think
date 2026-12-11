---
title: 第 7 章 · 复制与高可用：主从、延迟与切换
module: 熟练篇
summary: 讲清主从搭建步骤与复制状态关键列，归纳延迟三类来源，理解读写分离与强制走主库的场景。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **MySQL 8.0+**：已按 [第 1 章](/wild-think/learn/mysql/01-what-is-a-database/) 装好，`mysql -uroot -p -e "SELECT VERSION();"` 有输出
- **库表**：已建 `shop` 库（第 1、2 章）
- **权限**：能建库建表（root 或有 DDL 权限的账号）

**还没装？两条路**：

- **路线 A（裸机）**：`sudo dnf install -y mysql-server` 或 `sudo apt install -y mysql-server`，然后 `systemctl enable --now mysqld`。
- **路线 B（Docker）**：`docker run -d --name mysql8 -e MYSQL_ROOT_PASSWORD=*** -p 3306:3306 mysql:8.0`，再用 `docker exec -it mysql8 mysql -uroot -p` 进入。

> 两种方式 SQL 完全一样，只是"怎么进到客户端"不同。

## 一、先弄懂它是什么

想象复印店：主库是那份原稿，从库是几份复印件，原稿每改一笔，复印件都要跟着描一遍才一致。MySQL 主从复制就是主库把变更写进自己的变更日志，从库连上去拉取日志、按顺序重放，从而得到一份持续更新的数据副本；读流量可以分摊到从库，但副本追上主库需要时间，延迟是常态而不是故障。复制由主库写 binlog、从库 IO 线程拉取落地成 relay log、从库 SQL 线程回放三步组成；它解决读扩展和冗余备份，但不保证从库与主库实时一致。本章讲搭建、延迟来源与读写分离；备份恢复演练在备份章节，自动切换与脑裂防护在高可用章节。

### 复制链路三步

binlog 是主库记录每次数据变更的日志，复制的源头，格式常见为 ROW。relay log 是从库 IO 线程拉回的 binlog 先落地成中继日志，SQL 线程再回放它。回放是从库把 relay log 里的变更按顺序重新执行一遍，追上主库进度。IO 线程负责拉 binlog，SQL 线程负责回放，两个线程都正常运行才算链路通。

### server-id、GTID 与复制位点

server-id 是实例唯一编号，主从之间必须不同，复制靠它识别节点。GTID 是全局事务 ID，每个事务在集群内有唯一编号，从库按编号自动定位位点。复制位点是 binlog 文件名加偏移量标记回放进度；GTID 模式下用事务编号代替。GTID 模式下不用手工记 file 加 pos，从库连上主库后用 SOURCE_AUTO_POSITION=1 自动补齐缺失事务。

### 异步与半同步复制

异步复制是主库提交后不等从库确认就返回，主库宕机可能丢最后一段未传的日志。半同步复制是至少一个从库确认收到 binlog 主库才返回，超时后退化为异步。两者取舍在数据安全与写入延迟之间：异步性能好但有丢段风险，半同步更稳但受从库确认与网络影响。

### 复制状态关键列

启动后看状态，四个关键列决定链路是否正常。Replica_IO_Running 与 Replica_SQL_Running 均为 Yes 才算链路通；Seconds_Behind_Source 是延迟秒数；Last_Error 有内容先看报错行与对应位点。IO 线程停在 Connecting 多为网络或账号问题，SQL 线程停多为回放冲突。

### 延迟三类主要来源

一是大事务与长 DDL：主库一条更新百万行或改表结构，从库只能等整条事务回放完，延迟集中出现。二是回放线程粒度：老版本 SQL 线程单线程串行重放，主库并发写入在从库排队，开并行复制能缓解，但按组提交粒度并行，跨组事务仍串行。三是从库自身慢查询与锁：从库跑报表、长查询占 CPU 或 IO 或持锁，回放线程被挤在后面。网络与 IO 抖动是补充来源。

### 读写分离与强制走主库

读写分离是写走主库、读分摊到从库的部署方式，要接受副本延迟。常见两种做法：应用侧多数据源，代码里维护两个数据源，查走从库、写走主库；或中间件代理层按语句类型路由。延迟期间从库是旧数据，写后立即读、资金核对、刚下单要看订单这类场景必须强制走主库。

### 从库只读与结构一致边界

从库应开 read_only 与 super_read_only，防止有人直连从库改数据导致分叉。主从表结构与过滤规则要严格一致：主库有的库表从库没有，回放到对应语句直接停止。read_only 不影响复制线程回放，但超级用户仍需 super_read_only 进一步限制。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| binlog | 主库记录变更的日志，复制源头 |
| relay log | 从库拉回的中继日志，SQL 线程回放它 |
| 回放 | 从库按顺序重放变更追上主库 |
| server-id | 实例唯一编号，主从必须不同 |
| GTID | 全局事务 ID，按编号自动定位位点 |
| 异步复制 | 主库提交不等从库确认即返回 |
| 半同步复制 | 至少一从库确认收到才返回，超时退化 |
| 读写分离 | 写走主库、读分摊从库，接受延迟 |
| 复制位点 | binlog 文件名加偏移，GTID 用事务编号 |
| 脑裂 | 两节点都被当主库接受写入，数据分叉 |

合格复制架构与忽视延迟的差别在链路状态、延迟判读、结构一致、读写边界、从库只读：

- 合格：两线程都 Yes，延迟结合 relay 空间与位点判断，主从结构过滤一致，写后读与资金查询走主库，从库开只读。
- 不合格：只信延迟秒数，结构过滤不一致，所有读压从库不管延迟，从库跑大报表不限流，复制账号授权过宽。

**底线：复制分 binlog、IO 拉取、SQL 回放三步；两线程都 Yes 链路才通；延迟看大事务、回放粒度、从库负载三类来源；并行复制缓解回放排队；写后立即读与资金核对强制走主库；从库开只读，结构与过滤规则两边一致。**

## 二、动手：搭一套主从并读懂复制状态

1. 确认版本、编号与网络互通：

```sql
SELECT @@server_id, @@log_bin, @@gtid_mode;
-- 预期：主库 server_id 为 1，log_bin 为 ON，gtid_mode 为 ON
```

2. 主库创建复制账号并写配置：

```sql
CREATE USER 'repl'@'192.0.2.11' IDENTIFIED BY 'repl-pass-001';
GRANT REPLICATION SLAVE ON *.* TO 'repl'@'192.0.2.11';
-- 预期：账号创建成功，SHOW GRANTS 能看到 REPLICATION SLAVE 权限
```

```ini
server_id = 1
log_bin = /var/lib/mysql/binlog
gtid_mode = ON
enforce_gtid_consistency = ON
binlog_format = ROW
```

3. 从库指向主库并启动复制：

```sql
CHANGE REPLICATION SOURCE TO
  SOURCE_HOST='192.0.2.10',
  SOURCE_USER='repl',
  SOURCE_PASSWORD='repl-pass-001',
  SOURCE_AUTO_POSITION=1;
START REPLICA;
-- 预期：语句执行成功；旧版本写法是 CHANGE MASTER TO 加 START SLAVE
```

4. 读复制状态关键列：

```sql
SHOW REPLICA STATUS\G
-- 预期：两线程均为 Yes，Seconds_Behind_Source 为 0 或很小，Last_Error 为空
```

5. 观察延迟并判断来源：

```ini
replica_parallel_workers = 8
replica_parallel_type = LOGICAL_CLOCK
```

```sql
SHOW REPLICA STATUS\G
-- 预期：看 Seconds_Behind_Source 与 Relay_Log_Space；relay 持续增长说明回放跟不上
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| IO 线程是 Connecting | 网络不通、账号密码错，或主库 binlog 被清理 | repl 账号从从库试连主库，核对 Last_IO_Error |
| SQL 线程是 No | 回放冲突：主键重复、表不存在、结构不一致 | 看 Last_SQL_Error 与位点，逐表核对结构 |
| 延迟持续几百秒 | 大事务、回放单线程，或从库被查询挤占 | 看 Relay_Log_Space 与从库 CPU/IO，核对并行参数 |
| 延迟只在业务高峰出现 | 并行复制没开或并行度不够 | 检查 replica_parallel_workers 与 type |
| 刚写完主库从库读到旧值 | 读写分离命中延迟中的从库 | 该场景强制走主库，或读前核对回放位点 |
| 从库被业务写入后数据分叉 | read_only 没开，有人直连从库改数据 | 核对 read_only 与 super_read_only |
| 回放停止报表不存在 | 主从表结构或过滤规则不一致 | 逐表核对库表与 replicate 过滤规则 |

## 四、五个坑

1. **只看延迟秒数为 0 就认为没延迟**
   现象：秒数临时归零，relay log 却还在积压。
   原因：新版本语义下秒数可能临时归零，单看一列不准。
   怎么避免：同时看 Relay_Log_Space、回放位点与主库写入量。

2. **主从表结构或过滤规则不一致**
   现象：回放到对应语句直接停止。
   原因：主库有的库表从库没有，过滤规则两边不一致。
   怎么避免：搭建后逐表核对结构，过滤规则两边严格一致。

3. **把所有读都压到从库不管延迟**
   现象：延迟期间读到旧数据，下单后看不到订单、余额对不上。
   原因：未区分写后读与普通列表读。
   怎么避免：写后立即读和资金查询走主库，普通列表读才分摊从库。

4. **在从库上跑大报表不做限流**
   现象：报表占满资源，回放线程被挤住，延迟越拉越大。
   原因：分析型查询和回放抢从库资源。
   怎么避免：报表走独立只读实例或离线链路，不和回放抢资源。

5. **复制账号授权范围过宽**
   现象：repl 账号可用任意地址连接，密码留在命令行历史。
   原因：授权用百分号通配，密码未走配置或密钥管理。
   怎么避免：按来源网段限定到从库地址，密码用配置文件或密钥管理存放。

## 五、检查清单

```
[ ] 能说出复制三步：主库写 binlog、从库 IO 拉取、SQL 线程回放
[ ] 会配置 server_id、log_bin、gtid_mode、binlog_format 等主库参数
[ ] 能用 CHANGE REPLICATION SOURCE TO 指向主库并 START REPLICA
[ ] 会读 IO 线程、SQL 线程、延迟秒数、Last_Error 关键列
[ ] 能归纳延迟三类主要来源，说出并行复制缓解哪一类
[ ] 知道读写分离两种做法，以及哪些场景必须强制走主库
[ ] 会核对从库 read_only、表结构与过滤规则是否一致
[ ] 能区分异步与半同步复制的取舍和退化条件
[ ] 知道 GTID 自动定位位点，非 GTID 部署用文件名加偏移量
[ ] 有两台练习实例，敢反复停启复制对照状态列变化
```
