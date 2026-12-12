---
title: Redis 是什么：内存模型、数据结构与持久化（手把手）
module: 入门篇
summary: 从"缓存一加，接口从 800ms 掉到 20ms，但重启后数据全没了"讲起，先讲清 Redis 凭什么快、五种类型的底层编码、RDB 与 AOF 各自保住什么，再动手按你的发行版装起来、用 redis-cli 实测五种类型、亲手制造一次"重启丢数据"并用 AOF 救回来、最后验证淘汰策略。
minutes: 140
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**，先看这张表决定你走哪条路：

| 系统 | 推荐装法 | 装完版本 | 备注 |
| --- | --- | --- | --- |
| Rocky 9 / Alma 9 | `dnf install redis` | 6.2 | 开箱可用 |
| Rocky 8 / Alma 8 | `dnf module enable redis:6` → `dnf install redis` | 6.x | 必须先 enable 模块 |
| CentOS 7 | `yum install epel-release` → `yum install redis` | **3.2（太老）** | 缺 `ACL`、部分命令；建议改用二进制或 Docker |
| Ubuntu 22.04 | `apt install redis-server` | 6.0 | 开机自启由 systemd 管 |
| Ubuntu 24.04 | `apt install redis-server` | 7.x | 推荐 |
| Debian 12 | `apt install redis-server` | 7.x | 推荐 |
| 任意系统 + 有 Docker | `docker run -d --name redis -p 6379:6379 redis:7-alpine` | 7.x | **最省事，版本统一** |

**没有 Docker 也能做完全部实验**——本页每条命令都给原生装法。Docker 只是"省掉版本差异"的可选项。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 2GB 内存以上 | Redis 本身 10MB 级别，实验够用 |
| root 或 sudo | 安装与改配置 |
| `redis-cli` | 随包安装 |

### 第 0 步：先确认系统与包管理器

```bash
cat /etc/os-release | head -3
command -v dnf yum apt 2>/dev/null
# 预期：打印发行版名称；并列出你机器上真实存在的包管理器（通常只有一个）
```

## 一、先弄懂：为什么快，以及"快"的代价

### 三个原因

| 原因 | 说明 |
| --- | --- |
| 数据在内存 | 内存随机读比磁盘快几个数量级 |
| 单线程处理命令 | 没有锁竞争，命令原子执行 |
| IO 多路复用 | 一个线程处理成千连接（6.0 起网络 IO 可多线程） |

**代价**：内存贵、容量受机器限制、单线程下"一条慢命令拖死全库"。

### 五种类型与底层编码

| 类型 | 常用命令 | 小数据编码 | 大数据编码 |
| --- | --- | --- | --- |
| string | `SET/GET/INCR` | int / embstr | raw |
| hash | `HSET/HGETALL` | listpack | hashtable |
| list | `LPUSH/LRANGE` | listpack | quicklist |
| set | `SADD/SMEMBERS` | intset / listpack | hashtable |
| zset | `ZADD/ZRANGE` | listpack | skiplist + dict |

**为什么要知道编码**：编码决定内存占用与命令复杂度，`HGETALL` 在 hashtable 上是 O(N)。

### 持久化：两种保住数据的方式

| 方式 | 机制 | 丢多少 | 代价 |
| --- | --- | --- | --- |
| RDB | 定时快照（fork + COW） | 两次快照之间的写入 | fork 时内存翻倍风险 |
| AOF | 追加写命令日志 | 取决于 `appendfsync` | 文件更大、恢复更慢 |
| 混合 | AOF 里带 RDB 前导 | 通常最少 | 7.x 默认推荐 |

## 二、动手 A：装起来，先确认活着

### 第 1 步：按发行版安装

**Rocky / Alma 8+**

```bash
sudo dnf module list redis 2>/dev/null | head -5
sudo dnf module enable -y redis:6 2>/dev/null || true
sudo dnf install -y redis
sudo systemctl enable --now redis
systemctl is-active redis
# 预期：active
```

**CentOS 7**

```bash
sudo yum install -y epel-release
sudo yum install -y redis
sudo systemctl enable --now redis
redis-server --version
# 预期：Redis server v=3.2.x（版本偏老，后续 ACL 相关命令会缺失，属正常）
```

**Ubuntu / Debian**

```bash
sudo apt update
sudo apt install -y redis-server
sudo systemctl enable --now redis-server
systemctl is-active redis-server
# 预期：active（Ubuntu 上服务名是 redis-server，不是 redis）
```

**有 Docker 的替代路线（版本统一，推荐给 CentOS 7）**

```bash
docker run -d --name redis -p 6379:6379 redis:7-alpine
docker exec -it redis redis-server --version
# 预期：Redis server v=7.x
```

### 第 2 步：连通性三连

```bash
redis-cli ping
redis-cli info server | grep -E 'redis_version|os|tcp_port'
redis-cli config get dir
# 预期：PONG；打印版本与端口；打印数据目录
```

| 报错 | 原因 | 处置 |
| --- | --- | --- |
| `Connection refused` | 服务没起 | `systemctl status redis` 看日志 |
| `NOAUTH Authentication required` | 配了密码 | `redis-cli -a 密码` |
| `DENIED Redis is running in protected mode` | 改了 bind 没设密码 | 配 `requirepass` 或只监听 127.0.0.1 |

### 第 3 步：改成本机可实验的配置（可选）

```bash
sudo sed -i 's/^bind 127.0.0.1.*/bind 127.0.0.1/' /etc/redis/redis.conf 2>/dev/null || \
sudo sed -i 's/^bind 127.0.0.1.*/bind 127.0.0.1/' /etc/redis.conf
sudo systemctl restart redis 2>/dev/null || sudo systemctl restart redis-server
redis-cli config get bind
# 预期：只监听 127.0.0.1（实验机绝不要暴露公网）
```

## 三、动手 B：五种类型逐个验证

### 第 1 步：string 与计数器

```bash
redis-cli flushall
redis-cli set user:1:name 水冰月
redis-cli get user:1:name
redis-cli incr page:views
redis-cli incrby page:views 10
redis-cli get page:views
redis-cli object encoding page:views
# 预期：OK / 水冰月 / 1 / 11 / 11 / int（整数用 int 编码，最省内存）
```

### 第 2 步：hash（存对象）

```bash
redis-cli hset user:1 name 水冰月 role 队长 level 9
redis-cli hget user:1 name
redis-cli hgetall user:1
redis-cli object encoding user:1
# 预期：3 / 水冰月 / 三行键值 / listpack（小 hash 用紧凑编码）
```

### 第 3 步：list（队列）与 set（去重）

```bash
redis-cli rpush queue:jobs job-a job-b job-c
redis-cli llen queue:jobs
redis-cli lpop queue:jobs
redis-cli lrange queue:jobs 0 -1
# 预期：3 / 3 / job-a / job-b job-c

redis-cli sadd tags:post1 linux redis 缓存 redis
redis-cli smembers tags:post1
redis-cli scard tags:post1
# 预期：3 / 去重后 3 个成员 / 3（重复的 redis 只算一次）
```

### 第 4 步：zset（排行榜）

```bash
redis-cli zadd rank 90 水冰月 85 水野亚美 95 火野丽
redis-cli zrevrange rank 0 -1 withscores
redis-cli zscore rank 水野亚美
redis-cli zrank rank 水野亚美
# 预期：火野丽 95 / 水冰月 90 / 水野亚美 85；85；0（升序排名）
```

| 类型 | 一句话用途 | 真实场景 |
| --- | --- | --- |
| string | 单值、计数 | 配置、浏览量、验证码 |
| hash | 小对象 | 用户资料、商品属性 |
| list | 有序队列 | 简单任务队列、最新 N 条 |
| set | 去重集合 | 标签、共同好友 |
| zset | 带分数排序 | 排行榜、延迟队列 |

## 四、动手 C：亲手制造"重启丢数据"再救回来

### 第 1 步：默认配置下写入后重启

```bash
redis-cli set survive:test "重启前写入"
redis-cli get survive:test
sudo systemctl restart redis 2>/dev/null || sudo systemctl restart redis-server
sleep 1
redis-cli get survive:test
# 预期：重启前能读到"重启前写入"；重启后可能变成 (nil) —— 说明数据丢了
```

**为什么会丢**：默认 RDB 只在"900 秒内至少 1 次写"等条件下快照；刚写完就重启，还没到快照点。

### 第 2 步：打开 AOF（每写一次就落盘）

```bash
CONF=$(redis-cli config get dir | tail -1)
echo "数据目录：$CONF"
redis-cli config set appendonly yes
redis-cli config set appendfsync everysec
redis-cli config get appendonly
# 预期：everysec；appendonly 变 yes（运行期生效，需写进配置文件才永久）
```

写入并重启验证：

```bash
redis-cli set survive:aof "AOF 已开启"
sudo systemctl restart redis 2>/dev/null || sudo systemctl restart redis-server
sleep 2
redis-cli get survive:aof
# 预期：AOF 已开启（这次没丢）
```

**永久生效**要改配置文件：

```bash
sudo sed -i 's/^appendonly no/appendonly yes/' /etc/redis/redis.conf 2>/dev/null || \
sudo sed -i 's/^appendonly no/appendonly yes/' /etc/redis/redis.conf
grep -n '^appendonly' /etc/redis/redis.conf 2>/dev/null || grep -n '^appendonly' /etc/redis.conf
# 预期：appendonly yes
```

| `appendfsync` | 丢多少 | 性能 |
| --- | --- | --- |
| `always` | 几乎不丢 | 最慢 |
| `everysec` | 最多 1 秒 | 推荐 |
| `no` | 交给操作系统（可能几十秒） | 最快 |

### 第 3 步：验证淘汰策略（内存满时丢谁）

```bash
redis-cli config set maxmemory 2mb
redis-cli config set maxmemory-policy allkeys-lru
redis-cli config get maxmemory-policy

i=0
while [ $i -lt 3000 ]; do
  redis-cli set "k:$i" "$(head -c 200 /dev/zero | tr '\0' x)" > /dev/null
  i=$((i+1))
done
redis-cli dbsize
redis-cli info stats | grep evicted_keys
# 预期：dbsize 远小于 3000；evicted_keys 大于 0（说明确实在淘汰）
```

| 策略 | 行为 | 适用 |
| --- | --- | --- |
| `noeviction` | 写满就报错 | 数据不容丢 |
| `allkeys-lru` | 所有键里淘汰最久未用 | **纯缓存首选** |
| `volatile-lru` | 只在设了过期时间的键里淘汰 | 缓存与持久数据混存 |
| `allkeys-lfu` | 淘汰访问频率最低 | 热点集中 |
| `volatile-ttl` | 淘汰最快过期的 | 临时数据 |

```bash
redis-cli config set maxmemory 0
redis-cli flushall
# 预期：实验完恢复默认（0 = 不限制）
```

### 第 4 步：一条慢命令拖死全库的验证

```bash
redis-cli config set slowlog-log-slower-than 0
redis-cli config set slowlog-max-len 128
redis-cli slowlog reset
redis-cli keys '*' > /dev/null
redis-cli slowlog get 3
# 预期：能看到 KEYS 的耗时记录（生产禁用 KEYS，改用 SCAN）
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 服务起不来 | 端口占用 / 配置语法错 | `journalctl -u redis -n 50` |
| 重启丢数据 | 只有 RDB 且未到快照点 | `CONFIG GET appendonly` |
| 内存一直涨 | 没设 `maxmemory` | `INFO memory` |
| 写入报 `OOM command not allowed` | `noeviction` 且已满 | 改策略或扩容 |
| 命令突然很慢 | 大 key、`KEYS`、`HGETALL` | `SLOWLOG GET` |
| 连接数打满 | 客户端没连接池 | `INFO clients` |

## 六、五个坑

1. **把 Redis 当数据库用**
   现象：重启/淘汰后数据没了。
   怎么避免：核心数据落库，Redis 只做缓存或可重建数据。

2. **生产用 `KEYS *`**
   现象：单线程被占，全站超时。
   怎么避免：`SCAN` 游标遍历。

3. **大 key（几十万元素的 hash/list）**
   现象：删除/读取阻塞。
   怎么避免：拆分、限制长度、用 `UNLINK` 异步删。

4. **`bind 0.0.0.0` 且无密码**
   现象：被扫到后直接挖矿（真实高频事故）。
   怎么避免：只监听内网 + `requirepass` + 安全组。

5. **以为 `appendonly yes` 就一定不丢**
   现象：`everysec` 仍可能丢 1 秒。
   怎么避免：关键写走数据库事务，或 `always`（代价高）。

## 七、本章要点与练习

**要点**

- 快在内存 + 单线程 + 多路复用，代价是容量与"慢命令拖全库"；
- 五种类型各有紧凑编码，小数据更省内存；
- RDB 丢"最后一次快照之后"，AOF 丢"最后一个 fsync 周期"；
- `maxmemory` 不设就是无限涨，纯缓存用 `allkeys-lru`；
- 生产禁 `KEYS`，大 key 要拆。

**练习**

1. 用 `object encoding` 分别检查 10 个元素与 1000 个元素的 hash，记录编码变化。
2. 把 `appendfsync` 改成 `always`，用 `redis-benchmark -t set -n 10000` 对比 `everysec` 的 QPS。
3. 制造一个 10 万元素的 list，用 `DEL` 与 `UNLINK` 各删一次，对比耗时。
4. 用 `INFO memory` 记录 `used_memory_human` 与 `mem_fragmentation_ratio`，解释碎片率 > 1.5 意味着什么。
5. 把 `maxmemory-policy` 换成 `volatile-lru`，不设 TTL 的键是否还会被淘汰？用实验证明。
