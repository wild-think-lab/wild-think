---
title: 消息队列是什么：三种投递语义与积压的本质
module: 熟练篇
summary: 队列与日志的差别、至少一次与恰好一次到底怎么做到、为什么会出现重复与乱序，再动手装 RabbitMQ 验证死信与预取。
minutes: 60
---

## 一、先弄懂它是什么

**消息队列 = 生产者与消费者之间的缓冲与解耦层。**

```
不用 MQ：A 直接调 B → B 慢/挂，A 也慢/挂；A 要重试，逻辑在自己身上
用 MQ  ：A 投一条消息 → 立刻返回；B 按自己的速度消费
```

**它解决三件事**：

```
① 削峰：瞬时 10000 QPS 写进队列，消费者按 2000 QPS 慢慢处理
② 解耦：生产者不需要知道消费者有几个、在哪
③ 异步：把"必须立刻完成"降级为"最终会完成"
```

### 队列模型与日志模型（最根本的区别）

| 模型 | 代表 | 消费后消息在哪 | 多个消费者 |
| --- | --- | --- | --- |
| 队列（Broker 推送/拉取后删除） | RabbitMQ | 被消费即删除 | 竞争同一条消息（一条只给一个人） |
| 日志（追加写，按 offset 读） | Kafka / RocketMQ | 保留 N 天，谁读都不删 | 各自维护 offset（一条能给多方） |

**这个差别决定了它们适合什么**：

```
任务分发（一条任务只能被一个工人做）→ 队列模型更自然
事件广播/流式处理（多个系统都要这份数据）→ 日志模型更自然
```

### 三种投递语义（先把词搞清楚）

```
至多一次（at-most-once）  先 ack 再处理 → 快，可能丢
至少一次（at-least-once） 先处理再 ack → 不丢，可能重复（生产默认）
恰好一次（exactly-once）  需要事务或幂等 + 去重 → 成本最高
```

**关键判断**："恰好一次"在跨系统场景里几乎都是**"至少一次 + 消费端幂等"**实现的，而不是 MQ 单方面保证。

```
幂等的做法：消息带业务唯一键（order_id + 事件类型），消费端先查去重表再处理
```

### 为什么顺序会乱

```
① 多分区/多队列：同一业务的两条消息进了不同分区，各自并行消费 → 顺序丢失
② 多消费者：同一队列被两个消费者抢，处理完成顺序不确定
③ 失败重试：第一条失败重投，第二条已经成功 → 顺序倒置
```

**保证顺序的唯一可靠做法**：同一业务键路由到同一分区，且该分区只有一个消费者在跑，失败就停住（不跳过）。

### 积压是怎么形成的，怎么救

```
形成：生产速率 > 消费速率（消费者变慢、下游数据库慢、代码里有 sleep）
表现：lag / queue depth 持续上升，内存或磁盘被填满
```

```
救急手段（按代价排序）：
① 扩容消费者（前提：分区数够，否则加机器也没用）
② 提高批量与并发（batch size、prefetch）
③ 降级：跳过非关键消息，先保住核心链路
④ 丢弃最旧数据（明确业务可接受才做）
```

**判据**：Kafka 的 `consumer_lag` 在涨但消费者 CPU 不高 → 多半是下游阻塞（DB 慢查询、同步 HTTP 调用），不是"消费者不够"。

### RabbitMQ 的关键概念（部署实验用它）

```
Exchange  交换机：决定消息投到哪些队列（direct/topic/fanout/headers）
Binding   绑定：队列与交换机之间的路由规则
Queue     队列：真正存消息
ack       手动确认：消费完才删，防丢
prefetch  预取数量：一次给消费者多少条未确认消息（防"一个消费者囤一堆"）
DLX       死信交换机：被拒绝/过期/超限的消息去哪
quorum queue 仲裁队列：Raft 复制，替代老式镜像队列
```

### Kafka / RocketMQ 的关键概念（对照用）

| 概念 | Kafka | RocketMQ |
| --- | --- | --- |
| 存储单位 | partition（分区） | queue（队列），底层单一 CommitLog |
| 副本同步 | ISR（in-sync replicas） | 主从同步/异步 |
| 可靠性旋钮 | `acks=0/1/all` + `min.insync.replicas` | 同步刷盘/异步刷盘 |
| 顺序 | 分区内有序 | 队列内有序 |
| 事务消息 | 支持（幂等生产者 + 事务） | 原生半消息 + 回查 |
| 延迟消息 | 需自行实现 | 内置 18 个延迟等级 |

**选型判据**：

```
要"任务分发 + 路由灵活 + 管理界面" → RabbitMQ
要"高吞吐 + 事件留存 + 多消费方"   → Kafka
要"延迟消息 + 事务消息 + 国内生态" → RocketMQ
数据量很小、只要个缓冲          → 甚至 Redis Stream / 数据库表就够
```

## 二、动手：装 RabbitMQ 并验证三个行为

```bash
docker run -d --name rabbit -p 5672:5672 -p 15672:15672 \
  -e RABBITMQ_DEFAULT_USER=admin -e RABBITMQ_DEFAULT_PASS=admin123 \
  rabbitmq:3-management
```

开启管理界面（默认已开）：浏览器访问 `http://服务器IP:15672`。

### 验证一：手动 ack 与预取

```bash
# 建队列并投 10 条
docker exec rabbit rabbitmqadmin -u admin -p admin123 declare queue name=demo durable=true
for i in $(seq 1 10); do
  docker exec rabbit rabbitmqadmin -u admin -p admin123 publish exchange=amq.default routing_key=demo payload="msg-$i"
done
docker exec rabbit rabbitmqctl list_queues name messages messages_unacknowledged
```

在管理界面看 "Unacked" 数量随 `prefetch` 变化——**prefetch 设成 100 而消费者只有 1 个，就会看到 100 条全被"预占"，其它消费者饿死**。

### 验证二：死信队列

```bash
docker exec rabbit rabbitmqadmin -u admin -p admin123 declare exchange name=dlx type=direct
docker exec rabbit rabbitmqadmin -u admin -p admin123 declare queue name=dead durable=true
docker exec rabbit rabbitmqadmin -u admin -p admin123 declare binding source=dlx destination=dead routing_key=dead
```

建一个带死信参数的队列（用 `rabbitmqadmin` 传 arguments 较麻烦，用 HTTP API 更清楚）：

```bash
curl -u admin:admin123 -X PUT http://127.0.0.1:15672/api/queues/%2F/order \
 -H 'content-type: application/json' -d '{
   "durable": true,
   "arguments": {
     "x-dead-letter-exchange": "dlx",
     "x-dead-letter-routing-key": "dead",
     "x-message-ttl": 5000,
     "x-max-length": 100
   }
 }'
```

投一条消息进 `order`，等 5 秒，再查 `dead` 队列——**消息因 TTL 过期被转进死信队列**，这就是"超时未支付订单"的标准实现方式。

### 验证三：消费者崩溃后的重投

```bash
docker exec rabbit rabbitmqctl list_queues name messages messages_unacknowledged consumers
```

杀掉消费者进程（不 ack），几秒后 `messages_unacknowledged` 归零、`messages` 回升——**未确认消息被重新入队**，这是"至少一次"的来源，也是重复消费的来源。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 消费端收到重复消息 | 至少一次语义 + ack 前失败 | 是否有业务去重键 |
| 顺序错乱 | 多分区/多消费者并行 | 分区数与消费者数、路由键 |
| 队列堆积且消费者空闲 | prefetch 过大被单实例囤住 | `messages_unacknowledged` 分布 |
| 消息"消失" | 自动 ack + 处理失败 | 是否开了 `autoAck=true` |
| 磁盘被写满 | 消息无 TTL / 无长度上限 | 队列参数与保留策略 |
| 消费者一直重启 | 处理超时被踢 / 内存超限 | 日志里的 `PRECONDITION_FAILED` |

## 四、五个坑

1. **开自动 ack**：进程一崩，消息就永久丢，连排查的机会都没有。
2. **不设 TTL 与最大长度**：下游停一天，磁盘就爆。
3. **把 MQ 当数据库用**：消息保留几天是运维参数，不是业务存储。
4. **消费者无幂等**：重复投递直接造成重复扣款、重复发货。
5. **只扩容消费者不加分区**：Kafka 里消费者数超过分区数，多出来的实例完全空转。

## 五、检查清单

```
[ ] 明确写了"能接受重复吗"，并落成幂等键
[ ] 手动 ack + 合理 prefetch（一般 10–100，按处理耗时调）
[ ] 每个队列都有 TTL 与最大长度，超限进死信
[ ] 死信队列有人看（告警或每日巡检）
[ ] 顺序敏感的 topic 用同一路由键，且单消费者
[ ] 积压有监控（lag / queue depth），并有扩容预案
```
