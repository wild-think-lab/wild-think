---
title: Redis 是什么：内存模型、数据结构与持久化
module: 入门篇
summary: 先讲清 Redis 凭什么快、五种类型底层是什么、RDB 与 AOF 各自保住什么，再动手装、压、验证淘汰策略。
minutes: 55
---

## 一、先弄懂它是什么

**一句话定义**：Redis 是一个把数据放在内存里的键值数据库，支持字符串、列表、哈希、集合、有序集合等多种结构，并且能把内存里的数据落盘、复制到别的机器。

**它解决的问题只有一个**：把"读一次要走磁盘或走网络"的数据，挪到"读一次只走内存"的位置。

```
没有缓存：应用 → 数据库（磁盘）→ 每次 1~10ms
有缓存：  应用 → Redis（内存）→ 每次 0.1ms 以内
```

**所以它不是"数据库替代品"，是"热数据的加速层"**：能接受"机器重启时丢一部分"的数据才适合放进来。

### 与两个常见对照物的区别

| 对比 | Redis | Memcached | MySQL |
| --- | --- | --- | --- |
| 数据位置 | 内存（可落盘） | 纯内存 | 磁盘 + 缓冲池 |
| 数据结构 | 5 基础 + 扩展（Bitmap/HLL/GEO/Stream） | 只有 KV | 表/索引/事务 |
| 执行模型 | 单线程执行命令（6.0 起网络 IO 多线程） | 多线程 | 多线程 + 连接池 |
| 持久化 | RDB / AOF | 无 | redo/undo |
| 典型角色 | 缓存、计数、排行榜、分布式锁、队列 | 纯缓存 | 唯一数据源 |

### 为什么快：四个真实原因

```
① 全内存：命令执行不碰磁盘，没有寻道与页读
② 单线程执行：无锁竞争、无上下文切换、无并发调试地狱
③ IO 多路复用（epoll）：一个线程同时盯上千个连接，谁有数据读谁
④ 数据结构专为场景设计：ZSet 用跳表做范围查询，Hash 用渐进式 rehash 摊平滑扩容
```

**关键代价（这是单线程的另一面）**：一条慢命令会阻塞所有请求。

```
KEYS *           → 全库扫描，几十万键就是秒级阻塞
HGETALL big_hash → 一次返回几百 MB
DEL big_list     → 释放大对象内存，同样在单线程里做
```

**判据**：`SLOWLOG GET 10` 里出现超过 10ms 的命令，就是线上卡顿的直接来源。

**6.0 的"多线程"容易被误解**：多线程只负责读 socket、解析协议、写回结果；**命令执行仍然是单线程**，所以上面的阻塞问题并没有消失。

### 五种类型的底层实现

| 类型 | 常用命令 | 小数据量时 | 大数据量时 | 典型场景 |
| --- | --- | --- | --- | --- |
| String | `SET` `INCR` `GETSET` | int / embstr | raw（SDS） | 缓存对象、计数器、分布式锁 |
| List | `LPUSH` `RPOP` `LRANGE` | listpack | quicklist（多 listpack 串联） | 简单队列、最新 N 条 |
| Hash | `HSET` `HGETALL` | listpack | hashtable（渐进式 rehash） | 对象字段、购物车 |
| Set | `SADD` `SINTER` | intset / listpack | hashtable | 去重、共同好友、标签 |
| ZSet | `ZADD` `ZRANGE` `ZRANK` | listpack | skiplist + dict | 排行榜、延迟队列 |

**为什么 ZSet 用跳表而不用红黑树**：跳表实现简单、范围查询天然有序、并发/内存更友好；Redis 要的是"按 score 范围取一段"，跳表正好。

**扩展类型**（了解即可，别在没场景时硬用）：

```
Bitmap      按位存布尔，签到、活跃标记（1 亿用户约 12MB）
HyperLogLog 基数估算，误差 0.81%，UV 统计
GEO         基于 ZSet 的地理位置，附近的人
Stream      带消费组与 ack 的消息流，轻量 MQ
```

### 内存上限与淘汰策略

```
maxmemory          内存上限，超过后按策略处理
maxmemory-policy   达到上限时做什么
```

| 策略 | 淘汰范围 | 淘汰依据 | 适用 |
| --- | --- | --- | --- |
| `noeviction` | 不淘汰 | 写入直接报错 | 不允许丢数据的场景 |
| `allkeys-lru` | 所有键 | 最近最少使用 | 纯缓存（最常用） |
| `volatile-lru` | 设了过期时间的键 | 最近最少使用 | 缓存与持久数据混放 |
| `allkeys-lfu` | 所有键 | 访问频率最低 | 有明显热点差异 |
| `volatile-lfu` | 设过期的键 | 访问频率最低 | 同上，混合场景 |
| `allkeys-random` | 所有键 | 随机 | 访问均匀 |
| `volatile-random` | 设过期的键 | 随机 | 少见 |
| `volatile-ttl` | 设过期的键 | 剩余寿命最短 | 过期时间有业务含义 |

**两个必须知道的真相**：

```
① LRU 是"近似 LRU"：随机采样 5 个键挑最久未用的，不是全局链表
② 过期不是到期就删：惰性删除（访问时才查）+ 定期采样（每 100ms 抽 20 个，若过期比例 >25% 继续抽）
   → 所以"键过期了但内存没降"是正常现象
```

### 持久化：RDB 与 AOF 各自保住什么

| 方式 | 机制 | 能丢多少 | 代价 |
| --- | --- | --- | --- |
| RDB | `fork` 子进程 + 写时复制（COW）生成快照 | 两次快照之间的全部写入 | fork 瞬间内存翻倍风险、快照期间写放大 |
| AOF | 追加命令日志，可 `everysec` 刷盘 | 最多 1 秒 | 文件更大、重启重放慢 |
| 混合（推荐） | AOF 重写时以 RDB 格式打底 + 增量命令 | 最多 1 秒 | 兼顾恢复速度与体积 |

```
appendfsync always    每条命令都 fsync → 最强，性能掉一个量级
appendfsync everysec  每秒 fsync → 生产默认
appendfsync no        交给操作系统 → 可能丢几十秒
```

**fork 的隐藏成本**：内存 30GB 的实例 fork 时，页表复制就可能停顿几百毫秒；开了 THP（透明大页）会更糟。**这就是"大内存 Redis 定时卡一下"的来源**。

### 边界（哪些事它不该干）

```
不适合：唯一数据源（除非业务接受丢数据）
不适合：单 key 存几百 MB（阻塞 + 迁移失败）
不适合：需要强事务与回滚（MULTI 只是命令排队，运行期出错不回滚）
不适合：复杂多表关联查询（那是 SQL 的活）
```

## 二、动手：装一个能看懂的 Redis

```bash
# Rocky/Alma：dnf；Ubuntu：apt
sudo dnf install -y redis
sudo systemctl enable --now redis
redis-cli ping            # PONG
redis-cli INFO server | head -8
```

关键配置（`/etc/redis/redis.conf` 或 `/etc/redis.conf`）：

```conf
bind 127.0.0.1 ::1        # 只监听本机；对外必须配密码 + 防火墙
protected-mode yes
requirepass 换成你的密码
maxmemory 512mb
maxmemory-policy allkeys-lru
appendonly yes
appendfsync everysec
```

验证结构与编码（这是理解底层最直接的办法）：

```bash
redis-cli -a 密码 OBJECT ENCODING mylist     # listpack（元素少且短）
redis-cli -a 密码 RPUSH mylist $(seq 1 200) >/dev/null
redis-cli -a 密码 OBJECT ENCODING mylist     # quicklist（超过阈值后转换）
redis-cli -a 密码 MEMORY USAGE mylist
redis-cli -a 密码 --bigkeys                  # 找出大 key
```

压测与淘汰观察：

```bash
redis-cli -a 密码 CONFIG SET maxmemory 50mb
redis-cli -a 密码 CONFIG SET maxmemory-policy allkeys-lru
redis-cli -a 密码 --scan | head -1000 | xargs -r -n1 redis-cli -a 密码 DEL >/dev/null

redis-benchmark -h 127.0.0.1 -a 密码 -n 100000 -c 50 -t set,get -q
redis-cli -a 密码 INFO stats | grep -E "evicted_keys|keyspace_hits|keyspace_misses"
```

`evicted_keys` 开始增长，说明已经触到 `maxmemory` 并按策略淘汰——**这就是"缓存命中率突然掉"的现场**。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 命中率低 | 淘汰过频 / 键设计太散 / TTL 太短 | `INFO stats` 的 hits/misses、`evicted_keys` |
| 内存涨但键数没涨 | 大 key / 碎片 / 客户端缓冲 | `--bigkeys`、`INFO memory` 的 `mem_fragmentation_ratio` |
| 偶发卡顿（P99 尖刺） | 慢命令 / fork / AOF 重写 | `SLOWLOG GET`、`INFO persistence` 的 `latest_fork_usec` |
| 写入报 `OOM command not allowed` | 策略为 `noeviction` 且已满 | `CONFIG GET maxmemory*` |
| 从库数据比主库"少一点" | 异步复制延迟 | `INFO replication` 的 `master_repl_offset` 差值 |
| 重启后数据少了 | 只有 RDB 且间隔长 | `INFO persistence` 与配置里的 `save` 行 |

## 四、五个坑

1. **把 Redis 当数据库**：主库一挂，没有落盘或从库，数据直接没。
2. **`KEYS *` 上生产**：一次扫描阻塞全实例，用 `SCAN` 分批。
3. **单 key 存大 JSON**：读写都要序列化几百 KB，还拖慢迁移与持久化。
4. **`maxmemory` 不设**：内存吃满被系统 OOM Killer 干掉，比被 Redis 淘汰更惨。
5. **AOF 与 RDB 都关**：重启即全丢，且 `dump.rdb` 还在时容易误判"有备份"。

## 五、检查清单

```
[ ] maxmemory 与淘汰策略已设，且与业务"能否丢数据"一致
[ ] 只监听内网，配了密码，防火墙只放应用网段
[ ] appendonly 开启，appendfsync=everysec
[ ] 有 --bigkeys 的例行检查（每周）
[ ] SLOWLOG 阈值已调（如 10ms），并有监控
[ ] 从库/哨兵/集群至少有一种高可用形态
```
