---
title: Redis 高可用：主从、哨兵与 Cluster 分片
module: 熟练篇
summary: 复制靠什么同步、哨兵怎么选主、Cluster 的 16384 个槽是什么，先讲透三种形态的原理与代价，再动手搭一套三主三从。
minutes: 60
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「middleware」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

高可用要回答几个必须分开的问题：数据不丢、读能分担靠复制；主挂了谁来顶靠故障转移；数据超过单机内存靠分片。这三件事是三个独立能力，很多人把主从当高可用，结果主库挂了没人切，业务照样全停。这一章讲主从复制、哨兵故障转移、Cluster 分片三种形态的原理与代价，再动手搭一套三主三从。持久化与内存淘汰在对应章节，这里聚焦高可用形态。

### 三种形态对照

```
主从复制：读扩展、备份，全量副本，无自动切主，复杂度低
哨兵：在主从之上做自动故障转移，不分片，复杂度中
Cluster：分片加自带故障转移，16384 槽，复杂度高
```

| 形态 | 解决什么 | 数据分片 | 自动切主 | 复杂度 |
| --- | --- | --- | --- | --- |
| 主从复制 | 读扩展、备份 | 无（全量副本） | 无 | 低 |
| 哨兵（Sentinel） | 自动故障转移 | 无 | 有 | 中 |
| Cluster | 分片加自带故障转移 | 有（16384 槽） | 有 | 高 |

### 复制是怎么同步的

```
① 从库连上主库，发 PSYNC <offset>
② 首次或断线太久走全量同步：主库 fork 生成 RDB 发给从库，期间写命令暂存缓冲
③ 之后增量：主库把写命令追加到 repl_backlog 环形缓冲，从库按 offset 顺序追
④ 从库每收到一条就更新自己的 master_repl_offset
```

```
repl_backlog_size  环形缓冲大小，太小则断线后无法增量只能全量重传
master_repl_offset 主库写入位置
slave_repl_offset  从库已应用位置
lag                两者差值即复制延迟
```

`INFO replication` 里主库 offset 与从库 offset 差持续增大就是复制延迟，差值是从库读到的数据比主库旧多久。复制是异步的：主库写完就返回成功，不等从库确认，主库崩溃时最后几百毫秒的写入会丢；要更强一致性可开 WAIT 等待从库确认，但会显著增加延迟。

### 哨兵在做什么

```
① 监控：每秒 PING 主库与从库
② 主观下线 sdown：单个哨兵连续失败
③ 客观下线 odown：达到 quorum 数量的哨兵都认为主库挂了
④ 选举：哨兵之间投票选出领头哨兵，由它执行切换
⑤ 切换：选一个从库提升为主，其它从库改跟随，通知客户端查询新主
```

quorum 是判定客观下线需要几个哨兵同意，一般为哨兵数除以二加一。哨兵要奇数部署：3 个容忍 1 个挂，2 个反而不安全。客户端必须问哨兵要主库地址，写死 IP 就失去意义。切换有几秒到几十秒窗口，期间写入会失败。

### Cluster 的核心：16384 个哈希槽

```
总槽数 16384（0–16383），分给各主节点
键定位：slot = CRC16(key) mod 16384，决定键属于哪个主
每个主节点负责一段槽
```

槽位信息要在节点间用 bitmap 交换，16384 对应约 2KB，规模一般不超千节点已经够分，所以不是 65536。客户端重定向分两种：MOVED 表示键永久属于另一节点，客户端应更新槽映射；ASK 表示迁移进行中，这次先去目标节点问一下，不更新本地映射。

### Cluster 的硬限制

```
① 多 key 操作要求所有 key 在同一槽，用 hash tag 强制同槽
② 事务与 Lua 脚本跨槽无效
③ 不支持 SELECT 切库，只有 db0
④ 节点间用 gossip 交换状态，网络抖动会放大
```

hash tag 写法如 `{user:1000}:name`、`{user:1000}:age`，大括号内的部分参与槽计算，强制落在同一槽。多 key 命令、事务、Lua 跨槽都会报 CROSSSLOT。

### 脑裂与保护

主库与哨兵或集群网络断开，但主库仍在写；哨兵判它下线并提升新主，旧主恢复后带着一批新主没有的写入，数据分叉。缓解手段是 `min-replicas-to-write` 加 `min-replicas-max-lag`：可用从库少于 N 个或延迟超阈值时，主库拒绝写入。宁可不写，也不要写出无法合并的数据。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 主从复制 | 主库写、从库复制，分担读与备份 |
| repl_backlog | 断线后增量追写的环形缓冲 |
| 复制延迟 | 主从 offset 差值 |
| 哨兵 | 监控并在主挂后自动切换的组件 |
| quorum | 判定客观下线所需哨兵同意数 |
| 哈希槽 | 16384 个键归属分片的区间 |
| MOVED/ASK | 永久重定向与迁移中临时重定向 |
| 脑裂 | 网络分叉后新旧主各自写入 |

合格高可用设计与把主从当高可用的差别在三能力分清、复制延迟看得懂、哨兵奇数多数派、槽与限制清楚、脑裂有保护：

- 合格：复制分担读、哨兵切主、Cluster 分片各司其职，客户端发现地址，backlog 扛抖动，配脑裂保护，定期演练。
- 不合格：只有主从没人切，哨兵只上 2 个，把 Cluster 当更大单机，高峰迁槽，不做故障演练。

**底线：复制、切主、分片是三个独立能力；异步复制主崩可能丢最后写入；哨兵奇数部署且客户端问哨兵要主；Cluster 按 16384 槽定位，多 key 需同槽；脑裂靠最少从库与延迟阈值拒写；单机装得下不上 Cluster。**

## 二、动手：搭一套三主三从

1. 起六个节点：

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

2. 建三主三从集群：

```bash
docker run -it --rm --net host redis:7 \
  redis-cli --cluster create \
  127.0.0.1:7001 127.0.0.1:7002 127.0.0.1:7003 \
  127.0.0.1:7004 127.0.0.1:7005 127.0.0.1:7006 \
  --cluster-replicas 1 --cluster-yes
```

3. 验证槽分布与重定向：

```bash
redis-cli -p 7001 cluster info | grep cluster_state
redis-cli -p 7001 cluster nodes
redis-cli -c -p 7001 set k1 v1
redis-cli -p 7001 cluster keyslot k1
# 预期：cluster_state 为 ok，nodes 看到主从与槽区间，-c 自动跟随 MOVED
```

4. 杀主观察自动切换：

```bash
docker stop redis-7001
sleep 12
redis-cli -p 7002 cluster nodes | grep master
redis-cli -p 7002 cluster info | grep cluster_state
docker start redis-7001
# 预期：约 5–15 秒完成切换，旧主回来后自动变成从库
```

5. 哨兵配置与客户端发现：

```bash
# sentinel.conf
port 26379
sentinel monitor mymaster 10.0.0.11 6379 2
sentinel down-after-milliseconds mymaster 5000
sentinel failover-timeout mymaster 60000
```

```python
from redis.sentinel import Sentinel
s = Sentinel([('10.0.0.21', 26379), ('10.0.0.22', 26379)], socket_timeout=0.5)
master = s.master_for('mymaster', socket_timeout=0.5)
master.set('k', 'v')
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 切主后业务连旧主 | 客户端写死了 IP | 是否通过哨兵或集群发现地址 |
| 切换一直不触发 | quorum 配错或哨兵数为 2 | sentinel ckquorum 核对多数派 |
| 从库数据少一截 | 复制延迟或 backlog 太小 | INFO replication 的 offset 差 |
| Cluster 报 CROSSSLOT | 多 key 不在同一槽 | cluster keyslot 逐个算，改 hash tag |
| 节点频繁失联 | cluster-node-timeout 太短 | 调大超时并查网络抖动 |
| 旧主恢复后数据混乱 | 脑裂分叉 | 配 min-replicas-to-write 拒写保护 |
| 断线后只能全量重传 | repl_backlog 太小 | 核对 backlog 大小与断线时长 |
| 迁移槽时网络 CPU 抖动 | 高峰搬迁大量键 | 避开业务高峰再 reshard |

## 四、五个坑

1. **只有主从没有哨兵**
   现象：主挂了要人肉切，凌晨没人响应。
   原因：复制不提供自动故障转移。
   怎么避免：主从之上加哨兵或用自带转移的 Cluster。

2. **哨兵只部署 2 个**
   现象：任一挂掉就无法形成多数派，等于没有。
   原因：多数派需要奇数与 quorum。
   怎么避免：哨兵奇数部署，一般 3 个，quorum 按半数加一配。

3. **把 Cluster 当更大的单机**
   现象：多 key、事务、Lua 跨槽被限制打回原形。
   原因：没理解槽位与跨槽限制。
   怎么避免：多 key 用 hash tag 同槽，跨槽操作拆成单槽命令。

4. **迁移槽时业务高峰跑**
   现象：reshard 大量搬迁键，网络与 CPU 抖动。
   原因：搬迁时机选在高峰。
   怎么避免：避开高峰分批迁移，观察槽搬迁进度与负载。

5. **不做故障演练**
   现象：真出事才发现客户端不支持重连、缓存不刷新。
   原因：切换路径没在演练中验证。
   怎么避免：定期杀主演练，记录切换耗时与客户端重连行为。

## 五、检查清单

```
[ ] 主从加哨兵或 Cluster，哨兵与主节点数为奇数
[ ] 客户端通过哨兵或集群发现地址，不写死 IP
[ ] repl_backlog 足够大，能扛住一次网络抖动
[ ] min-replicas-to-write 已设，防脑裂写入
[ ] 每季度做一次杀掉主库演练，记录切换耗时
[ ] 集群规模与业务量匹配，单机装得下不上 Cluster
[ ] 理解异步复制主崩可能丢最后写入，WAIT 会增加延迟
[ ] 认得 MOVED 与 ASK 两种重定向的差别
[ ] 知道 Cluster 多 key、事务、Lua 需同槽，只有 db0
[ ] 有练习环境，敢起三主三从并观察一次自动切换
```
