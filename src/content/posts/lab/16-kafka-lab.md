---
title: Kafka 三节点实验：从零跑通生产消费与故障演练
description: 消息队列三节点实验：起集群建分区副本主题，控制台生产消费跑通，杀节点看副本收缩与首领切换，状态读取与清理。
date: 2025-11-19
tags: [实验,Kafka,消息队列]
---

### 起因：只看过 Kafka 概念，没亲手起过集群也没见过主从切换

文档里读过分区、副本与 ISR，但一直没在实验环境跑过生产消费，更没观察过 broker 挂掉后 ISR 收缩和 leader 切换。本篇只做动手实验：KRaft 起三节点最小集群，建带分区副本的 topic，控制台生产者消费者跑通链路，杀一个 broker 观察状态变化，最后清理环境。命令输出逐条看懂，作为理解运行状态的基础。

### KRaft 三节点起集群

实验用三台节点或三个进程模拟，KRaft 模式不再依赖 ZooKeeper。先确定集群 ID、各节点配置的 broker 地址、控制器端口与存储目录，节点之间网络互通。首次格式化存储目录后启动 broker，控制器参与集群元数据仲裁。版本在各节点保持一致，实验内存与磁盘按最小配置即可。

```bash
# 生成集群 ID 并格式化存储目录（每节点执行，目录按节点区分）
kafka-storage.sh random-uuid
kafka-storage.sh format -t <cluster-id> -c config/kraft/server.properties
# 启动 broker
kafka-server-start.sh config/kraft/server.properties
```

启动后先确认三个节点都在线，控制器 quorum 正常，再创建 topic。配置里监听地址、广告地址与端口核对清楚，跨节点通信不能只绑回环。实验节点主机名或 IP 写入各节点配置，避免互相解析不到。存储目录单独预留，实验结束便于整体删除。

### 建 topic：分区与副本

创建 topic 时指定分区数与副本因子，三节点集群副本因子可取 3，保证每分区多副本分布在不同 broker。分区决定并行度，副本决定可用性，实验阶段取小数值观察即可。创建后用 describe 查看分区、首领副本与同步副本分布。

```bash
# 创建 3 分区、3 副本的 topic
kafka-topics.sh --bootstrap-server node1:9092 \
  --create --topic lab-events --partitions 3 --replication-factor 3
# 查看 topic 与分区副本分布
kafka-topics.sh --bootstrap-server node1:9092 --describe --topic lab-events
```

describe 输出里 leader 是当前首领副本，replicas 是全部副本集合，isr 是当前同步中的副本集合。先记录正常状态下每个分区的 leader 与 ISR，便于故障后对比。副本分布应分散在不同 broker，若都落在同一节点说明机架感知或分配有问题。实验 topic 命名加实验前缀，清理时不会误删其他主题。

### 控制台生产与消费跑通

生产者往 topic 写入消息，控制台逐行输入；消费者从最早偏移开始消费，验证消息能被读到。分别开生产者与消费者终端，观察消息投递与消费顺序。同一分区内消息有序，跨分区不保证全局顺序，实验里按 key 观察落分区情况。

```bash
# 控制台生产者，输入一行发送一条
kafka-console-producer.sh --bootstrap-server node1:9092 --topic lab-events
# 控制台消费者，从最早偏移开始读
kafka-console-consumer.sh --bootstrap-server node1:9092 \
  --topic lab-events --from-beginning
```

跑通后确认消息在生产者发送后能被消费者收到，消费进度随读取推进。记录几条测试消息，故障演练后还能核对历史消息是否仍可消费。消费者组在实验中用默认或固定组名，注意偏移提交行为。控制台工具适合验证链路，不代表生产吞吐性能。

### 杀一个 broker：ISR 收缩与 leader 切换

记录正常 ISR 后，停止其中一个 broker 进程，观察受影响分区的状态：该节点上的副本从 ISR 中移除，leader 所在分区会在剩余同步副本中重新选出首领。describe 反复查看 leader 与 isr 列的变化，对比之前记录。消费端在切换期间可能有短暂等待，恢复后继续消费。

```bash
# 查看分区 leader 与 ISR 变化
kafka-topics.sh --bootstrap-server node1:9092 --describe --topic lab-events
# 查看 broker 在线状态
kafka-broker-api-versions.sh --bootstrap-server node1:9092 | head
```

| 观察项 | 正常状态 | broker 下线后 |
| --- | --- | --- |
| ISR | 包含全部同步副本 | 移除掉线节点副本 |
| leader | 分布在各 broker | 掉线分区在剩余副本重选 |
| 副本集合 | replicas 不变 | replicas 仍记录原副本 |
| 消费 | 正常读取 | 短暂等待后继续 |

leader 切换由控制器在副本中选出，前提是有同步副本可接替；若副本不足，分区会不可用。实验中观察 ISR 收缩的及时性与新 leader 落点，理解可用性依赖副本健康。不要在生产集群随意杀节点，本实验限定在隔离环境。

### 重启恢复与 ISR 回稳

被停的 broker 重新启动后，它追上分区日志，副本重新加入 ISR。describe 确认 ISR 回到完整集合，leader 分布恢复均衡。对比下线前后消费的消息，验证数据仍可读、无丢失。恢复过程中关注副本同步进度，不要刚启动就判定集群已健康。

```bash
# 重启 broker
kafka-server-start.sh config/kraft/server.properties
# 再次确认 ISR 与 leader
kafka-topics.sh --bootstrap-server node1:9092 --describe --topic lab-events
```

若副本迟迟不回 ISR，查该节点日志、磁盘空间与网络连通，而不是只看顶层状态。实验记录下线到重选、恢复到回稳的大致时间，建立对故障切换的直观认识。生产环境的监控、水位与副本规划属于运维专题，实验阶段先把状态字段读懂。

### 实验收尾清理

演练结束先删除测试 topic 与测试消息，再依次停止 broker，删除各节点存储目录与日志。确认没有残留进程占用端口，目录清理干净后环境可复用下一次实验。把每步命令、状态输出与观察到的现象整理成实验记录，作为后续理解副本机制的原始材料。

```bash
# 删除实验 topic
kafka-topics.sh --bootstrap-server node1:9092 --delete --topic lab-events
# 停止全部 broker 后删除存储目录
rm -rf /tmp/kraft-combined-logs
```

清理前确认测试数据已无用，避免误删保留主题。实验重点是跑通链路、观察 ISR 与 leader 变化，不追求生产级容量与调优。KRaft 与命令版本对照自己安装的发行版，参数名称在不同版本间可能有细微差异。

实验前记录三节点主机名、端口与存储目录，命令输出留存到实验记录；创建 topic 后核对副本分布在不同节点，避免观察时副本集中。生产环境的分区规划、磁盘规划与监控指标另有运维专题，本篇不涉及参数调优，只保证实验链路可复现。

实验结束后再次 describe 确认 topic 已删除，存储目录清空，避免残留占用后续实验环境。

### 本章要点

- KRaft 先格式化存储再启动三节点，确认控制器 quorum 正常后建 topic。
- 创建时定分区与副本因子，describe 看懂 leader、replicas 与 isr 三列。
- 控制台生产者消费者跑通链路，按 key 理解分区内有序。
- 杀 broker 观察 ISR 收缩与 leader 重选，重启后副本追平再回 ISR。
- 收尾删 topic、停进程、清存储目录，记录状态变化作为实验材料。
