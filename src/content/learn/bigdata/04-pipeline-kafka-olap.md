---
title: 数据管道实战：Kafka 到 OLAP 的一条完整链路
module: 进阶篇
summary: 采集、缓冲、计算、服务四段怎么接，为什么不建议跳过消息队列，以及怎么验证"端到端不丢不重"。
minutes: 55
---

## 一、先弄懂它是什么

**一条数据管道只有四个角色，任何复杂架构都是这四个的组合。**

```
① 采集（Source）  日志/埋点/CDC → 产出事件
② 缓冲（Queue）   Kafka：解耦生产与消费，抗峰值、可重放
③ 计算（Compute） Flink/Spark：清洗、关联、聚合
④ 服务（Sink）    ClickHouse/Doris/ES/对象存储：被查询
```

**为什么中间必须有队列**：

```
解耦：上游洪峰不会打垮下游（队列当缓冲）
重放：下游逻辑改了就重跑历史，不用上游重发
多消费：一份数据被实时大屏 + 离线数仓同时消费
```

**跳过队列的代价**：上游直接写库，一旦下游变慢就反压甚至丢数据。

### Kafka 的三个关键机制

```
① 分区（Partition）：并行单位；同一 key 落同一分区 → 分区内有序，全局无序
② 副本与 ISR：leader 挂了从 ISR 选新 leader，保证不丢已确认消息
③ 消费位点（offset）：由消费者提交，决定"至少一次"还是"至多一次"
```

**判据**："同一订单的事件顺序乱了" → 消息 key 不是订单号，被分到不同分区。

### 端到端不丢不重的四个条件

```
生产端：acks=all（或 -1）+ 重试
存储端：replication.factor ≥ 3，min.insync.replicas ≥ 2
消费端：手动提交 offset（处理成功后再提交）
写入端：幂等（按主键 upsert / 去重表）
```

**缺任意一条都只能做到 at-least-once**，业务上必须靠幂等兜住重复。

### 流处理的三个时间概念与 watermark

```
事件时间（event time）：数据里的发生时刻
摄入时间（ingestion）：进入系统时刻
处理时间（processing）：算子执行时刻

watermark = "我认为事件时间不会早于这个点"
→ 超过 watermark 的迟到数据被丢弃或进侧输出
```

**判据**："窗口统计比明细少" → watermark 设太激进，迟到数据被丢。

### 维表关联的两种做法

```
广播维表（小表，变化少）→ 内存里 join，快
异步查询维表（大表/高频变化）→ 带本地缓存 + 超时降级
```

### 落地格式

```
Parquet/ORC：列存 + 压缩，适合分析（不可追加更新）
Iceberg/Hudi：支持 upsert 与时间旅行，适合 CDC 入湖
ClickHouse/Doris：面向查询，导入即建索引
```

## 二、动手：本地跑通"Kafka → 计算 → ClickHouse"

```yaml
# docker-compose.yml（精简版）
services:
  kafka:
    image: bitnami/kafka:3.6
    ports: ["9092:9092"]
    environment:
      KAFKA_CFG_NODE_ID: "0"
      KAFKA_CFG_PROCESS_ROLES: "controller,broker"
      KAFKA_CFG_LISTENERS: "PLAINTEXT://:9092,CONTROLLER://:9093"
      KAFKA_CFG_CONTROLLER_QUORUM_VOTERS: "0@kafka:9093"
      KAFKA_CFG_ADVERTISED_LISTENERS: "PLAINTEXT://localhost:9092"
  clickhouse:
    image: clickhouse/clickhouse-server:24.3
    ports: ["8123:8123", "9000:9000"]
```

```bash
docker compose up -d
docker exec -it $(docker ps -qf name=kafka) kafka-topics.sh --create \
  --topic orders --partitions 3 --replication-factor 1 --bootstrap-server localhost:9092

# 生产三条订单事件
for i in 1 2 3; do
  echo "{\"order_id\":\"o$i\",\"uid\":\"u1\",\"amount\":$((i*10))}" | \
  docker exec -i $(docker ps -qf name=kafka) kafka-console-producer.sh \
    --topic orders --bootstrap-server localhost:9092
  sleep 1
done
```

```sql
-- ClickHouse 建表 + 用 Kafka 引擎直连（最省事的一条链路）
CREATE TABLE orders_queue (
  order_id String, uid String, amount UInt32
) ENGINE = Kafka
SETTINGS kafka_broker_list='kafka:9092', kafka_topic_list='orders',
         kafka_group_name='ch_consumer', kafka_format='JSONEachRow';

CREATE TABLE orders (
  order_id String, uid String, amount UInt32, ts DateTime DEFAULT now()
) ENGINE = MergeTree ORDER BY (uid, order_id);

CREATE MATERIALIZED VIEW mv_orders TO orders AS SELECT * FROM orders_queue;

SELECT uid, sum(amount) FROM orders GROUP BY uid;
```

**观察点**：物化视图把 Kafka 当"流表"，写入 MergeTree 后即可查询；`ORDER BY (uid, order_id)` 决定主键索引，查询按 uid 聚合时最快。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 消费延迟持续上涨 | 消费能力 < 生产速率 | 分区数、消费并行度、单条处理耗时 |
| 数据重复 | offset 提前提交 / 无幂等 | 提交时机、主键 upsert |
| 数据丢失 | acks 未设 all / 副本不足 | 生产端与 broker 配置 |
| 顺序错乱 | key 为空或分区数变化 | 消息 key、分区策略 |
| 窗口结果偏小 | watermark 过激 | 迟到数据比例、侧输出 |
| 查询越来越慢 | 小文件/分区过多 | 合并策略、分区粒度 |

## 四、五个坑

1. **一个 topic 只给 1 个分区**：所有消费串行，吞吐上不去。
2. **自动提交 offset**：处理失败也算消费成功，静默丢数据。
3. **用处理时间做窗口**：重启后结果不可复现。
4. **维表每次全量查库**：QPS 打爆数据库，必须缓存。
5. **入湖不分区和压缩**：查询扫全量，成本爆炸。

## 五、检查清单

```
[ ] 消息 key = 业务主键，保证分区内有序
[ ] 生产 acks=all，副本 ≥ 3，ISR ≥ 2
[ ] 消费端手动提交，处理成功后再 commit
[ ] 写入端幂等（主键 upsert / 去重表）
[ ] watermark 与迟到策略有明确配置与监控
[ ] 有端到端核对：上游条数 vs 下游条数
```
