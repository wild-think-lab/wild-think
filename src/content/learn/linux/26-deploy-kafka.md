---
title: 第 26 章 · 部署 KRaft 模式 Kafka 三节点集群
module: 进阶篇
summary: 用 KRaft 起三节点 Kafka，配副本 ISR、生产参数与幂等生产者，验消息并备份。
minutes: 50
---

## 一、先弄懂它是什么

把 Kafka 想成一条只能往后排队的事件传送带：生产者把事件追加到队尾，消费者按自己的序号往前取，取过的事件不会立刻清掉，还能倒回去重放；传送带分多条轨道（分区），每条轨道复制三份（副本）分散在不同机器上。

一句话定义：Kafka 是可重放的分布式提交日志，消息按分区顺序追加写盘，消费者自己记录消费进度 offset；KRaft 模式把集群元数据交由内部控制器仲裁，不再依赖 ZooKeeper。边界：本章讲三节点 KRaft 部署、副本与 ISR 口径、生产端参数与幂等，不讲 Schema Registry、Connect 与流处理 Streams 的深度配置。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| Topic | 消息的逻辑分类，一个 topic 可拆多个分区；混用一个 topic 会无法独立保留与扩分区 |
| Partition | 分区，物理分片也是并行单位；太少成瓶颈，太多增加元数据与 rebalance 开销 |
| Offset | 分区内消息的顺序号；提交错了会导致重复消费或丢消息 |
| Replica | 分区副本，分布在不同 broker 上；leader 负责读写，follower 同步数据 |
| ISR | 同步副本集合，跟上 leader 进度的副本才在其中；ISR 收缩到 1 时写成功也可能丢数据 |
| broker | Kafka 服务端节点进程，承担数据读写与副本保存 |
| KRaft | Kafka 自带的元数据仲裁模式，控制器节点组成 quorum，替代 ZooKeeper |
| controller quorum voters | KRaft 控制器投票名单，格式为 节点ID@地址:端口，三台必须逐台对应 |
| 幂等生产者 | 开启后生产者重试不会产生重复消息，靠 PID 与序列号去重 |
| acks | 生产者确认口径：0 不等、1 等 leader、all 等所有 ISR 副本落盘 |

## 二、动手：格式化集群并跑通生产消费

**Step 1｜确认前提：Java、磁盘与端口先查清**

为什么：KRaft 节点之间要通 9092（数据）与 9093（控制器），日志目录要独立磁盘；先把版本、端口与水位核对清楚。

```bash
java -version
# 预期：输出 17 或以上版本；版本不匹配先装对应 JDK
ss -lntu | grep -E ':9092|:9093'
# 预期：无输出，两个端口没被占住
df -h /data/kafka
# 预期：日志盘剩余充足，按 日写入量 × 副本数 × 保留天数 加 30% 余量估算
```

偏差排查：端口被占先停占用服务；磁盘规划不足就扩盘，不要把日志放在系统盘。

**Step 2｜写三节点配置：角色、节点 ID 与投票名单对齐**

为什么：KRaft 里 `process.roles` 标明节点同时承担 broker 与 controller；`node.id` 与 `controller.quorum.voters` 必须逐台一一对应，写错任何一台都组不成集群。监听地址用保留段 192.0.2.x。

```properties
# /opt/kafka/config/kraft/server.properties（node-1，192.0.2.41）
process.roles=broker,controller
node.id=1
controller.quorum.voters=1@192.0.2.41:9093,2@192.0.2.42:9093,3@192.0.2.43:9093
listeners=PLAINTEXT://192.0.2.41:9092,CONTROLLER://192.0.2.41:9093
advertised.listeners=PLAINTEXT://192.0.2.41:9092
controller.listener.names=CONTROLLER
listener.security.protocol.map=CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT
log.dirs=/data/kafka
num.partitions=3
default.replication.factor=3
min.insync.replicas=2
```

三台分别把 `node.id`、监听地址换成 2/192.0.2.42、3/192.0.2.43，投票名单保持完全一致。

偏差排查：`controller.quorum.voters` 里地址与本机 listeners 对不上，控制器无法建连；node.id 重复会导致节点互相顶替。

**Step 3｜用同一个 cluster.id 格式化，依次启动三台**

为什么：KRaft 集群一旦格式化，`cluster.id` 不可更改；三台必须用同一个 ID 格式化，各自 random-uuid 会变成三个互不相干的集群。

```bash
# 只在一台生成一次集群 ID，把结果带到三台执行格式化
KAFKA_CLUSTER_ID=$(/opt/kafka/bin/kafka-storage.sh random-uuid)
/opt/kafka/bin/kafka-storage.sh format -t "$KAFKA_CLUSTER_ID" -c /opt/kafka/config/kraft/server.properties
# 预期：日志目录写入集群元数据；三台都用同一个 ID 与各自配置文件格式化
sudo systemctl enable --now kafka
```

```bash
/opt/kafka/bin/kafka-broker-api-versions.sh --bootstrap-server 192.0.2.41:9092
# 预期：能连上并输出版本信息；连不上先看对应 broker 日志与 9092 连通性
```

偏差排查：格式化报目录已存在，先清空旧 log.dirs 再格式化；三台 cluster.id 不一致时节点不进集群，需要清目录后用统一 ID 重来。

**Step 4｜建 topic，核对副本与 ISR，配生产端可靠参数**

为什么：健康的 topic 每个分区 leader、Replicas、Isr 都是 3；可靠性靠 `acks=all` 与 `min.insync.replicas=2` 组合，生产者再开幂等防重试重复。攒批参数 `batch.size`、`linger.ms` 与压缩换来吞吐，代价是少量延迟。

```bash
/opt/kafka/bin/kafka-topics.sh --bootstrap-server 192.0.2.41:9092 \
  --create --topic orders --partitions 6 --replication-factor 3
/opt/kafka/bin/kafka-topics.sh --bootstrap-server 192.0.2.41:9092 \
  --describe --topic orders
# 预期：每个分区 Leader 一台 broker，Replicas 三节点，Isr 三节点齐全
```

```properties
# 生产者配置片段
acks=all
enable.idempotence=true
min.insync.replicas=2
batch.size=131072
linger.ms=20
compression.type=zstd
retries=5
delivery.timeout.ms=120000
```

参数分工：`batch.size` 是单批字节上限，`linger.ms` 是攒批等待时间，压缩在批次上生效；`acks=all` 等所有 ISR 落盘，配合 `min.insync.replicas=2`，单机故障仍可写，但只剩一个同步副本时会拒绝写入，这是保护行为而不是故障。

偏差排查：describe 里 Isr 少于 Replicas，先看落后节点是否磁盘 IO 打满或网络抖动；生产报 NotEnoughReplicas，说明 ISR 已收缩到低于 2，先恢复副本再继续写。

**Step 5｜端到端验收、回滚与备份**

为什么：验收要真的 produce 一条消息再 consume 回来，而不是只看进程在；备份覆盖配置、日志目录与 topic 元数据；Kafka 消息本身靠保留策略与镜像复制，集群级回滚靠快照目录恢复。

端到端验收：

```bash
/opt/kafka/bin/kafka-console-producer.sh --bootstrap-server 192.0.2.41:9092 --topic orders
# 输入一行：hello-kafka 后回车结束
/opt/kafka/bin/kafka-console-consumer.sh --bootstrap-server 192.0.2.41:9092 \
  --topic orders --from-beginning --max-messages 1
# 预期：消费到 hello-kafka，说明生产、副本、消费链路全通
```

备份与回滚：

```bash
# 1. 备份三台配置文件与 systemd unit
sudo tar -czf kafka-config-日期.tar.gz /opt/kafka/config /etc/systemd/system/kafka.service
# 2. 停集群后对 /data/kafka 做一致性快照（文件级备份须在停机状态做）
# 3. 记录 topic 清单、分区数、副本因子与 ACL，作为元数据留存
```

回滚：配置改坏先还原配置包并重启对应节点；单节点损坏用同版本二进制替换、从副本追平；元数据或日志目录损坏时，在干净节点上用备份快照恢复 log.dirs，按统一 cluster.id 重新格式化后挂载。回滚后重跑上面的 produce、consume，并 describe 确认 ISR 齐全。

偏差排查：恢复后 topic 元数据缺失，多半只备了日志目录、没存 topic 清单与配置；消费端读到重复消息，检查生产者是否真的开了幂等。

## 三、判据表

这张表左边是屏幕上真实会出现的现象，中间是最可能的根因，右边是先敲的命令或先查的检查点。

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 三台组不成一个集群 | cluster.id 不一致，或 voters 与 node.id 对不上 | 核对三台 format 用的同一 ID，describe voters 名单与 listeners |
| describe 里 Isr 少于 Replicas | 落后副本 IO 慢、网络抖动或磁盘满 | 看落后 broker 日志与 `df -h /data/kafka`，查网络延迟 |
| 生产报 NotEnoughReplicas | ISR 收缩到低于 min.insync.replicas | describe 看 Isr 数量，先恢复落后副本再写入 |
| 消息生产成功但消费不到 | 消费者组 offset 已提交，或 topic 名拼错 | 用 `--from-beginning` 重放，核对 topic 名与 group 进度 |
| 重试后出现重复消息 | 生产者没开幂等，重试产生重复 | 生产者配置核对 enable.idempotence=true 与 acks=all |
| broker 进入离线状态 | 磁盘写满，日志段无法追加 | `df -h` 查日志盘水位，清理后重启节点并等副本追平 |
| 单分区写入成瓶颈 | 分区键为空，消息全压到一个分区 | 按业务键做分区路由，核对 producer 的 partition key |

## 四、五个坑

1. **每台各自生成 cluster.id**：格式化时图省事每台跑一次 random-uuid。后果是三台变成三个独立集群，topic 与副本根本不存在；集群 ID 只能生成一次，带到三台统一格式化。
2. **min.insync.replicas 不配就用 acks=1**：只追快，生产者等 leader 落盘就返回。后果是 leader 故障切换时最后一批未同步的消息丢失；要保证不丢，必须 `acks=all` 配 `min.insync.replicas=2` 与三副本。
3. **消费者开自动提交又处理失败**：以为提交进度无所谓，消费失败时 offset 已经前移。后果是失败消息永久跳过；关键链路应关闭自动提交，处理成功后手动提交。
4. **攒批参数与压缩不设**：生产者一条一发，批次永远攒不满。后果是吞吐低、网络请求数高，顺序写盘的优势发挥不出来；按场景调 `batch.size`、`linger.ms` 并开压缩，再观察延迟与吞吐平衡。
5. **只备份配置不存元数据**：把 config 目录打包就认为备份完成。后果是集群损坏后 topic 清单、分区与副本口径丢失，重建要手工梳理；备份必须含配置、停机快照的日志目录与 topic 元数据记录，并演练过一次恢复。

## 五、检查清单

```text
[ ] 三节点 process.roles、node.id 与 voters 逐台对应，统一 cluster.id 格式化
[ ] describe 确认每分区 Replicas 为 3、Isr 为 3，无落后副本
[ ] 生产者 acks=all、enable.idempotence=true、min.insync.replicas=2 已配
[ ] batch.size、linger.ms 与压缩按场景调好，retries 与 delivery.timeout.ms 匹配
[ ] 端到端验过：produce 一条消息，consumer 从开头能读到
[ ] 保留期与磁盘水位已配，有 ISR 收缩与消费者 lag 告警
[ ] 备份含配置包、停机快照日志目录与 topic 元数据清单
[ ] 知道回滚路径：还原配置重启节点，损坏节点从副本追平或用快照恢复目录
```
