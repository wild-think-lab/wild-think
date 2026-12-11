---
title: 第 26 章 · 部署 KRaft 模式 Kafka 三节点集群
module: 进阶篇
summary: 用 KRaft 起三节点 Kafka，配副本 ISR、生产参数与幂等生产者，验消息并备份。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **系统**：Rocky Linux 9 / Ubuntu 22.04 及以上，能 `sudo`
- **网络**：能访问软件源（内网源也行）
- **前置章节**：第 2 章（弄一台能随便折腾的机器）、第 6 章（软件包管理）

**两条路线，任选一条**：

- **路线 A（推荐，本章按这条写）**：裸机或虚拟机，用 `dnf`/`apt` 直接装服务，`systemctl` 管理。
- **路线 B（用容器练）**：先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker，用 `docker run` 起同样的服务。**注意：容器里没有 systemd**，凡是 `systemctl` 的步骤要改成 `docker run`/`docker restart`，本章会逐处标注。

> 不会 Docker 不影响学习：路线 A 是主线，路线 B 只是给已有 Docker 的人省事。

## 一、先弄懂它是什么

把 Kafka 集群想成一条分级仓库传送带：生产者把货物（消息）放到分区，副本在多台机器留备份，控制器仲裁决定谁当主、谁跟从。KRaft 模式把原来 ZooKeeper 承担的元数据管理并入 Kafka 自身进程，不再依赖外部协调集群，部署与运维链路更短。本章讲三节点 KRaft 集群的配置、初始化与验证，主题副本与生产参数另有章节展开。

一句话定义：本章讲 KRaft 免 ZK 的 `process.roles`/`controller.quorum.voters`、`node.id` 与 `log.dirs` 规划、`kafka-storage format --cluster-id` 初始化、三节点 `listeners`/`advertised.listeners`、`kafka-topics --create --replication-factor` 验证、`kafka-metadata-quorum describe --status` 看仲裁。边界：不重复消费者组、积压监控与性能压测。

### KRaft 与 ZK 模式差别

ZooKeeper 模式下 Kafka 把集群元数据存在外部 ZK 集群，Broker 启动要先连 ZK；KRaft 把元数据日志放进 Kafka 内部的控制器仲裁组，进程角色分为控制器（管元数据仲裁）与 Broker（管消息副本）。一个节点可同时兼任两种角色。去掉 ZK 后少一套集群要装要维护，升级与故障恢复也少一层依赖；配置上用 KRaft 专属参数替代 ZK 连接串。

### process.roles 与仲裁投票者

`process.roles` 写节点角色：`broker,controller` 表示兼任，`controller` 只做控制器，`broker` 只做 Broker。三节点小集群通常三个都兼任。`controller.quorum.voters` 列出参与元数据仲裁的节点 `id@host:port`，格式与各节点 `node.id`、控制器监听端口对应。投票者名单在集群内一致，新节点加入与仲裁成员变更要同步更新；名单不一致会导致控制器选不出主、元数据无法提交。

### node.id 与日志目录规划

`node.id` 是集群内稳定唯一的节点编号，控制器投票者用它标识成员。`log.dirs` 放消息日志与元数据目录，多盘时按磁盘规划分配；KRaft 的元数据日志也落在配置目录下。节点编号规划好后不要随意改动，目录与编号对应关系记录在部署清单上。磁盘空间按消息留存与副本密度估算，日志目录所在盘写满会导致 Broker 掉线。

### listeners 与 advertised.listeners

`listeners` 是节点本机监听地址与端口，`advertised.listeners` 是对外通告给客户端与其他节点的地址。内部互通与外部接入可用不同监听器（如 INTERNAL/EXTERNAL），协议与端口分开。跨机器部署时 advertised 必须是其他节点和客户端能解析到达的地址，不能写成 `127.0.0.1`。监听器命名、协议映射在 `listener.security.protocol.map` 里对应；通告地址配错会出现能连本机、连不上集群的症状。

### 初始化格式化与集群 ID

KRaft 首次启动前要用 `kafka-storage.sh format` 格式化日志目录并生成/指定 `cluster-id`。同一集群所有节点使用相同集群 ID，格式化命令在每个节点上执行一次；已格式化的目录重复 format 会覆盖元数据。集群 ID 是集群身份标识，跨节点一致；初始化完成后再启动 Broker，控制器仲裁才能选出主并接受副本注册。

### 副本 ISR 与仲裁状态查看

主题按分区与副本因子分布，副本分主从，同步中的副本进入 ISR（同步副本集）。`kafka-topics` 查看分区副本与 ISR 列表；控制器仲裁状态用 `kafka-metadata-quorum describe --status` 看当前 leader、投票者与同步情况。生产验证：建主题、生产者发消息、消费者收到，再核对 ISR 与仲裁状态稳定。副本不足或 ISR 收缩时，先看节点存活、磁盘与网络，不要盲目扩副本。

## 二、动手：格式化集群并跑通生产消费

1. 规划节点编号与目录：

三节点编号、日志目录与角色先定清单，控制器投票者名单保持一致。

```text
# 部署规划
# node 1: id=1, broker,controller, log.dirs=/var/lib/kafka/data
# node 2: id=2, broker,controller, log.dirs=/var/lib/kafka/data
# node 3: id=3, broker,controller, log.dirs=/var/lib/kafka/data
# controller.quorum.voters: 1@host1:9093,2@host2:9093,3@host3:9093
```

2. 写 KRaft 服务端配置：

角色、投票者、监听与通告地址按节点填，集群 ID 留到格式化阶段生成。

```properties
# server.properties 片段（每节点替换 node.id 与 advertised 地址）
process.roles=broker,controller
node.id=1
controller.quorum.voters=1@host1:9093,2@host2:9093,3@host3:9093
log.dirs=/var/lib/kafka/data
listeners=PLAINTEXT://0.0.0.0:9092,CONTROLLER://0.0.0.0:9093
advertised.listeners=PLAINTEXT://host1:9092
listener.security.protocol.map=PLAINTEXT:PLAINTEXT,CONTROLLER:PLAINTEXT
```

3. 格式化日志目录并生成集群 ID：

先在各节点 format 目录，使用同一集群 ID，再启动服务。

```bash
# 生成集群 ID 并在首节点格式化
CLUSTER_ID=$(bin/kafka-storage.sh random-uuid)
bin/kafka-storage.sh format -t $CLUSTER_ID -c config/server.properties
# 预期：日志目录写入元数据与集群 ID；其余节点用同一 $CLUSTER_ID 执行 format
```

```bash
systemctl start kafka
# 预期：Broker 启动，控制器仲裁选出 leader
```

目录已存在数据时重复 format 会覆盖元数据，操作前确认是全新节点。

4. 建主题并查看副本与 ISR：

三副本主题验证分区分配与同步状态。

```bash
bin/kafka-topics.sh --create --topic orders \
  --bootstrap-server host1:9092 --partitions 3 --replication-factor 3
# 预期：主题创建成功，三副本分布到各节点
bin/kafka-topics.sh --describe --topic orders --bootstrap-server host1:9092
# 预期：列出分区、leader、副本集合与 ISR 列表
```

5. 生产消费验证并查看仲裁：

发一条消息、消费到结果，再用仲裁命令确认控制器状态稳定。

```bash
bin/kafka-console-producer.sh --topic orders --bootstrap-server host1:9092
> hello kafka
bin/kafka-console-consumer.sh --topic orders --from-beginning --bootstrap-server host1:9092
# 预期：消费到 hello kafka
bin/kafka-metadata-quorum.sh describe --status --bootstrap-server host1:9092
# 预期：当前 controller、voters 与同步副本状态可见
```

ISR 少于副本因子先查节点存活、磁盘与网络；仲裁无 leader 则核对投票者名单与监听端口。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Broker 启动后选不出控制器 | 投票者名单不一致或控制器端口不通 | 核对 `controller.quorum.voters` 与 9093 监听/防火墙 |
| 客户端连不上集群 | advertised.listeners 写成本机地址或不可解析 | 核对通告地址为可达主机名/IP，DNS 解析正常 |
| format 后元数据异常 | 目录重复格式化或集群 ID 不一致 | 确认各节点同一 cluster-id，全新目录再 format |
| 主题副本 ISR 收缩 | 对应节点掉线、磁盘满或网络分区 | describe 看 ISR，查节点状态、磁盘与网络 |
| 控制器状态无 leader | 投票者不足或角色配置错 | 查 `process.roles` 与仲裁 describe 输出 |
| 节点间无法互通 | 监听器协议映射或端口配置错 | 核对 listeners 与 security.protocol.map |
| 主题副本因子超节点数 | 副本规划与集群规模不匹配 | 按存活节点数设 replication-factor |

## 四、五个坑

1. **advertised.listeners 写成 127.0.0.1**
   现象：本机自测正常，其他节点与客户端连不上集群。
   原因：通告地址只能本机访问，外部无法到达。
   怎么避免：通告用集群内可解析的主机名或 IP，跨机器部署逐台核对。

2. **投票者名单各节点不一致**
   现象：控制器仲裁无法提交元数据，Broker 反复重试。
   原因：`controller.quorum.voters` 编号或地址写错、各节点不同步。
   怎么避免：名单按统一规划填写，格式化前逐节点比对一致。

3. **在已有数据目录重复 format**
   现象：元数据被覆盖，历史分区与配置丢失。
   原因：把初始化命令当成普通重启操作执行。
   怎么避免：只在全新节点 format；已有节点先备份再决定是否重格。

4. **不看 ISR 就扩副本或认健康**
   现象：副本数看着够，实际同步副本不足，故障时丢消息。
   原因：只看副本因子，没核对 ISR 与节点存活。
   怎么避免：describe 查 ISR 列表，同步副本达标后再评估容量。

5. **元数据目录与消息目录混用不规划**
   现象：磁盘写满后 Broker 掉线，定位不清是哪类数据占满。
   原因：日志目录与磁盘规划未结合留存策略。
   怎么避免：按消息留存与副本密度估算磁盘，规划多盘目录并监控容量。

## 五、检查清单

```text
[ ] 三节点 node.id 唯一稳定，角色 process.roles 规划明确
[ ] controller.quorum.voters 名单各节点一致，端口互通放行
[ ] log.dirs 目录规划到盘，磁盘容量按留存与副本密度估算
[ ] listeners 与 advertised.listeners 区分内部/外部，通告地址可达
[ ] 首次启动前 kafka-storage format，集群 ID 全节点一致
[ ] 主题副本因子不超过存活节点数，分区分布核对过
[ ] 生产者发消息、消费者收到，链路生产消费正常
[ ] describe 主题查看副本集合与 ISR，同步副本达标
[ ] metadata-quorum describe --status 看到 controller 与 voters 稳定
[ ] ISR 收缩先查节点、磁盘与网络，不盲目扩副本
```
