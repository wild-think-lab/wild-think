---
title: Kafka 深入：分区、副本与顺序到底怎么保证
module: 进阶篇
summary: 分区是并行单位、副本是可靠单位、ISR 是"可信副本集合"，三者的关系决定了吞吐、顺序与不丢消息的条件。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「middleware」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

**Kafka 的三个概念各自负责一件事，混在一起就会答错问题。** 这一章讲分区、副本与 ISR 的关系，`acks` 与不丢消息的条件，幂等生产者与事务，消费 lag 怎么定位，以及再平衡的代价。数据库与 Redis 慢在哪在数据库中间件排错那一章，这里不展开。

```
Topic     逻辑分类（一列消息的集合）
Partition 物理并行单位（一个 topic 切成 N 个有序日志）
Replica   可靠性单位（每个分区有 leader + follower，共 replication.factor 份）
```

这解释了三件事：topic 只有 1 个分区时无论加多少消费者都只能串行；"全局有序"做不到，只能做到"分区内有序"；副本数设 1 就等于放弃可靠性。

### 分区内有序的唯一条件

```
同一 key → 同一分区 → 分区内按写入顺序追加 → 消费者按位点顺序读
```

所以"订单状态乱序"的根因永远是：消息 key 不是订单号，或为空被轮询分配到不同分区。换分区器、改分区数都会让同一 key 的落点变化，历史顺序不保证。

### ISR 与 acks 的关系

```
ISR（In-Sync Replicas）：与 leader 保持同步的副本集合
acks=0   发出即认为成功（可能丢）
acks=1   leader 写入即成功（leader 挂了可能丢）
acks=all 所有 ISR 都写入才成功（配合 min.insync.replicas 才真正不丢）
```

关键组合：

```
replication.factor=3 + min.insync.replicas=2 + acks=all
→ 允许 1 台 broker 挂掉仍可写、不丢已确认消息
```

`min.insync.replicas=2` 意味着"只剩 1 个 ISR 时拒绝写入"，这是防止脑裂写丢数据的开关。ISR 收缩到低于该值时，生产者会收到不可写异常，而不是带病写入。

### 幂等生产者与事务

```
幂等生产者：给每条消息带 PID 与序列号，重试不会产生重复消息
事务：跨分区原子写入，配合消费-处理-提交实现端到端恰好一次
```

幂等只解决单分区内的重复投递；跨分区的原子性与"消费后再生产"链路，需要事务与手动提交配合。投递语义上：自动提交可能丢；手动提交是至少一次；幂等 + 手动提交才接近业务上的恰好一次。

### 位点与投递语义

```
自动提交（enable.auto.commit=true）→ 可能丢：还没处理完就提交了
手动提交（处理成功后再 commitSync）→ 至少一次
幂等 + 手动提交 → 业务上的恰好一次
```

判据："重启后消息少了一段"，先查自动提交是否把未处理的消息位点提前了。

### 分区数、吞吐与再平衡代价

```
吞吐 ≈ 分区数 × 单分区消费能力（受限于磁盘/网络/下游）
分区数过多：元数据压力、rebalance 变慢、单分区文件过多
经验：单分区 10~50MB/s；按目标吞吐倒推分区数，再留 1.5 倍余量
```

消费者加入或离开消费组都会触发再平衡：分区被重新分配，期间消费暂停。消费者处理时间超过 `max.poll.interval.ms` 会被踢出组，反复再平衡；消费者数超过分区数，多出的实例空转。

一套合格的 Kafka 理解与一套不合格的，差别在顺序、可靠性、消费语义条件清楚：

- 合格：key=业务主键，副本/ISR/acks 组合保证不丢，手动提交，分区数按吞吐倒推，再平衡代价有数。
- 不合格：acks=1 以为不丢，自动提交，消费者数多于分区数，不设 retention，改分区数打乱历史顺序。

**底线：分区内有序靠同一 key；不丢靠副本 + ISR + acks=all；处理成功再提交；扩分区要评估顺序影响；再平衡期间消费会暂停。**

## 二、动手：查看分区副本 ISR 并定位消费 lag

1. 建一个多分区 topic，查看分区、副本与 ISR 分布：

```
$ kafka-topics.sh --bootstrap-server localhost:9092 --describe --topic orders
Topic: orders  Partition: 0  Leader: 1  Replicas: 1,2,3  Isr: 1,2,3
Topic: orders  Partition: 1  Leader: 2  Replicas: 2,3,1  Isr: 2,3,1
Topic: orders  Partition: 2  Leader: 3  Replicas: 3,1,2  Isr: 3,1
```

预期：每分区有一个 leader、副本列表与 ISR 列表；`Isr` 少于 `Replicas` 说明有副本掉线未追上，先看 `UnderReplicatedPartitions`。

2. 用同一个 key 发消息，核对落分区与位点：

```
$ for i in 1 2 3 4 5 6; do
  echo "order-1001,item$i" | kafka-console-producer.sh --topic orders \
    --property "parse.key=true" --property "key.separator=," \
    --bootstrap-server localhost:9092
done

$ kafka-run-class.sh kafka.tools.GetOffsetShell --broker-list localhost:9092 --topic orders
orders:0:6
orders:1:0
orders:2:0
```

预期：同 key 消息全部落在同一分区（这里分区 0 位点 6，其余为 0），消费顺序与发送顺序一致。

3. 查看消费组 lag，判断是消费变慢还是分区不足：

```
$ kafka-consumer-groups.sh --bootstrap-server localhost:9092 --describe --group order-consumer
GROUP           TOPIC   PARTITION  CURRENT-OFFSET  LOG-END-OFFSET  LAG
order-consumer  orders  0          1420            1600            180
order-consumer  orders  1          1388            1600            212
order-consumer  orders  2          1501            1600             99
```

预期：`LAG = LOG-END-OFFSET - CURRENT-OFFSET`；lag 持续上涨先看消费 TPS、下游耗时与是否有死信，不要一上来就扩分区。

4. 核对再平衡与消费者存活：

```
$ kafka-consumer-groups.sh --bootstrap-server localhost:9092 --describe --group order-consumer --members
CONSUMER-ID        HOST            CLIENT-ID       #PARTITIONS
consumer-1-a1b2    /10.0.2.15      consumer-1      2
consumer-2-c3d4    /10.0.2.16      consumer-2      1
```

预期：分区分配到活跃消费者；消费者数多于分区数时多余实例空转；频繁再平衡查 `max.poll.interval.ms` 与心跳配置。

**演练要求**：key=业务主键；副本 ≥3、min.insync.replicas ≥2、acks=all；手动提交；分区数按吞吐倒推；lag 按消费 TPS 定位；再平衡与消费者数核对；retention 与压缩策略明确。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 消费延迟持续上涨 | 分区数不足或单条处理慢 | 分区数、消费线程、下游耗时 |
| 消息顺序错乱 | key 为空或分区策略被改 | 生产者 key 与分区器 |
| 生产端频繁超时 | ISR 不足，副本掉线或 min.insync 太高 | UnderReplicatedPartitions 与 ISR 列表 |
| 重启后消息丢失 | 自动提交位点提前 | enable.auto.commit 与提交时机 |
| 消费组频繁 rebalance | 消费者数 > 分区数或心跳超时 | max.poll.interval.ms 与成员列表 |
| 磁盘暴涨 | 保留策略未设或压缩未开 | retention.ms 与 compression.type |
| 某分区 lag 远高于其它 | 数据倾斜，热点 key 集中 | 各分区消息量与 key 分布 |
| 副本掉线后未追上 | 副本节点故障或同步慢 | ISR 收缩记录与 broker 日志 |

## 四、五个坑

1. **改分区数"扩容"**
   现象：扩分区后同 key 消息落到不同分区，历史顺序被打乱。
   原因：key 的 hash 取模变化，新分区改变落点。
   怎么避免：扩分区前评估顺序影响，必要时新建 topic 迁移。

2. **acks=1 却以为不丢**
   现象：leader 磁盘损坏后已确认消息丢失。
   原因：只等 leader 写入，follower 未同步。
   怎么避免：可靠链路用 acks=all 配合 min.insync.replicas ≥2。

3. **处理时间超过 max.poll.interval.ms**
   现象：消费者被踢出组，反复再平衡，lag 越积越多。
   原因：单条处理太慢，超过轮询间隔阈值。
   怎么避免：缩短单条处理耗时，或调大轮询间隔，批量处理分批提交。

4. **消费者数多于分区数**
   现象：部分消费者实例一直空转，吞吐没上去。
   原因：一个分区同一时刻只能被组内一个消费者占用。
   怎么避免：消费者数不超过分区数，并行度受分区数约束。

5. **不设 retention**
   现象：日志无限增长，磁盘打满。
   原因：保留策略与压缩未配置。
   怎么避免：按业务设 retention.ms 与压缩类型，定期核对磁盘水位。

## 五、检查清单

```
[ ] 消息 key = 业务主键，保证分区内有序
[ ] replication.factor ≥3，min.insync.replicas ≥2，acks=all
[ ] 手动提交位点，处理成功后再 commit
[ ] 幂等生产者按需开启，跨分区原子性用事务
[ ] 消费者处理耗时 < max.poll.interval.ms
[ ] 分区数按吞吐倒推，扩容前评估顺序影响
[ ] 消费 lag 按消费 TPS 与下游耗时定位
[ ] 消费者数不超过分区数，空转实例已清理
[ ] retention 与压缩策略明确，磁盘水位有监控
[ ] ISR 收缩与 UnderReplicatedPartitions 有告警
```
