---
title: 第 26 章 · 部署 KRaft 模式 Kafka 三节点集群（手把手）
module: 进阶篇
summary: 从"Kafka 是什么、为什么不用 ZooKeeper 了"讲起，三台机器逐台改配置、启动、验副本与 ISR，再跑通生产消费、看分区分布、压测与调参。
minutes: 120
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| 机器 | **3 台**（4C8G、50G 盘） | `kafka1/2/3`，主机名固定 |
| JDK | 17 | Kafka 3.7 起要求 11+，17 更稳 |
| Kafka | 3.7.x（KRaft） | 不需要 ZooKeeper |
| 防火墙 | 9092（客户端）、9093（控制器） | 三台互相放行 |
| 时间 | 三台 NTP 同步 | 时间漂移会导致元数据异常 |

### 三台机器的准备（每台都做）

```bash
# 主机名与 hosts
sudo hostnamectl set-hostname kafka1        # kafka2/kafka3 各自改
sudo tee -a /etc/hosts <<'EOF'
192.168.56.11 kafka1
192.168.56.12 kafka2
192.168.56.13 kafka3
EOF

# 关掉可能干扰的服务
sudo systemctl disable --now firewalld 2>/dev/null
sudo systemctl disable --now ufw 2>/dev/null
sudo setenforce 0 2>/dev/null || true
```

**生产别关防火墙**，改成放行端口：`firewall-cmd --add-port=9092-9093/tcp --permanent && firewall-cmd --reload`（Ubuntu 用 `ufw allow 9092:9093/tcp`）。

### 装 JDK 与 Kafka（每台都做）

```bash
# Rocky / Alma
sudo dnf install -y java-17-openjdk-headless tar
# Ubuntu / Debian
sudo apt update && sudo apt install -y openjdk-17-jre-headless tar
# CentOS 7（仓库老，用 SCL 或手动解压 JDK17）

java -version
# 预期：openjdk version "17.x"
```

```bash
cd /opt
sudo curl -fL -O https://archive.apache.org/dist/kafka/3.7.0/kafka_2.13-3.7.0.tgz
sudo tar xf kafka_2.13-3.7.0.tgz
sudo ln -sfn /opt/kafka_2.13-3.7.0 /opt/kafka
sudo useradd -r -s /sbin/nologin kafka 2>/dev/null || true
sudo chown -R kafka:kafka /opt/kafka_2.13-3.7.0
/opt/kafka/bin/kafka-topics.sh --version
# 预期：3.7.0
```

**下载慢或 404**：`archive.apache.org` 保留历史版本，`downloads.apache.org` 只有当前版本，路径里版本号要对应。

## 一、先弄懂：Kafka 在系统里的位置

Kafka 是**分布式提交日志**，本质是一个只能追加的文件，被多个消费者按位置（offset）读。

### 四个核心概念

| 概念 | 含义 | 类比 |
| --- | --- | --- |
| Topic | 逻辑上的消息分类 | 一张表 |
| Partition | Topic 的物理分片，**并行单位** | 表的分区 |
| Replica | 分区副本，1 主 N 从 | 主从复制 |
| Offset | 消息在分区内的序号 | 自增 ID |

### KRaft 与 ZooKeeper 的区别

Kafka 2.x 靠 ZooKeeper 存元数据，3.x 的 KRaft 把元数据自己也做成一个 Raft 日志集群：

```
旧：Kafka Broker ── 依赖 ──> ZooKeeper 集群（额外 3 台）
新：Kafka 节点同时承担 broker + controller（进程合一）
```

好处是少一套组件、元数据切换更快（秒级选主 vs 分钟级）。代价是**控制器 quorum 必须奇数**，3 台机器最稳。

### 三节点的角色分配

```text
kafka1: broker + controller
kafka2: broker + controller
kafka3: broker + controller
```

**不要 2 台做 controller**：Raft 需要多数派，2 台的多数派也是 2，挂一台就写不进。

## 二、动手 A：配置并启动三节点

### 第 1 步：生成集群 ID（只在一台做一次）

```bash
/opt/kafka/bin/kafka-storage.sh random-uuid
# 预期：类似 xM8kR2pQTomZq4dY7wVb1A
```

**把这个 ID 复制下来**，三台必须完全一致。

### 第 2 步：改配置（以 kafka1 为例，kafka2/3 只改 `node.id` 与 `advertised.listeners`）

```bash
sudo cp /opt/kafka/config/kraft/server.properties /opt/kafka/config/kraft/server.properties.bak

sudo tee /opt/kafka/config/kraft/server.properties >/dev/null <<'EOF'
process.roles=broker,controller
node.id=1
controller.quorum.voters=1@kafka1:9093,2@kafka2:9093,3@kafka3:9093

listeners=PLAINTEXT://0.0.0.0:9092,CONTROLLER://0.0.0.0:9093
advertised.listeners=PLAINTEXT://kafka1:9092
controller.listener.names=CONTROLLER
inter.broker.listener.name=PLAINTEXT

log.dirs=/data/kafka
num.partitions=3
default.replication.factor=3
min.insync.replicas=2
offsets.topic.replication.factor=3
transaction.state.log.replication.factor=3
transaction.state.log.min.isr=2

log.retention.hours=72
auto.create.topics.enable=false
EOF

sudo mkdir -p /data/kafka && sudo chown -R kafka:kafka /data/kafka
```

kafka2 把 `node.id=2`、`advertised.listeners=PLAINTEXT://kafka2:9092`；kafka3 同理。

**三个参数决定可靠性**，先记住：

- `default.replication.factor=3`：新 topic 默认 3 副本；
- `min.insync.replicas=2`：至少 2 副本确认才算写成功；
- `auto.create.topics.enable=false`：禁止自动建 topic，防拼错名字产生垃圾 topic。

### 第 3 步：格式化存储（三台都做）

```bash
sudo -u kafka /opt/kafka/bin/kafka-storage.sh format \
  -t xM8kR2pQTomZq4dY7wVb1A \
  -c /opt/kafka/config/kraft/server.properties
# 预期：Formatting /data/kafka with metadata.version 3.7-IV4.
```

**同一目录重复 format 会报 `already formatted`**，要重来先清空 `/data/kafka`。

### 第 4 步：写 systemd 并启动

```bash
sudo tee /etc/systemd/system/kafka.service >/dev/null <<'EOF'
[Unit]
Description=Apache Kafka (KRaft)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=kafka
Group=kafka
ExecStart=/opt/kafka/bin/kafka-server-start.sh /opt/kafka/config/kraft/server.properties
ExecStop=/opt/kafka/bin/kafka-server-stop.sh
Restart=on-failure
RestartSec=10
LimitNOFILE=100000

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now kafka
```

三台依次启动，**先起两台再起第三台**，避免首启时凑不齐 quorum。

```bash
sudo systemctl status kafka --no-pager | head -5
# 预期：active (running)

sudo ss -lntp | grep -E '9092|9093'
# 预期：两个端口都在监听
```

### 第 5 步：确认集群组成了

```bash
/opt/kafka/bin/kafka-metadata-quorum.sh --bootstrap-server kafka1:9092 describe --status
# 预期：LeaderId: 1，CurrentVoters 三个，高水位在推进
```

**只看到 1 个 voter**：另两台的 `controller.quorum.voters` 写错或没起。

## 三、动手 B：建 topic、验副本、跑生产消费

### 第 1 步：建 topic

```bash
/opt/kafka/bin/kafka-topics.sh --bootstrap-server kafka1:9092 \
  --create --topic orders --partitions 3 --replication-factor 3

/opt/kafka/bin/kafka-topics.sh --bootstrap-server kafka1:9092 --describe --topic orders
# 预期：3 个分区，每个 Leader 不同，Replicas 都是 3，Isr 也是 3
```

**Isr 少于 Replicas**：说明某个副本没跟上，去看那台机器的日志与磁盘。

### 第 2 步：发消息（带 key）

```bash
printf 'order-1:{"amt":10}\norder-2:{"amt":20}\norder-3:{"amt":30}\n' | \
/opt/kafka/bin/kafka-console-producer.sh --bootstrap-server kafka1:9092 \
  --topic orders --property parse.key=true --property key.separator=:
# 预期：无报错，回车结束
```

### 第 3 步：消费并看分区归属

```bash
/opt/kafka/bin/kafka-console-consumer.sh --bootstrap-server kafka1:9092 \
  --topic orders --from-beginning --property print.key=true --property print.partition=true \
  --timeout-ms 5000
# 预期：三行消息，前面带 partition:0/1/2，同一 key 总在同一分区
```

### 第 4 步：看消费组位点

```bash
/opt/kafka/bin/kafka-console-consumer.sh --bootstrap-server kafka1:9092 \
  --topic orders --group demo-g --from-beginning --timeout-ms 3000 >/dev/null

/opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server kafka1:9092 \
  --describe --group demo-g
# 预期：LAG 全为 0，CURRENT-OFFSET 等于 LOG-END-OFFSET
```

**LAG 一直涨**：消费太慢或卡住，先看消费者日志再考虑加分区/加实例。

### 第 5 步：验证副本真在同步

```bash
# 停掉 kafka3
sudo systemctl stop kafka    # 在 kafka3 上执行

/opt/kafka/bin/kafka-topics.sh --bootstrap-server kafka1:9092 --describe --topic orders
# 预期：Leader 转移到其它节点，Isr 变成 2，仍能读写

# 再起回来
sudo systemctl start kafka
sleep 20
/opt/kafka/bin/kafka-topics.sh --bootstrap-server kafka1:9092 --describe --topic orders
# 预期：Isr 恢复成 3
```

**这一步是本章的重点**：不停机能写、节点回来能追上，才算真集群。

## 四、动手 C：压测与关键调参

### 第 1 步：自带压测工具

```bash
/opt/kafka/bin/kafka-producer-perf-test.sh --topic orders \
  --num-records 100000 --record-size 512 --throughput -1 \
  --producer-props bootstrap.servers=kafka1:9092 acks=all
# 预期：打印 records/sec、MB/sec、平均/最大延迟
```

```bash
/opt/kafka/bin/kafka-consumer-perf-test.sh --topic orders \
  --messages 100000 --bootstrap-server kafka1:9092
# 预期：打印消费速率
```

### 第 2 步：生产端关键参数

| 参数 | 建议 | 作用 |
| --- | --- | --- |
| `acks=all` | 必选 | 所有 ISR 确认才返回 |
| `enable.idempotence=true` | 必选 | 防重发导致重复 |
| `retries` | 大值（如 10） | 瞬时故障重试 |
| `linger.ms` | 5–20 | 攒批，提高吞吐 |
| `compression.type` | lz4/zstd | 省带宽与磁盘 |
| `max.in.flight.requests.per.connection` | ≤5（开幂等后自动约束） | 保序 |

### 第 3 步：磁盘与保留

```bash
du -sh /data/kafka
# 预期：随消息量增长

/opt/kafka/bin/kafka-configs.sh --bootstrap-server kafka1:9092 \
  --alter --entity-type topics --entity-name orders \
  --add-config retention.ms=86400000,retention.bytes=10737418240
# 预期：Completed updating config for topic orders
```

**保留策略按磁盘算**：50G 盘、3 副本，单分区实际可用约 15G，别只按单副本估。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `Connection to node -1 could not be established` | `advertised.listeners` 写了容器内网/127.0.0.1 | 改成客户端能解析的主机名 |
| `NOT_ENOUGH_REPLICAS` | ISR 少于 `min.insync.replicas` | `--describe` 看 Isr，查挂掉的节点 |
| `already formatted` | 重复 format | 清空 `log.dirs` 再格式化 |
| quorum 只有 1 个 voter | `controller.quorum.voters` 不一致 | 三台逐字比对 |
| Isr 长期 2 | 一台磁盘慢/网络抖 | 看 `kafkaServer.out` 与 `iostat` |
| 消费 LAG 持续增长 | 消费线程少或处理慢 | 加消费者实例（≤ 分区数） |
| 同一 key 落到不同分区 | 分区数变了 | 扩分区后 key 映射会变，需评估 |
| 启动报端口占用 | 上次进程没退 | `ss -lntp` 找 PID 再 kill |

## 六、五个坑

1. **`advertised.listeners` 写 localhost**
   现象：本机命令正常，其它机器连不上。
   原因：客户端拿到的是 broker 自报地址。
   怎么避免：写客户端可解析的主机名或固定 IP。

2. **用 2 台做 controller**
   现象：挂一台后集群完全不可写。
   原因：Raft 多数派凑不齐。
   怎么避免：controller 节点用 3 台（或 5 台）。

3. **`min.insync.replicas` 设成 1**
   现象：看起来高可用，实际丢数据。
   原因：一个副本确认就算成功。
   怎么避免：3 副本配 `min.insync.replicas=2` + 生产端 `acks=all`。

4. **开自动建 topic**
   现象：代码里 topic 名拼错，悄悄建了个新 topic，消息全丢在没人消费的地方。
   原因：`auto.create.topics.enable=true`。
   怎么避免：关掉，topic 统一由运维建。

5. **磁盘按单副本估算**
   现象：三天就写满，集群拒绝写入。
   原因：3 副本实际占 3 倍空间。
   怎么避免：容量按 `消息量 × 副本数 × 保留时长` 算，再留 30%。

## 七、本章要点与练习

**要点**

- KRaft 让 broker 与 controller 合体，controller 必须奇数台；
- 三台节点：`node.id` 不同、`controller.quorum.voters` 相同、集群 ID 相同；
- 可靠性三件套：3 副本 + `min.insync.replicas=2` + `acks=all`；
- 验证集群要"停一台还能写，起来能追上"；
- 容量按副本倍数算。

**练习**

1. 停掉 kafka2，生产消息并观察 Isr 变化与写入是否仍成功。
2. 把 `min.insync.replicas` 改为 3 后停一台，验证生产端报错信息。
3. 扩 `orders` 分区到 6，观察旧 key 的新分区归属变化。
4. 用 `kafka-producer-perf-test.sh` 对比 `acks=1` 与 `acks=all` 的吞吐差异。
5. 给 `orders` 加 `retention.bytes`，写入超限数据观察旧段被删。
