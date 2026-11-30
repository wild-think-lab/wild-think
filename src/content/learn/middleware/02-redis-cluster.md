---
title: Redis 高可用：主从、哨兵与 Cluster 分片
module: 熟练篇
summary: 复制靠什么同步、哨兵怎么选主、Cluster 的 16384 个槽是什么，先讲透三种形态的原理与代价，再动手搭一套三主三从。
minutes: 60
---

## 一、先弄懂它是什么

**高可用要回答两个问题，且必须分开回答**：

```
问题一：数据不丢 / 读能分担  → 复制（主从）
问题二：主挂了谁来顶        → 故障转移（哨兵 / Cluster 自带）
问题三：数据超过单机内存    → 分片（Cluster）
```

**这三件事是三个独立能力**，很多人把"主从"当"高可用"，结果主库挂了没人切，业务照样全停。

### 三种形态对照

| 形态 | 解决什么 | 数据分片 | 自动切主 | 复杂度 |
| --- | --- | --- | --- | --- |
| 主从复制 | 读扩展、备份 | 无（全量副本） | 无 | 低 |
| 哨兵（Sentinel） | 自动故障转移 | 无 | 有 | 中 |
| Cluster | 分片 + 自带故障转移 | 有（16384 槽） | 有 | 高 |

### 复制是怎么同步的（必须讲透这一段）

```
① 从库连上主库，发 PSYNC <offset>
② 首次/断线太久 → 全量同步：主库 fork 生成 RDB 发给从库，期间的写命令暂存缓冲
③ 之后的增量 → 主库把写命令追加到 repl_backlog（环形缓冲），从库按 offset 顺序追
④ 从库每收到一条就更新自己的 master_repl_offset
```

**关键概念**：

```
repl_backlog_size   环形缓冲大小 → 太小则断线后无法增量，只能全量重传
master_repl_offset  主库写入位置
slave_repl_offset   从库已应用位置
lag                 两者差值 = 复制延迟
```

**判据**：`INFO replication` 里 `master_repl_offset` 与从库 offset 差持续增大 → 复制延迟；差值是"从库读到的数据比主库旧多久"。

**为什么复制是异步的**：主库写完就返回成功，不等从库确认。所以**主库崩溃时最后几百毫秒的写入会丢**。要更强一致性只能开 `WAIT`（等待 N 个从库确认），但会显著增加延迟。

### 哨兵在做什么

```
① 监控：每秒 PING 主库与从库
② 主观下线（sdown）：单个哨兵连续失败
③ 客观下线（odown）：达到 quorum 数量的哨兵都认为主库挂了
④ 选举：哨兵之间用 Raft 式投票选出"领头哨兵"，由它执行切换
⑤ 切换：选一个从库 → SLAVEOF NO ONE 提升为主 → 其它从库改跟随 → 通知客户端（通过哨兵查询新主）
```

**哨兵的四个要点**：

```
quorum：判定客观下线需要几个哨兵同意（一般 = 哨兵数/2 + 1）
奇数部署：3 个哨兵，容忍 1 个挂；2 个哨兵反而不安全
客户端必须"问哨兵要主库地址"，写死 IP 就失去意义
切换有窗口：几秒到几十秒，期间写入会失败
```

### Cluster 的核心：16384 个哈希槽

```
总槽数 16384（0–16383），分给各主节点
键定位：slot = CRC16(key) mod 16384 → 决定这个键属于哪个主
每个主节点负责一段连续或不连续的槽
```

**为什么是 16384 而不是 65536**：槽位信息要在节点间用 bitmap 交换（2KB vs 8KB），且集群规模一般不超过 1000 节点，16384 已经够分。

**客户端重定向**：

```
MOVED  → 这个键永久属于另一个节点，客户端应更新槽映射
ASK    → 迁移进行中，这次先去目标节点问一下（不更新本地映射）
```

**Cluster 的硬限制（这是最容易踩的）**：

```
① 多 key 操作（MGET/MSET/SINTERSTORE）要求所有 key 在同一槽
   → 用 hash tag：{user:1000}:name、{user:1000}:age 强制同槽
② 事务与 Lua 脚本跨槽无效
③ 不支持 SELECT 切库，只有 db0
④ 节点间用 gossip 交换状态，网络抖动会放大
```

### 脑裂与保护

```
场景：主库与哨兵/集群网络断开，但主库仍在写
     哨兵判它下线 → 提升新主
     旧主恢复 → 它有一批"新主没有的写入" → 数据分叉
```

**缓解手段**：`min-replicas-to-write` + `min-replicas-max-lag`——当可用从库少于 N 个或延迟超过阈值时，主库**拒绝写入**。宁可不写，也不要写出无法合并的数据。

### 边界

```
主从：解决读扩展与备份，不解决切主
哨兵：解决切主，不解决容量
Cluster：解决容量与切主，代价是多 key 操作受限、运维复杂
单机能装下就别上 Cluster —— 复杂度是真实的成本
```

## 二、动手：搭一套三主三从

用 Docker 最快，端口 7001–7006：

```bash
for p in 7001 7002 7003 7004 7005 7006; do
  mkdir -p /data/redis-cluster/$p
  docker run -d --name redis-$p --net host \
    -v /data/redis-cluster/$p:/data \
    redis:7 redis-server \
    --port $p --cluster-enabled yes --cluster-config-file nodes.conf \
    --cluster-node-timeout 5000 --appendonly yes --protected-mode no
done
```

建集群（把 3 个主、3 个从分好）：

```bash
docker run -it --rm --net host redis:7 \
  redis-cli --cluster create \
  127.0.0.1:7001 127.0.0.1:7002 127.0.0.1:7003 \
  127.0.0.1:7004 127.0.0.1:7005 127.0.0.1:7006 \
  --cluster-replicas 1 --cluster-yes
```

验证槽分布与重定向：

```bash
redis-cli -p 7001 cluster info | grep cluster_state      # ok
redis-cli -p 7001 cluster nodes                          # 看到 master/slave 与槽区间
redis-cli -c -p 7001 set k1 v1                           # -c 自动跟随 MOVED
redis-cli -p 7001 cluster keyslot k1
```

故意让一个主节点挂掉，观察自动切换（约 5–15 秒）：

```bash
docker stop redis-7001
sleep 12
redis-cli -p 7002 cluster nodes | grep master
redis-cli -p 7002 cluster info | grep cluster_state
docker start redis-7001     # 回来后自动变成从库
```

哨兵形态（主从 + 3 哨兵）关键配置：

```bash
# sentinel.conf
port 26379
sentinel monitor mymaster 10.0.0.11 6379 2
sentinel down-after-milliseconds mymaster 5000
sentinel failover-timeout mymaster 60000
sentinel parallel-syncs mymaster 1
```

客户端连接方式（Python 示例，注意是"问哨兵"而不是写死 IP）：

```python
from redis.sentinel import Sentinel
s = Sentinel([('10.0.0.21', 26379), ('10.0.0.22', 26379)], socket_timeout=0.5)
master = s.master_for('mymaster', socket_timeout=0.5)
master.set('k', 'v')
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 切主后业务连旧主 | 客户端写死了 IP | 是否通过哨兵/集群发现地址 |
| 切换一直不触发 | quorum 配错或哨兵数为 2 | `sentinel ckquorum mymaster` |
| 数据在从库"少一截" | 复制延迟 / backlog 太小 | `INFO replication` 的 offset 差 |
| Cluster 报 `CROSSSLOT` | 多 key 不在同一槽 | `cluster keyslot` 逐个算，改 hash tag |
| 节点频繁"失联" | `cluster-node-timeout` 太短 | 调大并查网络抖动 |
| 旧主恢复后数据混乱 | 脑裂 | 配 `min-replicas-to-write` |

## 四、五个坑

1. **只有主从没有哨兵**：主挂了要人肉切，凌晨三点没人。
2. **哨兵只部署 2 个**：任一挂掉就无法形成多数，等于没有。
3. **把 Cluster 当"更大的单机"**：多 key、事务、Lua 的跨槽限制会把你打回原形。
4. **迁移槽时业务高峰跑**：`redis-cli --cluster reshard` 会大量搬迁键，网络与 CPU 都会抖。
5. **不做故障演练**：真出事时才发现客户端不支持重连、DNS 缓存不刷新。

## 五、检查清单

```
[ ] 主从 + 哨兵（或 Cluster），且哨兵/主节点数为奇数
[ ] 客户端通过哨兵/集群发现，不写死地址
[ ] repl_backlog 足够大（能扛住一次网络抖动）
[ ] min-replicas-to-write 已设，防脑裂写入
[ ] 每季度做一次"杀掉主库"的演练，记录切换耗时
[ ] 集群规模与业务量匹配，单机装得下就不上 Cluster
```
