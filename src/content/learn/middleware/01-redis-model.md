---
title: Redis 是什么：内存模型、数据结构与持久化
module: 入门篇
summary: 先讲清 Redis 凭什么快、五种类型底层是什么、RDB 与 AOF 各自保住什么，再动手装、压、验证淘汰策略。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「middleware」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

Redis 是一个把数据放在内存里的键值数据库，支持字符串、列表、哈希、集合、有序集合等多种结构，并且能把内存里的数据落盘、复制到别的机器。它解决的问题只有一个：把“读一次要走磁盘或走网络”的数据，挪到“读一次只走内存”的位置。没有缓存时应用到数据库走磁盘，每次约 1–10ms；有缓存时应用到 Redis 走内存，每次 0.1ms 以内。所以它不是数据库替代品，而是热数据的加速层，能接受机器重启丢一部分的数据才适合放进来。

### 与 Memcached、MySQL 的对照

| 对比 | Redis | Memcached | MySQL |
| --- | --- | --- | --- |
| 数据位置 | 内存（可落盘） | 纯内存 | 磁盘加缓冲池 |
| 数据结构 | 五基础加扩展 | 只有 KV | 表、索引、事务 |
| 执行模型 | 单线程执行命令，6.0 起网络 IO 多线程 | 多线程 | 多线程加连接池 |
| 持久化 | RDB / AOF | 无 | redo/undo |
| 典型角色 | 缓存、计数、排行榜、锁、队列 | 纯缓存 | 唯一数据源 |

对照看清定位：Memcached 只做纯缓存 KV，MySQL 是唯一数据源，Redis 介于两者之间，既有丰富结构又能落盘复制。

### 为什么快：四个真实原因

全内存：命令执行不碰磁盘，没有寻道与页读。单线程执行：无锁竞争、无上下文切换。IO 多路复用 epoll：一个线程同时盯上千个连接，谁有数据读谁。数据结构专为场景设计：ZSet 用跳表做范围查询，Hash 用渐进式 rehash 摊平滑扩容。

关键代价是单线程的另一面：一条慢命令会阻塞所有请求。KEYS 全库扫描、HGETALL 大哈希、DEL 大对象，都在单线程里做，几十万键就是秒级阻塞。SLOWLOG GET 里出现超过阈值的命令，就是线上卡顿的直接来源。6.0 的多线程只负责读 socket、解析协议、写回结果，命令执行仍然是单线程，阻塞问题没有消失。

### 五种类型的底层实现

| 类型 | 常用命令 | 小数据量编码 | 大数据量编码 | 典型场景 |
| --- | --- | --- | --- | --- |
| String | SET INCR GETSET | int / embstr | raw（SDS） | 缓存对象、计数器、锁 |
| List | LPUSH RPOP LRANGE | listpack | quicklist | 简单队列、最新 N 条 |
| Hash | HSET HGETALL | listpack | hashtable | 对象字段、购物车 |
| Set | SADD SINTER | intset / listpack | hashtable | 去重、共同好友、标签 |
| ZSet | ZADD ZRANGE ZRANK | listpack | skiplist + dict | 排行榜、延迟队列 |

ZSet 用跳表而不用红黑树：跳表实现简单、范围查询天然有序、并发与内存更友好，Redis 要的是按 score 范围取一段，跳表正好。扩展类型了解即可：Bitmap 按位存布尔做签到标记，HyperLogLog 基数估算做 UV，GEO 基于 ZSet 做地理位置，Stream 带消费组与 ack 做轻量 MQ，没场景不要硬用。

### 内存上限与淘汰策略

maxmemory 是内存上限，超过后按策略处理；maxmemory-policy 是达到上限时做什么。

| 策略 | 淘汰范围 | 淘汰依据 | 适用 |
| --- | --- | --- | --- |
| noeviction | 不淘汰 | 写入直接报错 | 不允许丢数据 |
| allkeys-lru | 所有键 | 最近最少使用 | 纯缓存最常用 |
| volatile-lru | 设过期时间的键 | 最近最少使用 | 缓存与持久数据混放 |
| allkeys-lfu | 所有键 | 访问频率最低 | 有明显热点差异 |
| allkeys-random | 所有键 | 随机 | 访问均匀 |
| volatile-ttl | 设过期的键 | 剩余寿命最短 | 过期时间有业务含义 |

两个真相：LRU 是近似 LRU，随机采样若干键挑最久未用的，不是全局链表；过期不是到期就删，惰性删除加定期采样，所以键过期了但内存没降是正常现象。

### 持久化：RDB 与 AOF 各自保住什么

| 方式 | 机制 | 能丢多少 | 代价 |
| --- | --- | --- | --- |
| RDB | fork 子进程加写时复制生成快照 | 两次快照之间全部写入 | fork 瞬间内存翻倍风险、快照期写放大 |
| AOF | 追加命令日志，可 everysec 刷盘 | 最多 1 秒 | 文件更大、重启重放慢 |
| 混合 | AOF 重写时 RDB 打底加增量命令 | 最多 1 秒 | 兼顾恢复速度与体积 |

appendfsync always 每条命令都 fsync，最强但性能掉一个量级；everysec 每秒 fsync，生产默认；no 交给操作系统，可能丢几十秒。fork 的隐藏成本：大内存实例 fork 时页表复制就可能停顿几百毫秒，开了透明大页会更糟，这就是大内存 Redis 定时卡一下的来源。

### 边界：哪些事它不该干

不适合做唯一数据源，除非业务接受丢数据；不适合单 key 存几百 MB，阻塞且迁移失败；不适合需要强事务与回滚，MULTI 只是命令排队，运行期出错不回滚；不适合复杂多表关联查询，那是 SQL 的活。认清边界，才不会把 Redis 用成被勉强的主库。

合格 Redis 使用与滥用的差别在定位、慢命令、淘汰策略与持久化：

- 合格：当热数据加速层，慢命令用 SCAN 分批，设 maxmemory 与匹配业务的淘汰策略，AOF 每秒刷盘，定期查大 key。
- 不合格：当主库用，KEYS 上生产，单 key 存大 JSON，不设内存上限，RDB 与 AOF 都关。

**底线：Redis 是加速层不是唯一数据源；单线程怕慢命令；淘汰策略匹配能否丢数据；持久化选 AOF 或混合，fork 成本计入评估；大 key 例行排查；敏感与强一致需求交给数据库。**

## 二、动手：装一个能看懂的 Redis

1. 安装并启动：

按发行版装服务，enable 自启后用 ping 验证连通。

```bash
# Rocky/Alma：dnf；Ubuntu：apt
sudo dnf install -y redis
sudo systemctl enable --now redis
redis-cli ping
# 预期：返回 PONG
redis-cli INFO server | head -8
```

2. 写关键配置：

只监听本机，对外必须配密码加防火墙；设内存上限、淘汰策略与 AOF 刷盘。

```conf
# /etc/redis/redis.conf
bind 127.0.0.1 ::1
protected-mode yes
requirepass 换成你的密码
maxmemory 512mb
maxmemory-policy allkeys-lru
appendonly yes
appendfsync everysec
```

3. 验证结构与编码：

用 OBJECT ENCODING 看元素多少时的底层编码转换，是理解底层最直接的办法。

```bash
redis-cli -a 密码 OBJECT ENCODING mylist
# 预期：元素少且短时为 listpack
redis-cli -a 密码 RPUSH mylist $(seq 1 200) >/dev/null
redis-cli -a 密码 OBJECT ENCODING mylist
# 预期：超过阈值后转为 quicklist
redis-cli -a 密码 MEMORY USAGE mylist
redis-cli -a 密码 --bigkeys
```

4. 压测并观察淘汰：

把内存调到小额度，按策略写满，观察 evicted_keys 增长与命中率变化。

```bash
redis-cli -a 密码 CONFIG SET maxmemory 50mb
redis-cli -a 密码 CONFIG SET maxmemory-policy allkeys-lru
redis-benchmark -h 127.0.0.1 -a 密码 -n 100000 -c 50 -t set,get -q
redis-cli -a 密码 INFO stats | grep -E "evicted_keys|keyspace_hits|keyspace_misses"
```

evicted_keys 开始增长，说明已触到 maxmemory 并按策略淘汰，这就是缓存命中率突然掉的现场。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 命中率低 | 淘汰过频、键设计太散或 TTL 太短 | INFO stats 的 hits/misses、evicted_keys |
| 内存涨但键数没涨 | 大 key、碎片或客户端缓冲 | --bigkeys、INFO memory 的碎片率 |
| 偶发卡顿 P99 尖刺 | 慢命令、fork 或 AOF 重写 | SLOWLOG GET、INFO persistence 的 fork 耗时 |
| 写入报 OOM command not allowed | 策略为 noeviction 且已满 | CONFIG GET maxmemory 相关项 |
| 从库数据比主库少一点 | 异步复制延迟 | INFO replication 的主从偏移差值 |
| 重启后数据少了 | 只有 RDB 且间隔长 | INFO persistence 与配置里的 save 行 |
| 某键读写明显拖慢全实例 | 单 key 过大或命令过重 | --bigkeys 与 SLOWLOG 定位大对象命令 |

## 四、五个坑

1. **把 Redis 当数据库**
   现象：主库一挂，没有落盘或从库，数据直接没。
   原因：把能丢部分的热数据放进了被当作唯一数据源的位置。
   怎么避免：唯一数据源留在数据库，Redis 只做加速层，必要时配从库与持久化。

2. **KEYS 全库扫描上生产**
   现象：一次扫描阻塞全实例，其余命令排队超时。
   原因：KEYS 在单线程里全库遍历，几十万键就是秒级阻塞。
   怎么避免：用 SCAN 分批遍历，生产禁止 KEYS。

3. **单 key 存大 JSON**
   现象：读写都要序列化几百 KB，还拖慢迁移与持久化。
   原因：大对象在单线程里整体读写与释放。
   怎么避免：按字段拆分哈希或分段，大对象不入缓存。

4. **maxmemory 不设**
   现象：内存吃满被系统 OOM Killer 干掉，比被 Redis 淘汰更惨。
   原因：没有上限，进程随增长吃到宿主内存耗尽。
   怎么避免：按实例规划设 maxmemory 与匹配业务的淘汰策略。

5. **AOF 与 RDB 都关**
   现象：重启即全丢，dump.rdb 还在时容易误判有备份。
   原因：持久化全部关闭，内存数据没有落盘依据。
   怎么避免：开 AOF everysec 或混合持久化，核对持久化状态。

## 五、检查清单

```text
[ ] maxmemory 与淘汰策略已设，且与业务能否丢数据一致
[ ] 只监听内网，配了密码，防火墙只放应用网段
[ ] appendonly 开启，appendfsync=everysec
[ ] 有 --bigkeys 的例行检查
[ ] SLOWLOG 阈值已调（如 10ms），并有监控
[ ] 从库、哨兵或集群至少有一种高可用形态
[ ] 知道 6.0 多线程只做网络 IO，命令执行仍单线程
[ ] 慢命令用 SCAN 分批，禁止 KEYS 上生产
[ ] 大内存实例评估 fork 停顿成本，关闭透明大页
[ ] 敏感强一致数据不放在 Redis，留数据库兜底
```
