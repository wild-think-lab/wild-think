---
title: 实验：Redis 三主三从集群从零搭
description: 单机起六个实例，用 redis-cli 建三主三从集群，验证槽位分配、MOVED 重定向与主节点掉线后的自动切换。
date: 2025-07-23
tags: [实验,Redis,Kubernetes,高可用]
---

### 目标：六个实例、三个分片、杀掉一个主节点后仍能读写

这个实验要验证三件事，缺一件就不算做完：

1. 16384 个哈希槽分到三个主节点上，每个主节点各带一个从节点；
2. 客户端拿到 `MOVED` 之后能落到真正持有该键的节点上；
3. `kill` 掉一个主节点，它的从节点在 `cluster-node-timeout` 内升主，集群仍为 `cluster_state:ok`。

为了省机器，六个实例起在同一台机器上，端口 7000–7005。这只是实验做法：生产里一个物理机上放两个以上节点，等于一台机器故障带走多个分片，集群照样不可用。

### 环境与前提

```text
Redis 6.x 及以上，redis-server 与 redis-cli 在同一台机器
/data/redis 可写，7000-7005 与 17000-17005 未被占用
可用内存能同时容纳六个实例（每个几十 MB 起，看数据集）
```

集群模式除了客户端端口，还会监听"客户端端口 + 10000"的总线端口用于节点间通信，所以 17000–17005 也要能连。单机实验不用管防火墙，跨机器时必须两边都放通。

### 步骤一：六个实例的配置

```bash
for p in 7000 7001 7002 7003 7004 7005; do
  mkdir -p /data/redis/$p
  cat > /data/redis/$p/redis.conf <<EOF
port $p
bind 127.0.0.1
protected-mode no
cluster-enabled yes
cluster-config-file nodes-$p.conf
cluster-node-timeout 15000
appendonly yes
dir /data/redis/$p
logfile /data/redis/$p/redis.log
EOF
  redis-server /data/redis/$p/redis.conf --daemonize yes
done

redis-cli -p 7000 ping
```

几个参数必须写清楚，少一个都建不起来：

- `cluster-enabled yes`：打开集群模式，节点才会参与槽分配。
- `cluster-config-file nodes-<port>.conf`：节点自己维护的集群状态文件，**不能手改**，删了会让该节点忘记自己的身份。
- `cluster-node-timeout 15000`：判定节点失联的毫秒数，也是从节点升主的等待上限。
- `appendonly yes`：实验里开着方便观察数据落盘；生产按持久化策略定。
- `protected-mode no` 只有在 `bind 127.0.0.1` 这种受控环境下才写，公网机器必须配合密码与防火墙。

### 步骤二：建集群

```bash
redis-cli --cluster create \
  127.0.0.1:7000 127.0.0.1:7001 127.0.0.1:7002 \
  127.0.0.1:7003 127.0.0.1:7004 127.0.0.1:7005 \
  --cluster-replicas 1
```

命令会先打印一份槽位与主从配对方案，要求输入 `yes` 确认。`--cluster-replicas 1` 表示每个主节点配一个从：前三个当主，后三个按反序配对（7005 跟 7000、7004 跟 7001、7003 跟 7002）。如果想固定谁跟谁，就先只建三个主节点，再用 `redis-cli --cluster add-node <新节点> <任一现有节点> --cluster-slave --cluster-master-id <主节点ID>` 逐个挂从。

### 步骤三：验证槽位与状态

```bash
redis-cli --cluster check 127.0.0.1:7000
redis-cli -p 7000 cluster info | grep -E 'cluster_state|cluster_slots_assigned|cluster_known_nodes'
```

预期看到 `cluster_state:ok`、`cluster_slots_assigned:16384`、`cluster_known_nodes:6`。三个主节点各有约 5461 个槽，16384 除以 3 除不尽，前几个节点会多一个 5462，这属于正常分配。

若看到 `cluster_slots_assigned` 小于 16384，说明有槽没分出去，`--cluster check` 会指出来是哪个节点。

### 步骤四：验证重定向行为

```bash
redis-cli -c -p 7000 set order:1001 paid
redis-cli -p 7000 set order:1002 paid
```

第一条带 `-c`，客户端自动跟随重定向，返回 `OK`。第二条不带 `-c`，如果这个键不归 7000 管，会看到：

```text
(error) MOVED 9189 127.0.0.1:7002
```

`MOVED` 不是故障，意思是"这个键在 7002"。应用侧要么用支持集群协议的客户端（会自己跟随），要么解析 `MOVED` 后重连目标节点。另一种回复 `ASK` 出现在槽迁移过程中，语义不同：`ASK` 只对当前这一次查询有效，客户端要先向目标节点发 `ASKING` 再发命令，别和 `MOVED` 混为一谈。

### 步骤五：故障演练

先看清谁是谁：

```bash
redis-cli -p 7000 cluster nodes
```

每行格式是 `节点ID 地址@总线端口 角色 主节点ID 槽位 连接状态`。挑一个主节点，直接杀进程：

```bash
redis-cli -p 7002 shutdown nosave
redis-cli -p 7000 cluster nodes | grep fail
```

观察三件事：7002 被标记 `fail`；它原来的从节点角色从 `slave` 变成 `master` 并接手槽位；`cluster info` 仍返回 `cluster_state:ok`。再把 7002 拉起来，它会以从节点身份重新加入，并开始同步新主的数据。

演练的通过判据只有一条：**杀掉一个主之后，读写还能落到别的节点继续工作**。如果集群直接整体不可用，通常是可用主节点不足（只剩不到半数主节点活着），或者从节点压根没和主节点配上。

### 判断表：这些现象怎么读

| 现象 | 含义 | 下一步 |
| --- | --- | --- |
| `cluster_state:fail` | 可用槽不足，写入被拒绝 | 先看 `cluster nodes` 有几个 fail，再决定恢复还是重建 |
| 只有 `MOVED`，没有报错 | 正常重定向 | 客户端改用集群模式，或按提示重连 |
| 某个键总是打到同一节点 | 只用了单键、没有分片 | 用键前缀分散热点，别指望集群自动均衡 |
| 从节点长期 `connecting` | 节点间总线端口不通 | 检查 17000+ 端口与 `bind`，不是改密码能解决的 |
| 加了节点但槽没迁 | 只加节点没做重分片 | `redis-cli --cluster reshard` 指定迁多少槽、给谁 |

### 本章要点

- 三主三从最少六个实例，槽固定 16384，按主节点数均分
- `cluster-enabled yes` 与 `cluster-config-file` 是集群模式的开关与身份文件
- `MOVED` 是重定向不是故障，客户端要能跟随；`ASK` 只对单次查询有效
- 杀主后看从节点是否升主、`cluster_state` 是否仍为 ok
- 单机六实例只适合实验，生产必须跨机器分散节点
