---
title: Kafka 深入：分区、副本与顺序到底怎么保证
module: 进阶篇
summary: 分区是并行单位、副本是可靠单位、ISR 是"可信副本集合"，三者的关系决定了吞吐、顺序与不丢消息的条件。
minutes: 55
---

## 一、先弄懂它是什么

**Kafka 的三个概念各自负责一件事，混在一起就会答错面试题。**

```
Topic     逻辑分类（一列消息的集合）
Partition 物理并行单位（一个 topic 切成 N 个有序日志）
Replica   可靠性单位（每个分区有 leader + follower，共 replication.factor 份）
```

**这解释了三件事**：

```
① 为什么 topic 只有 1 个分区时无论加多少消费者都只能串行消费
② 为什么"全局有序"做不到，只能做到"分区内有序"
③ 为什么副本数设 1 就等于放弃可靠性
```

### 分区内有序的唯一条件

```
同一 key → 同一分区 → 分区内按写入顺序追加 → 消费者按位点顺序读
```

**所以"订单状态乱序"的根因永远是**：消息 key 不是订单号（或为空被轮询分配到不同分区）。

### ISR 与 acks 的关系

```
ISR（In-Sync Replicas）：与 leader 保持同步的副本集合
acks=0   发出即认为成功（可能丢）
acks=1   leader 写入即成功（leader 挂了可能丢）
acks=all 所有 ISR 都写入才成功（配合 min.insync.replicas 才真正不丢）
```

**关键组合**：

```
replication.factor=3 + min.insync.replicas=2 + acks=all
→ 允许 1 台 broker 挂掉仍可写、不丢已确认消息
```

`min.insync.replicas=2` 意味着"只剩 1 个 ISR 时拒绝写入"——**这是防止脑裂写丢数据的开关**。

### 位点（offset）与投递语义

```
自动提交（enable.auto.commit=true）→ 可能丢：还没处理完就提交了
手动提交（处理成功后再 commitSync）→ 至少一次
幂等 + 手动提交 → 业务上的恰好一次
```

**判据**："重启后消息少了一段" → 自动提交把未处理的消息位点提前了。

### 分区数与吞吐的关系

```
吞吐 ≈ 分区数 × 单分区消费能力（受限于磁盘/网络/下游）
分区数过多：元数据压力、rebalance 变慢、单分区文件过多
经验：单分区 10~50MB/s；按目标吞吐倒推分区数，再留 1.5 倍余量
```

## 二、动手：验证顺序与 ISR

```bash
# 1) 建一个 3 分区 topic
docker exec -it kafka kafka-topics.sh --create \
  --topic orders --partitions 3 --replication-factor 1 \
  --bootstrap-server localhost:9092

# 2) 用同一个 key 发 6 条，观察落的分区
for i in 1 2 3 4 5 6; do
  echo "o-1,item$i" | docker exec -i kafka kafka-console-producer.sh \
    --topic orders --property "parse.key=true" --property "key.separator=," \
    --bootstrap-server localhost:9092
done

# 3) 看每个分区的位点
docker exec -it kafka kafka-run-class.sh kafka.tools.GetOffsetShell \
  --broker-list localhost:9092 --topic orders
```

```bash
# 4) 单分区消费，验证分区内严格有序
docker exec -it kafka kafka-console-consumer.sh --topic orders \
  --partition 0 --from-beginning --bootstrap-server localhost:9092
```

**观察点**：6 条同 key 消息全部落在同一个分区（GetOffsetShell 里只有一个分区 offset=6），消费顺序与发送顺序一致。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 消费延迟持续上涨 | 分区数不足/单条处理慢 | 分区数、消费线程、下游耗时 |
| 消息顺序错乱 | key 为空或分区数被改 | 生产者 key、分区策略 |
| 生产端频繁超时 | ISR 不足（副本挂了/min.insync 太高） | `UnderReplicatedPartitions` |
| 重启后消息丢失 | 自动提交位点提前 | `enable.auto.commit` |
| 消费组频繁 rebalance | 消费者数 > 分区数 / 心跳超时 | `max.poll.interval.ms` |
| 磁盘暴涨 | 保留策略未设 / 压缩未开 | `retention.ms`、`compression.type` |

## 四、五个坑

1. **改分区数"扩容"**：key 的 hash 取模变化，历史顺序被打乱。
2. **acks=1 却以为不丢**：leader 磁盘坏了就没了。
3. **消费者的处理时间超过 `max.poll.interval.ms`**：被踢出组，反复 rebalance。
4. **一个消费组开 10 个消费者但只有 3 个分区**：7 个空转。
5. **不设 retention**：日志无限增长，磁盘打满。

## 五、检查清单

```
[ ] 消息 key = 业务主键，保证分区内有序
[ ] replication.factor ≥ 3，min.insync.replicas ≥ 2，acks=all
[ ] 手动提交位点，处理成功后再 commit
[ ] 消费者处理耗时 < max.poll.interval.ms
[ ] 分区数按吞吐倒推，扩容前评估顺序影响
[ ] retention 与压缩策略明确
```
