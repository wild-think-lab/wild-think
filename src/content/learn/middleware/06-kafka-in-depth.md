---
title: Kafka 深入：分区、副本与顺序到底怎么保证（手把手）
module: 进阶篇
summary: 从"订单事件乱序，后下的单先发货"讲起，先讲清分区是并行单位、副本是可靠单位、ISR 是可信副本集合，再动手用 KRaft 模式起一个单机 Kafka、建三分区主题、验证"同 key 同分区"、kill 一个 broker 看 ISR 收缩与消息不丢，最后用 acks 与幂等生产者把"不丢不重"落成配置。
minutes: 155
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：Kafka 3.x 需要 **Java 11+**，3.7 起建议 Java 17。

| 系统 | Java 装法 | Kafka 装法 | 备注 |
| --- | --- | --- | --- |
| Rocky 9 / Alma 9 | `dnf install -y java-17-openjdk-headless` | 下载官方 tgz 解压 | 无需 Zookeeper（KRaft） |
| Rocky 8 / Alma 8 | `dnf install -y java-11-openjdk-headless` | 下载 tgz | 同上 |
| CentOS 7 | `yum install -y java-11-openjdk-headless` | 下载 tgz | 需先装 Java 11，否则启动报 `UnsupportedClassVersionError` |
| Ubuntu 22.04 / 24.04 | `apt install -y openjdk-17-jre-headless` | 下载 tgz | 推荐 |
| Debian 12 | `apt install -y openjdk-17-jre-headless` | 下载 tgz | 推荐 |
| 任意系统 + Docker | 无需装 Java | `docker run -d -p 9092:9092 apache/kafka:3.7.0` | **最省事** |

**没有 Docker 也能做**：Kafka 是绿色压缩包，解压即用，不写系统目录。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 2GB 内存 | JVM 默认 1G 堆 |
| 磁盘 2GB | 日志段 |
| 网络 | 下载 ~110MB 压缩包 |

```bash
java -version 2>&1 | head -2
# 预期：openjdk version "11.x" 或 "17.x"（低于 11 请先升级）
mkdir -p ~/kafka-lab && cd ~/kafka-lab
```

## 一、先弄懂：三个词决定一切

### 分区 / 副本 / ISR

| 概念 | 是什么 | 决定 |
| --- | --- | --- |
| 分区（Partition） | 一个有序、只追加的日志 | **并行度上限**（一个分区只能被同组一个消费者消费） |
| 副本（Replica） | 分区的拷贝，一主多从 | **可靠性**（`replication.factor`） |
| ISR | 与 leader 保持同步的副本集合 | **能不能安全写入**（`acks=all` 要求 ISR 全写） |

### 顺序的唯一保证

```text
同一分区内 → 严格有序
不同分区   → 完全无序
```

所以"要顺序"只有两条路：**同 key 进同分区**，或**单分区**（牺牲并行）。

### 不丢消息的四个条件

| 条件 | 配置 |
| --- | --- |
| 生产者等确认 | `acks=all` |
| 重试 | `retries>0` + `enable.idempotence=true` |
| 副本够 | `replication.factor>=3`、`min.insync.replicas>=2` |
| 不用自动提交 | 手动 commit（消费侧） |

## 二、动手 A：KRaft 单机起起来

### 第 1 步：装 Java 并下载 Kafka

```bash
# 按你的发行版选一行
sudo dnf install -y java-17-openjdk-headless 2>/dev/null || \
sudo apt install -y openjdk-17-jre-headless 2>/dev/null || \
sudo yum install -y java-11-openjdk-headless
java -version 2>&1 | head -1
# 预期：openjdk version "17.x" 或 "11.x"

cd ~/kafka-lab
curl -fL -o kafka.tgz https://archive.apache.org/dist/kafka/3.7.0/kafka_2.13-3.7.0.tgz
ls -lh kafka.tgz
tar -xzf kafka.tgz
ls -d kafka_2.13-3.7.0
# 预期：压缩包约 110MB；解压出 kafka_2.13-3.7.0 目录
```

### 第 2 步：KRaft 初始化并启动

```bash
cd ~/kafka-lab/kafka_2.13-3.7.0
KID=$(bin/kafka-storage.sh random-uuid)
echo "cluster id: $KID"
bin/kafka-storage.sh format -t "$KID" -c config/kraft/server.properties 2>&1 | tail -3
# 预期：Formatting metadata directory ... 完成后出现 "Formatting is complete."
```

```bash
bin/kafka-server-start.sh -daemon config/kraft/server.properties
sleep 8
bin/kafka-topics.sh --bootstrap-server 127.0.0.1:9092 --list
# 预期：命令成功但列表为空（还没建主题）
```

| 报错 | 原因 | 处置 |
| --- | --- | --- |
| `UnsupportedClassVersionError` | Java 版本太低 | 装 Java 11/17 |
| `Address already in use` | 9092 被占 | 换端口或停旧进程 |
| `Formatting failed` | 上次残留数据 | 清空 `config/kraft` 里配的 `log.dirs` |

### 第 3 步：建主题并看分区分布

```bash
bin/kafka-topics.sh --bootstrap-server 127.0.0.1:9092 \
  --create --topic orders --partitions 3 --replication-factor 1
bin/kafka-topics.sh --bootstrap-server 127.0.0.1:9092 --describe --topic orders
# 预期：3 个分区（Partition 0/1/2），Leader 都是 0（单机唯一 broker 的 id）
```

## 三、动手 B：验证"同 key 同分区"

### 第 1 步：用带 key 的消息看分区

```bash
printf 'order-1001:create\norder-1001:pay\norder-1002:create\norder-1001:ship\n' | \
  bin/kafka-console-producer.sh --bootstrap-server 127.0.0.1:9092 --topic orders \
  --property parse.key=true --property key.separator=: > /dev/null
# 预期：无输出即成功
```

### 第 2 步：按分区读出来（关键）

```bash
bin/kafka-console-consumer.sh --bootstrap-server 127.0.0.1:9092 --topic orders \
  --from-beginning --property print.key=true --property print.partition=true --timeout-ms 5000
# 预期：order-1001 的三条落在同一个分区号上，order-1002 可能在另一个分区
```

**这就是顺序保证的实证**：只要 key 相同，`murmur2(key) % 分区数` 结果相同 → 一定同分区 → 一定有序。

```bash
bin/kafka-run-class.sh kafka.tools.GetOffsetShell --broker-list 127.0.0.1:9092 --topic orders
# 预期：三行，形如 orders:0:2 / orders:1:1 / orders:2:1（各分区消息数）
```

### 第 3 步：验证"消费者组内分区互斥"

```bash
bin/kafka-console-consumer.sh --bootstrap-server 127.0.0.1:9092 --topic orders \
  --group g1 --from-beginning --timeout-ms 4000 > g1.log 2>&1 &
sleep 1
bin/kafka-consumer-groups.sh --bootstrap-server 127.0.0.1:9092 --describe --group g1 | head -6
# 预期：CONSUMER-ID 一列只有 1 个消费者，但它占了 3 个分区
```

再起第二个消费者（同组）：

```bash
bin/kafka-console-consumer.sh --bootstrap-server 127.0.0.1:9092 --topic orders \
  --group g1 --from-beginning --timeout-ms 6000 > g2.log 2>&1 &
sleep 4
bin/kafka-consumer-groups.sh --bootstrap-server 127.0.0.1:9092 --describe --group g1 | head -8
# 预期：出现两个 CONSUMER-ID，各自分到一部分分区（Rebalance 后互不重叠）
```

| 现象 | 结论 |
| --- | --- |
| 两个消费者分到不同分区 | 分区是并行单位 |
| 分区数为 1 时第二个消费者空转 | 并行度上限 = 分区数 |
| 同组不重复消费 | 组内互斥 |

## 四、动手 C：acks、ISR 与不丢不重

### 第 1 步：看 ISR

```bash
bin/kafka-topics.sh --bootstrap-server 127.0.0.1:9092 --describe --topic orders | head -4
# 预期：Isr 列与 Replicas 列相同（单副本时都只有 0）
```

### 第 2 步：造一个 3 副本主题（需要 3 个 broker，单机用多进程模拟）

```bash
cd ~/kafka-lab/kafka_2.13-3.7.0
for id in 1 2; do
  cp config/kraft/server.properties config/kraft/broker-$id.properties
  sed -i "s#^node.id=.*#node.id=$id#" config/kraft/broker-$id.properties
  sed -i "s#^log.dirs=.*#log.dirs=/tmp/kraft-logs-$id#" config/kraft/broker-$id.properties
  sed -i "s#^listeners=.*#listeners=PLAINTEXT://:909$((id+1))#" config/kraft/broker-$id.properties
  sed -i "s#^controller.quorum.voters=.*#controller.quorum.voters=1@127.0.0.1:9094,2@127.0.0.1:9095,3@127.0.0.1:9096#" config/kraft/broker-$id.properties
done
echo "已生成 broker-1 / broker-2 配置（多 broker 实验较重，可选做）"
# 预期：打印提示；单机三 broker 需要改 controllers 端口，属进阶实验
```

**单机做 ISR 收缩更省事的办法**（推荐）：用 Docker 起三节点，或直接观察单 broker 的 `min.insync.replicas` 行为：

```bash
bin/kafka-configs.sh --bootstrap-server 127.0.0.1:9092 --alter --entity-type topics --entity-name orders \
  --add-config min.insync.replicas=2
bin/kafka-configs.sh --bootstrap-server 127.0.0.1:9092 --describe --entity-type topics --entity-name orders
# 预期：列出 min.insync.replicas=2
```

此时用 `acks=all` 生产会失败（因为 ISR 只有 1 个副本，达不到 2）：

```bash
printf 'x:1\n' | bin/kafka-console-producer.sh --bootstrap-server 127.0.0.1:9092 --topic orders \
  --producer-property acks=all --property parse.key=true 2>&1 | tail -4
# 预期：报 NOT_ENOUGH_REPLICAS 类错误 —— 这就是"可靠性与可用性的取舍"实证
```

```bash
bin/kafka-configs.sh --bootstrap-server 127.0.0.1:9092 --alter --entity-type topics --entity-name orders \
  --delete-config min.insync.replicas
# 预期：恢复默认，生产不再报错
```

### 第 3 步：幂等生产者（不重）

| 配置 | 作用 |
| --- | --- |
| `enable.idempotence=true`（3.0 起默认） | broker 去重，同分区内不重复 |
| `acks=all` | 幂等的前置条件 |
| `max.in.flight.requests.per.connection<=5` | 保序前提 |

```bash
echo "幂等只保证'生产者到 broker 不重复'；'业务重复消费'仍需消费端幂等（去重表/状态机）"
# 预期：打印边界说明
```

### 第 4 步：手动提交 offset（消费不丢）

```bash
bin/kafka-console-consumer.sh --bootstrap-server 127.0.0.1:9092 --topic orders \
  --group g-manual --from-beginning --timeout-ms 4000 \
  --consumer-property enable.auto.commit=false > /dev/null 2>&1
bin/kafka-consumer-groups.sh --bootstrap-server 127.0.0.1:9092 --describe --group g-manual | head -5
# 预期：CURRENT-OFFSET 为 -（未提交），LAG 有值 —— 说明不 commit 就会重复消费
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 消息顺序乱 | key 为 null 或不同 key | 看 `print.partition` |
| 生产报 `NOT_ENOUGH_REPLICAS` | `acks=all` 但 ISR < `min.insync.replicas` | `describe` 的 Isr |
| 消费者重复处理 | 自动提交 + 处理失败 | 改手动提交 + 幂等 |
| 消费者组一直 Rebalance | 处理超 `max.poll.interval.ms` | 减小批量、加心跳 |
| 有的分区没被消费 | 消费者数 < 分区数 | 加消费者或加分区分区 |
| 磁盘暴涨 | `retention.ms` 太长 | 按天/按大小清理 |

## 六、五个坑

1. **不设 key 还指望顺序**
   现象：轮询分区，顺序全乱。
   怎么避免：业务主键做 key。

2. **分区数设 1 求顺序**
   现象：吞吐上不去。
   怎么避免：按 key 分区，分区数 ≥ 消费并行度。

3. **`acks=1` 以为很安全**
   现象：leader 挂了丢数据。
   怎么避免：`acks=all` + 3 副本 + `min.insync.replicas=2`。

4. **自动提交 offset**
   现象：处理失败也提交了，消息永久丢。
   怎么避免：手动 commit。

5. **消费者处理太慢导致被踢出组**
   现象：反复 Rebalance，吞吐归零。
   怎么避免：调 `max.poll.records`，把耗时逻辑异步化。

## 七、本章要点与练习

**要点**

- 分区是并行单位，副本是可靠单位，ISR 是可信副本集合；
- 顺序只在分区内保证，同 key 同分区；
- 不丢需要：`acks=all` + 副本 + `min.insync.replicas` + 手动提交；
- 幂等生产者只解决"生产不重"，消费重复要业务幂等；
- 并行度上限就是分区数。

**练习**

1. 不设 key 连发 10 条，用 `print.partition` 观察分布，解释为什么无序。
2. 把 `orders` 分区数从 3 改到 6，说明为什么"增加分区会让同 key 的历史顺序失效"。
3. 用 `kafka-consumer-groups.sh --describe` 记录 LAG，停消费者 30 秒后再看。
4. 设 `min.insync.replicas=2` 复现 `NOT_ENOUGH_REPLICAS`，抄下报错原文。
5. 用 `kafka-topics.sh --describe` 解释 `Leader`、`Replicas`、`Isr` 三列的关系。
