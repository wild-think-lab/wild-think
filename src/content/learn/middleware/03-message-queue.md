---
title: 消息队列是什么：三种投递语义与积压的本质
module: 熟练篇
summary: 队列与日志的差别、至少一次与恰好一次到底怎么做到、为什么会出现重复与乱序，再动手装 RabbitMQ 验证死信与预取。
minutes: 60
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「middleware」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

消息队列是生产者与消费者之间的缓冲与解耦层。不用 MQ，A 直接调 B，B 慢或挂 A 也跟着慢或挂，重试逻辑压在自己身上；用 MQ，A 投一条消息立刻返回，B 按自己的速度消费。它解决三件事：削峰，瞬时高并发写进队列，消费者按自身能力慢慢处理；解耦，生产者不需要知道消费者有几个、在哪；异步，把必须立刻完成降级为最终会完成。这一章讲队列与日志模型差别、三种投递语义、重复与乱序成因、积压本质，再动手验证 RabbitMQ 死信与预取。Kafka 深度与流式计算在对应章节，这里聚焦基础语义。

### 队列模型与日志模型

| 模型 | 代表 | 消费后消息在哪 | 多个消费者 |
| --- | --- | --- | --- |
| 队列（Broker 推送拉取后删除） | RabbitMQ | 被消费即删除 | 竞争同一条消息，一条只给一人 |
| 日志（追加写，按 offset 读） | Kafka / RocketMQ | 保留 N 天，谁读都不删 | 各自维护 offset，一条能给多方 |

这个差别决定适合场景：任务分发，一条任务只能被一个工人做，队列模型更自然；事件广播与流式处理，多个系统都要这份数据，日志模型更自然。

### 三种投递语义

```
至多一次 at-most-once：先 ack 再处理，快，可能丢
至少一次 at-least-once：先处理再 ack，不丢，可能重复，生产默认
恰好一次 exactly-once：需事务或幂等加去重，成本最高
```

关键判断：恰好一次在跨系统场景里几乎都是至少一次加消费端幂等实现的，而不是 MQ 单方面保证。幂等做法是消息带业务唯一键，如 order_id 加事件类型，消费端先查去重表再处理。

### 为什么顺序会乱

```
① 多分区多队列：同一业务两条消息进不同分区，各自并行消费，顺序丢失
② 多消费者：同一队列被两个消费者抢，处理完成顺序不确定
③ 失败重试：第一条失败重投，第二条已经成功，顺序倒置
```

保证顺序的唯一可靠做法：同一业务键路由到同一分区，且该分区只有一个消费者在跑，失败就停住不跳过。

### 积压是怎么形成的

```
形成：生产速率大于消费速率，消费者变慢、下游数据库慢、代码里有 sleep
表现：lag 或 queue depth 持续上升，内存或磁盘被填满
```

救急手段按代价排序：扩容消费者，前提是分区数够，否则加机器也没用；提高批量与并发，调 batch size 与 prefetch；降级跳过非关键消息保住核心链路；丢弃最旧数据，明确业务可接受才做。Kafka 的 consumer_lag 在涨但消费者 CPU 不高，多半是下游阻塞，如 DB 慢查询、同步 HTTP 调用，不是消费者不够。

### RabbitMQ 关键概念

```
Exchange 交换机：决定消息投到哪些队列，direct/topic/fanout/headers
Binding 绑定：队列与交换机之间的路由规则
Queue 队列：真正存消息
ack 手动确认：消费完才删，防丢
prefetch 预取数量：一次给消费者多少条未确认消息，防囤一堆
DLX 死信交换机：被拒绝、过期、超限的消息去哪
quorum queue 仲裁队列：Raft 复制，替代老式镜像队列
```

### 日志模型对照与选型

| 概念 | Kafka | RocketMQ |
| --- | --- | --- |
| 存储单位 | partition 分区 | queue 队列，底层单一 CommitLog |
| 副本同步 | ISR 同步副本集 | 主从同步或异步 |
| 可靠性旋钮 | acks=0/1/all 加 min.insync.replicas | 同步刷盘或异步刷盘 |
| 顺序 | 分区内有序 | 队列内有序 |
| 事务消息 | 幂等生产者加事务 | 原生半消息加回查 |
| 延迟消息 | 需自行实现 | 内置多个延迟等级 |

选型上：任务分发加路由灵活加管理界面选 RabbitMQ；高吞吐加事件留存加多消费方选 Kafka；延迟消息加事务消息加国内生态选 RocketMQ；数据量很小只要个缓冲，甚至 Redis Stream 或数据库表就够。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 削峰 | 队列缓冲瞬时高并发，消费者匀速处理 |
| 解耦 | 生产者不感知消费者数量与位置 |
| 队列模型 | 消费即删，一条消息竞争给一人 |
| 日志模型 | 追加保留，多方按 offset 各读各的 |
| 至少一次 | 先处理再 ack，不丢但可能重复 |
| 幂等键 | 业务唯一键，消费端去重防重复处理 |
| 积压 | 生产快于消费，lag 持续上升 |
| 死信 | 被拒绝、过期、超限消息的去处 |

合格 MQ 设计与把队列当数据库的差别在模型选对、语义想清、幂等落地、顺序按键路由、积压看下游：

- 合格：按任务分发或广播选队列或日志模型，至少一次加幂等键，同键同分区单消费者，积压先查下游阻塞，队列有 TTL 与死信。
- 不合格：开自动 ack 丢消息，无幂等重复扣款，多分区乱序不处理，只加消费者不加分区，无上限磁盘被写满。

**底线：队列消费即删、日志按 offset 多方读；生产默认至少一次，恰好一次靠幂等去重；顺序敏感同键同分区单消费者；积压先分是消费者不够还是下游阻塞；队列要有 TTL、长度上限与死信；消息不是业务存储。**

## 二、动手：装 RabbitMQ 并验证三个行为

1. 启动 RabbitMQ：

```bash
docker run -d --name rabbit -p 5672:5672 -p 15672:15672 \
  -e RABBITMQ_DEFAULT_USER=admin -e RABBITMQ_DEFAULT_PASS=admin123 \
  rabbitmq:3-management
# 预期：管理界面可访问 http://服务器IP:15672
```

**验证一：手动 ack 与预取。** 建队列投 10 条，观察 Unacked 随 prefetch 变化：

```bash
docker exec rabbit rabbitmqadmin -u admin -p admin123 declare queue name=demo durable=true
for i in $(seq 1 10); do
  docker exec rabbit rabbitmqadmin -u admin -p admin123 publish exchange=amq.default routing_key=demo payload="msg-$i"
done
docker exec rabbit rabbitmqctl list_queues name messages messages_unacknowledged
# 预期：prefetch 过大而消费者少，未确认消息被单实例预占，其它消费者饿死
```

**验证二：死信队列。** 建死信交换机与死信队列，给业务队列配死信参数：

```bash
docker exec rabbit rabbitmqadmin -u admin -p admin123 declare exchange name=dlx type=direct
docker exec rabbit rabbitmqadmin -u admin -p admin123 declare queue name=dead durable=true
docker exec rabbit rabbitmqadmin -u admin -p admin123 declare binding source=dlx destination=dead routing_key=dead
```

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
# 预期：消息 TTL 过期被转进死信队列，对应超时未支付订单的处理
```

**验证三：消费者崩溃后的重投。** 杀掉不 ack 的消费者，观察未确认消息重新入队：

```bash
docker exec rabbit rabbitmqctl list_queues name messages messages_unacknowledged consumers
# 预期：未确认消息重新入队，messages_unacknowledged 归零、messages 回升，即至少一次与重复来源
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 消费端收到重复消息 | 至少一次语义加 ack 前失败 | 是否有业务去重键 |
| 顺序错乱 | 多分区多消费者并行 | 分区数、消费者数与路由键 |
| 队列堆积但消费者空闲 | prefetch 过大被单实例囤住 | messages_unacknowledged 分布 |
| 消息消失 | 自动 ack 加处理失败 | 是否开了 autoAck |
| 磁盘被写满 | 消息无 TTL 或无长度上限 | 队列参数与保留策略 |
| 消费者一直重启 | 处理超时被踢或内存超限 | 日志里的失败原因与超时配置 |
| 消费者多于分区却有空转 | 分区数不足，多余实例无消息可分 | 核对分区数与消费者实例数 |
| 死信队列持续堆积无人看 | 死信未接告警或巡检 | 死信队列消费者与告警规则 |

## 四、五个坑

1. **开自动 ack**
   现象：进程一崩消息永久丢，连排查机会都没有。
   原因：先确认再处理，确认后消息即删。
   怎么避免：用手动 ack，处理完再确认，失败不确认由 Broker 重投。

2. **不设 TTL 与最大长度**
   现象：下游停一天，磁盘就爆。
   原因：队列无保留上限，消息无限堆积。
   怎么避免：每个队列配 TTL 与最大长度，超限进死信。

3. **把 MQ 当数据库用**
   现象：消息被长期当作业务存储依赖。
   原因：混淆消息缓冲与持久存储。
   怎么避免：消息保留天数是运维参数，业务数据落数据库，MQ 只做异步缓冲。

4. **消费者无幂等**
   现象：重复投递造成重复扣款、重复发货。
   原因：至少一次语义下重复是常态。
   怎么避免：消息带业务唯一键，消费端先查去重表再处理。

5. **只扩容消费者不加分区**
   现象：多出来的消费者实例完全空转。
   原因：Kafka 消费者数超过分区数，多余实例分不到消息。
   怎么避免：先核对分区数，分区够再扩消费者，顺序敏感场景另算。

## 五、检查清单

```
[ ] 明确写了能否接受重复，并落成幂等键
[ ] 手动 ack 加合理 prefetch，按处理耗时调
[ ] 每个队列有 TTL 与最大长度，超限进死信
[ ] 死信队列有人看，接告警或每日巡检
[ ] 顺序敏感的 topic 用同一路由键且单消费者
[ ] 积压有监控 lag 或 queue depth，并有扩容预案
[ ] 能区分队列模型与日志模型的适用场景
[ ] 理解恰好一次多由至少一次加幂等实现
[ ] 知道分区数决定可并行消费的消费者上限
[ ] 在练习环境装过 RabbitMQ，验证过预取、死信与重投
```
