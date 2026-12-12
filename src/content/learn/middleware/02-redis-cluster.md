---
title: Redis 高可用：主从、哨兵与 Cluster 分片（手把手）
module: 熟练篇
summary: 从"主库挂了，全站缓存穿透，数据库被打挂"讲起，先讲清复制靠什么同步、哨兵怎么选主、Cluster 的 16384 个槽是谁分的，再动手在同一台机器上起主从、配哨兵并亲手 kill 主库看自动切换、最后搭一套三主三从 Cluster 并用 MOVED 报错理解为什么必须用集群客户端。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：本章要在一台机器上跑 9 个 Redis 进程（1 主 1 从 + 3 哨兵 + 6 集群节点），**不需要 Docker**，但要先装好 `redis-server` 与 `redis-cli`。

| 系统 | 安装命令 | 说明 |
| --- | --- | --- |
| Rocky 9 / Alma 9 | `sudo dnf install -y redis` | 6.2，够做全部实验 |
| Rocky 8 / Alma 8 | `sudo dnf module enable redis:6 && sudo dnf install -y redis` | 先 enable |
| CentOS 7 | `sudo yum install -y epel-release && sudo yum install -y redis` | **3.2 太老**，`redis-cli --cluster` 不可用 → 改用二进制或 Docker |
| Ubuntu / Debian | `sudo apt install -y redis-server` | 7.x 推荐 |
| 有 Docker（推荐给 CentOS 7） | `docker run -d --name redis -p 6379:6379 redis:7-alpine` | 版本统一，集群实验最省事 |

**版本红线**：`redis-cli --cluster` 是 3.0 之后的命令；CentOS 7 的 3.2 **支持**，但 3.2 的集群运维命令较少。若你的版本 `< 4.0`，建议走 Docker 路线。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| ≥ 4GB 内存 | 9 个实例，每个基础占 10–30MB |
| 端口范围 | 6379–6385、26379–26381 空闲 |
| `redis-server` | 路径用 `command -v redis-server` 确认 |

```bash
command -v redis-server redis-cli
redis-server --version
# 预期：两个绝对路径；版本 v=6.x 或 7.x（3.2 也可继续，但集群部分请用 Docker）
mkdir -p ~/redis-lab && cd ~/redis-lab
```

## 一、先弄懂：三种形态解决不同问题

### 三者对比

| 形态 | 解决什么 | 数据量上限 | 写能力 | 切换方式 |
| --- | --- | --- | --- | --- |
| 主从 | 读扩展 + 备份 | 单机内存 | 单点写 | 手动 |
| 哨兵 | 自动选主 | 单机内存 | 单点写 | 自动（秒级） |
| Cluster | 分片扩容 + 高可用 | N 台内存之和 | 多主并行写 | 自动（槽迁移） |

### 复制的关键点

| 点 | 说明 |
| --- | --- |
| 首次同步 | 主库 fork 出 RDB 发从库（`FULLRESYNC`） |
| 增量同步 | 主库维护 `repl_backlog`，从库按 offset 续传 |
| 异步复制 | 主库不等从库确认 → **可能丢最后几条** |
| 只读从库 | 默认 `replica-read-only yes` |

### 哨兵的三个活

```text
① 监控：每秒 PING 主从
② 判定：主观下线（单哨兵）→ 客观下线（quorum 个哨兵）
③ 选举：哨兵之间选 Leader，由它提升某个从库为新主
```

### Cluster 的 16384 个槽

| 事实 | 说明 |
| --- | --- |
| 槽数固定 16384 | `CRC16(key) % 16384` |
| 每个主库负责一段槽 | 三主大约各 5461 个 |
| 跨槽命令受限 | `MGET` 跨槽会报 `CROSSSLOT` |
| 解决办法 | hash tag：`{user:1}:name` 与 `{user:1}:age` 落同槽 |

## 二、动手 A：一主一从 + 验证复制

### 第 1 步：起主库（6379）与从库（6380）

```bash
# 主库：直接用系统服务（若没装服务版，用下面命令行方式）
redis-cli -p 6379 ping 2>/dev/null || redis-server --port 6379 --daemonize yes --dir ~/redis-lab

# 从库：命令行直接指定 replicaof
redis-server --port 6380 --daemonize yes --dir ~/redis-lab \
  --replicaof 127.0.0.1 6379 --logfile ~/redis-lab/6380.log

sleep 2
redis-cli -p 6380 info replication | head -6
# 预期：role:slave；master_link_status:up；master_port:6379
```

### 第 2 步：验证"主写从读"

```bash
redis-cli -p 6379 set repl:test "从主库写入"
sleep 1
redis-cli -p 6380 get repl:test
redis-cli -p 6380 set 从库写入试试 1
# 预期：读到"从主库写入"；最后一条报 READONLY You can't write against a read only replica.
```

### 第 3 步：看复制偏移量判断"延迟"

```bash
redis-cli -p 6379 info replication | grep -E 'master_repl_offset|connected_slaves'
redis-cli -p 6380 info replication | grep -E 'slave_repl_offset|master_last_io_seconds_ago'
# 预期：两个 offset 接近（差几十以内）；master_last_io_seconds_ago 为 0
```

| 指标 | 含义 |
| --- | --- |
| `master_link_status:down` | 从库连不上主库 |
| `master_last_io_seconds_ago` 变大 | 主库长时间没发数据 |
| offset 差距持续拉大 | 从库跟不上（网络/磁盘慢） |

## 三、动手 B：哨兵自动切换

### 第 1 步：写三份哨兵配置

```bash
for p in 26379 26380 26381; do
cat > ~/redis-lab/sentinel-$p.conf <<EOF
port $p
daemonize yes
logfile ~/redis-lab/sentinel-$p.log
dir ~/redis-lab
sentinel monitor mymaster 127.0.0.1 6379 2
sentinel down-after-milliseconds mymaster 3000
sentinel failover-timeout mymaster 10000
sentinel parallel-syncs mymaster 1
EOF
done
ls ~/redis-lab/sentinel-*.conf
# 预期：三份配置文件

redis-server ~/redis-lab/sentinel-26379.conf --sentinel
redis-server ~/redis-lab/sentinel-26380.conf --sentinel
redis-server ~/redis-lab/sentinel-26381.conf --sentinel
sleep 3
redis-cli -p 26379 sentinel master mymaster | head -8
# 预期：name mymaster / ip 127.0.0.1 / port 6379 / num-slaves 1 / quorum 2
```

**`quorum 2` 的含义**：至少 2 个哨兵认为主库挂了才判客观下线；要真正切换，还需要哨兵之间选出 Leader（多数派）。

### 第 2 步：亲手 kill 主库看切换

```bash
redis-cli -p 26379 sentinel replicas mymaster | head -6
# 预期：列出 6380 这个从库

redis-cli -p 6379 shutdown nosave 2>/dev/null || kill $(pgrep -f 'port 6379')
sleep 8
redis-cli -p 26379 sentinel get-master-addr-by-name mymaster
# 预期：127.0.0.1 与 6380 —— 主库已经切到从库

redis-cli -p 6380 info replication | grep role
redis-cli -p 6380 set after:failover "切换后能写"
# 预期：role:master；OK（新主可写）
```

### 第 3 步：把旧主加回来（它会变成从库）

```bash
redis-server --port 6379 --daemonize yes --dir ~/redis-lab
sleep 8
redis-cli -p 6379 info replication | grep -E 'role|master_port'
# 预期：role:slave；master_port:6380（哨兵自动让它跟随新主）
```

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| 一直没切换 | quorum 不够 / 哨兵数不足 | 至少 3 个哨兵、quorum 2 |
| 切换后客户端连旧主 | 客户端没走哨兵 | 用哨兵感知客户端 |
| 切换后丢数据 | 异步复制 | 接受，或对关键写做确认 |
| 旧主回来数据比新主多 | 脑裂 | 配 `min-replicas-to-write` |

## 四、动手 C：三主三从 Cluster

### 第 1 步：起 6 个节点

```bash
mkdir -p ~/redis-lab/cluster
for p in 7001 7002 7003 7004 7005 7006; do
  mkdir -p ~/redis-lab/cluster/$p
  cat > ~/redis-lab/cluster/$p/redis.conf <<EOF
port $p
daemonize yes
dir ~/redis-lab/cluster/$p
cluster-enabled yes
cluster-config-file nodes-$p.conf
cluster-node-timeout 5000
appendonly yes
logfile ~/redis-lab/cluster/$p/redis.log
EOF
  redis-server ~/redis-lab/cluster/$p/redis.conf
done
sleep 3
redis-cli -p 7001 cluster info | head -3
# 预期：cluster_state:fail（还没组集群，正常）
```

### 第 2 步：建集群（3 主 3 从）

```bash
echo yes | redis-cli --cluster create \
  127.0.0.1:7001 127.0.0.1:7002 127.0.0.1:7003 \
  127.0.0.1:7004 127.0.0.1:7005 127.0.0.1:7006 \
  --cluster-replicas 1 2>&1 | tail -12
# 预期：出现 "All 16384 slots covered." 与 "[OK] All nodes agree about slots configuration."
```

### 第 3 步：验证分片与 MOVED

```bash
redis-cli -p 7001 cluster info | grep cluster_state
redis-cli -p 7001 cluster nodes | head -7
# 预期：cluster_state:ok；6 行节点信息，其中 3 个 master、3 个 slave

redis-cli -c -p 7001 set u:1 水冰月
redis-cli -c -p 7001 get u:1
# 预期：-c 模式会自动跟随 MOVED 重定向，写入读取都成功

redis-cli -p 7001 set u:2 水野亚美
# 预期：报 MOVED 5461 127.0.0.1:7002（不加 -c 就直接暴露重定向）
```

| 报错 | 含义 | 处置 |
| --- | --- | --- |
| `MOVED 5461 ...` | 这个 key 属于别的槽 | 客户端开启集群模式 / `-c` |
| `CROSSSLOT Keys in request don't hash to the same slot` | 多 key 不在同槽 | 用 hash tag `{user:1}:*` |
| `CLUSTERDOWN The cluster is down` | 槽没覆盖全 / 多数主库失联 | `cluster info` 看槽 |

### 第 4 步：模拟一个主库挂掉

```bash
MASTER=$(redis-cli -p 7001 cluster nodes | awk '$3 ~ /master/ {print $2}' | head -1 | cut -d: -f2 | cut -d@ -f1)
echo "将要 kill 的主库端口：$MASTER"
redis-cli -p $MASTER shutdown nosave 2>/dev/null || true
sleep 10
redis-cli -p 7001 cluster info | grep cluster_state
redis-cli -c -p 7001 set u:1 切换后再写
# 预期：cluster_state:ok；写入成功（从库被提升）
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `master_link_status:down` | 主库地址/防火墙/密码 | 从库日志 |
| 哨兵不切换 | quorum 配错、哨兵少于 3 | `sentinel master` 输出 |
| 切换后写入报 READONLY | 客户端还连旧主 | 重连/用哨兵客户端 |
| `cluster_state:fail` | 槽未全覆盖 | `cluster nodes` 看 slots |
| 跨 key 操作报 CROSSSLOT | 没用 hash tag | 改 key 设计 |
| 集群频繁切换 | `cluster-node-timeout` 太小 | 调到 5000–15000 |

## 六、五个坑

1. **以为主从就是高可用**
   现象：主库挂了没人接管。
   怎么避免：主从 + 哨兵，或直接 Cluster。

2. **哨兵只起 1 个**
   现象：自己都挂了，谈不上仲裁。
   怎么避免：至少 3 个，奇数。

3. **Cluster 用单机思维写多 key 命令**
   现象：`MGET k1 k2` 报 CROSSSLOT。
   怎么避免：hash tag 或客户端聚合。

4. **切主后没验证客户端**
   现象：业务全报 READONLY。
   怎么避免：客户端接哨兵/集群拓扑，并做切换演练。

5. **不演练故障**
   现象：真出事时才发现切不过来。
   怎么避免：每季度做一次 `shutdown` 演练。

## 七、本章要点与练习

**要点**

- 主从解决读扩展与备份，哨兵解决自动选主，Cluster 解决分片扩容；
- 复制是异步的，切主可能丢最后几条；
- 哨兵靠 quorum 判客观下线，靠多数派选 Leader；
- Cluster 固定 16384 槽，跨槽命令受限；
- 高可用必须演练，不演练等于没有。

**练习**

1. 把 `down-after-milliseconds` 改成 10000，重新 kill 主库，记录切换耗时变化。
2. 在从库上执行 `replicaof no one`，观察它变成独立主库后哨兵的反应。
3. 用 `{user:1}:name` 与 `{user:1}:age` 验证 hash tag 落在同槽（`cluster keyslot`）。
4. 在 Cluster 里 `set u:1` 不加 `-c`，抄下 MOVED 报错原文并解释数字含义。
5. 用 `redis-cli --cluster check 127.0.0.1:7001` 看集群健康报告，记录槽分布。
