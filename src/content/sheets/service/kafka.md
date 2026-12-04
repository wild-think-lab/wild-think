---
title: Kafka 速查
summary: 集群运维命令、消费者组积压逐层定位、topic 管理、副本与 ISR 关键参数、监控指标阈值与常见故障判断。
group: 中间件与服务
order: 2
tags: [kafka, 消息队列, 运维]
---

### 命令入口与 Topic 管理

```bash
# 2.x/3.x 统一用 --bootstrap-server
BOOT="kafka1:9092,kafka2:9092,kafka3:9092"

kafka-topics.sh            # topic 管理
kafka-consumer-groups.sh   # 消费组
kafka-console-producer.sh  # 生产测试
kafka-console-consumer.sh  # 消费测试
kafka-configs.sh           # 动态改配置
```

```bash
# 建 topic：12 分区、3 副本、保留 7 天
kafka-topics.sh --bootstrap-server $BOOT --create \
  --topic order.created --partitions 12 --replication-factor 3 \
  --config retention.ms=604800000

kafka-topics.sh --bootstrap-server $BOOT --list                       # 列表
kafka-topics.sh --bootstrap-server $BOOT --describe --topic order.created  # 分区/副本/ISR
kafka-topics.sh --bootstrap-server $BOOT --alter --topic order.created --partitions 24  # 只能增不能减
kafka-topics.sh --bootstrap-server $BOOT --delete --topic obsolete     # 删 topic
```

加分区会让 key 的 hash 落到不同分区，同 key 的顺序被打乱；扩容分区前要评估顺序性要求。

### 消费组排查（输出怎么读）

```bash
kafka-consumer-groups.sh --bootstrap-server $BOOT --list
kafka-consumer-groups.sh --bootstrap-server $BOOT \
  --describe --group order-consumer
```

describe 输出列含义：

| 列 | 含义 |
| --- | --- |
| `CURRENT-OFFSET` | 当前消费到的位置 |
| `LOG-END-OFFSET` | 该分区最新消息位置 |
| `LAG` | 两者差值，正数即积压；为空说明组没在消费 |
| `CONSUMER-ID` | 消费成员，为空表示组已下线 |

`LAG` 持续上涨先区分是消费慢（处理逻辑重、并发不够）还是消费者崩了；单分区 lag 高先看该分区是否热点。

```bash
# 重置 offset（谨慎：会重复或丢消息），必须先停掉消费者
kafka-consumer-groups.sh --bootstrap-server $BOOT --group order-consumer \
  --topic order.created --reset-offsets --to-earliest --execute
```

### 常用组合

```bash
# ① 积压逐层定位：先看哪个分区 lag 高，再查 ISR 与副本，最后看 broker 端
kafka-consumer-groups.sh --bootstrap-server $BOOT --describe --group order-consumer
kafka-topics.sh --bootstrap-server $BOOT --describe --topic order.created
# 看 Isr 列表是否缺副本、Leader 分布是否集中在单 broker

# ② 生产/消费连通性测试
kafka-console-producer.sh --bootstrap-server $BOOT --topic test \
  --property parse.key=true --property key.separator=:
kafka-console-consumer.sh --bootstrap-server $BOOT --topic test \
  --from-beginning --property print.key=true --max-messages 10

# ③ 动态改 topic 级配置并复核
kafka-configs.sh --bootstrap-server $BOOT --entity-type topics \
  --entity-name order.created --alter \
  --add-config retention.ms=259200000,cleanup.policy=delete
kafka-configs.sh --bootstrap-server $BOOT --entity-type topics \
  --entity-name order.created --describe

# ④ 巡检：全部 topic 副本是否齐全 + 所有消费组积压 + 磁盘
kafka-topics.sh --bootstrap-server $BOOT --describe | grep -E "Isr:|Leader:"
kafka-consumer-groups.sh --bootstrap-server $BOOT --all-groups --describe
du -sh /data/kafka-logs/*
```

### 关键参数

```properties
# broker 副本与写入
default.replication.factor=3
min.insync.replicas=2
unclean.leader.election.enable=false

# 日志保留
log.retention.hours=72
log.segment.bytes=1073741824

# 生产者
acks=all                  # 所有 ISR 确认（最安全）
retries=3
enable.idempotence=true  # 幂等，防重试导致重复
linger.ms=5
batch.size=16384

# 消费者
group.id=order-consumer
auto.offset.reset=earliest
enable.auto.commit=false  # 处理成功后再手动提交
max.poll.records=100
max.poll.interval.ms=900000
session.timeout.ms=45000
heartbeat.interval.ms=15000
```

`enable.idempotence=true` 会强制 `acks=all`；两者要一起理解。`min.insync.replicas` 与 `acks=all` 必须配套：ISR 少于阈值时生产者应收到错误而不是静默丢数据。

### 监控指标与故障判断

| 指标 | 阈值 | 含义 |
| --- | --- | --- |
| UnderReplicatedPartitions | >0 持续 5 分钟 | 副本不同步 |
| OfflinePartitionsCount | >0 | 分区不可用 |
| ActiveControllerCount | ≠1 | 脑裂或多 controller |
| RequestHandlerAvgIdlePercent | <30% | broker 忙 |
| LogFlushTime | 突增 | 磁盘慢 |

| 现象 | 判断 | 处理方向 |
| --- | --- | --- |
| 消费者 LAG 持续涨 | 消费慢或崩 | 看 consumer 日志、加并发、查处理耗时 |
| 生产端超时 | ISR 不足 | 查 UnderReplicated、磁盘与网络 |
| 频繁 rebalance | 心跳/处理超时 | 调 `max.poll.interval`、减小单批记录 |
| 磁盘满 | 保留过大 | 缩短 retention 或扩容磁盘 |
| 分区不可用 | broker 不足 | 恢复 broker，等 ISR 补齐 |

### 判据表

| 现象 | 先看什么 | 结论 |
| --- | --- | --- |
| 积压只在个别分区 | 该分区 Leader/ISR 与 key 分布 | 热点分区或副本掉队，不是全组问题 |
| 组里没有消费成员 | `CONSUMER-ID` 为空 | 消费者已下线，先重启再谈调参 |
| 副本长期不同步 | UnderReplicatedPartitions | 从副本 IO/网络慢，别只调生产者 |
| 生产写入被拒 | ISR 数与 `min.insync.replicas` | 副本不足触发保护，不是客户端 bug |
| 频繁 rebalance | poll 间隔与会话超时 | 单批处理太久，拆批或放宽间隔 |

### 五个坑

1. **`min.insync.replicas` 与 `acks=all` 不配套**：只配 `acks=all` 却把 ISR 阈值设低，副本掉队时仍可能丢数据；两者要按可靠性目标一起定。
2. **重置 offset 不停消费者**：运行中的消费者会与重置动作冲突，导致提交位置混乱；必须先停组再 `--reset-offsets --execute`。
3. **幂等与事务前提被破坏**：`enable.idempotence=true` 要求 `acks=all`、`retries>0`；手动关掉其中之一，重试去重就失效。
4. **误以为加分区能提升顺序**：同 key 消息扩分区后 hash 落点变化，顺序被打散；要求严格顺序的 key 不要轻易扩分区。
5. **`unclean.leader.election` 误开**：允许落后副本当 Leader 会丢已确认消息；生产环境保持 `false`，宁可分区不可用也不选脏 Leader。
