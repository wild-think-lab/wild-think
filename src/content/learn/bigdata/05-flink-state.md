---
title: Flink 与状态管理：checkpoint 与 exactly-once 的条件
module: 进阶篇
summary: 讲清有状态流处理为什么要管状态、checkpoint 怎么拍快照，以及端到端 exactly-once 成立的三个前提。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「bigdata」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

把 Flink 流式作业想成一条一直在运转的加工线：每个工序记住之前见过的计数、窗口与状态；机器重启后要能从记住的快照接着算，而不是从头再来。checkpoint 就是周期性给整条加工线拍一致快照，savepoint 是手工留存的版本镜像。本章讲状态后端、快照配置、barrier 对齐、升级迁移与端到端一致性条件，作业 SQL 与窗口定义另有章节。

一句话定义：本章讲 state backend（HashMap/RocksDB）与增量 checkpoint、`CheckpointConfig` 间隔/超时/`EXACTLY_ONCE`、barrier 对齐与反压、savepoint 与升级、端到端 exactly-once 需要 source 可重放加 sink 幂等或两阶段提交、checkpoint 失败排查。边界：不重复 DataStream API 与窗口函数写法。

### 有状态流处理为什么要管状态

流式作业持续处理无界数据，聚合、去重、会话窗口都依赖历史信息，这些信息存在状态里。故障重启后若状态丢失，计数与窗口全部重算，结果错误且重复。状态管理解决两件事：状态存在哪、多大；故障时如何从一致快照恢复。状态规模随业务增长，后端选型与快照策略直接影响重启恢复速度与资源占用。

### state backend 与增量 checkpoint

HashMap 后端把状态存在 JVM 堆内存，访问快但受堆大小限制，全量快照复制状态。RocksDB 后端把状态存本地磁盘（可配远端增量），支持大状态，代价是访问经过序列化与本地存储。增量 checkpoint 只拍上次快照以来的变更，大状态下缩短快照时长、减少传输；全量快照每次复制全部状态。状态很大时选 RocksDB 加增量，状态小且追求快选 HashMap。后端类型在作业配置里固定，迁移要走 savepoint。

### checkpoint 配置与一致性级别

`CheckpointConfig` 设间隔（多久拍一次）、超时（单次快照最长时长）、最小间隔（两次快照缓冲）与一致性级别。`EXACTLY_ONCE` 保证快照里每条记录只算一次；`AT_LEAST_ONCE` 可能重复但快照更快。间隔权衡：太短增加快照压力与反压，太长故障重算范围大。超时过小会把慢快照判失败；最小间隔避免快照堆叠。外部快照保留策略决定失败与取消后快照是否留存。

### barrier 对齐与反压

checkpoint 靠插入流中的 barrier 标记划分快照边界：算子收到所有输入分区的 barrier 后对齐，快照自己状态再向下游转发。某工序处理慢形成反压，barrier 对齐被拖住，快照时长拉长甚至超时。反压来源：下游算子慢、外部写入阻塞、状态访问慢或资源不足。看作业背压指标与各算子忙闲定位卡点；反压不解决，checkpoint 反复失败，作业最终不稳。

### savepoint 与版本升级

savepoint 是手工触发的快照，用于版本升级、迁移后端、调整并行度或备份回滚。从 savepoint 启动作业可恢复对应状态；升级 Flink 版本或改状态结构时，用 savepoint 迁移，避免直接换集群丢状态。改算子并行度、重分区后从 savepoint 恢复，状态按新布局重分配。savepoint 路径与保留策略在部署时规划，升级前先留一份可用镜像。

### 端到端 exactly-once 条件

Flink 内部 checkpoint 保证算子状态一致，但端到端还要求两头：source 可重放（故障后能从快照对应位置重读记录，如带偏移量的消息队列）；sink 要么幂等（重复写不产生重复结果），要么支持两阶段提交（随 checkpoint 事务提交）。只满足内部一致性，下游写入仍可能重复或丢数据。三者齐备：可重放 source、一致状态后端、幂等/事务 sink，端到端 exactly-once 才成立。

## 二、动手：带 keyed state 的 WordCount，开 checkpoint 并观察恢复

1. 配置状态后端与 checkpoint：

大状态选 RocksDB 增量，小状态选 HashMap；间隔超时按规模定。

```java
// 环境配置片段
StreamExecutionEnvironment env = StreamExecutionEnvironment.getExecutionEnvironment();
env.setStateBackend(new EmbeddedRocksDBBackend(env.getConfiguration()));
env.getCheckpointConfig().setCheckpointInterval(60_000);
env.getCheckpointConfig().setCheckpointTimeout(10_000);
env.getCheckpointConfig().setMinPauseBetweenCheckpoints(30_000);
env.getCheckpointConfig().setCheckpointingMode(CheckpointingMode.EXACTLY_ONCE);
```

```bash
# 查看作业 checkpoint 配置与最近快照
flink list
flink info <job>
```

2. 写带 keyed state 的作业：

按 key 聚合计数，状态由后端托管。

```java
DataStream<String> text = env.addSource(kafkaSource);
text.flatMap((line, out) -> ...)
  .keyBy(word -> word)
  .process(new CountFunction())
  .addSink(redisSink);
```

```text
# CountFunction 用 ValueState 存每词计数
# 故障重启后从快照恢复计数，不从头重算
```

3. 观察 barrier 对齐与反压：

在 Web UI 或指标看各算子忙闲与快照时长。

```bash
# 作业指标：背压、busy、checkpoint 持续时间
flink list -r
```

```text
# 排查方向
# 某算子 busy 高、其他空闲 -> 下游或该算子卡点
# checkpoint 时长逐次拉长 -> 反压或状态增长，先定位慢算子
```

4. 留 savepoint 做升级迁移：

升级前触发 savepoint，从镜像恢复。

```bash
# 触发 savepoint
flink savepoint <job-id> /flink/savepoints
# 从 savepoint 启动
flink run -s /flink/savepoints/<dir> job.jar
```

升级 Flink 版本或调整并行度后，按新布局从 savepoint 恢复状态。

5. 核对端到端一致性条件：

确认 source 可重放、sink 幂等或两阶段提交。

```text
# 条件核对
# source：消息队列记录偏移量，故障后可从快照位置重读
# sink：幂等写入去重，或开启两阶段提交随 checkpoint 提交
# 缺任一条件，端到端只能做到至少一次
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| checkpoint 反复超时失败 | 反压拖住 barrier 对齐，或状态增长过快 | 看算子 busy/背压与快照时长，定位慢算子 |
| 大状态下快照很慢 | 用了全量快照或 HashMap 后端 | 评估 RocksDB 增量 checkpoint，核对状态规模 |
| 重启后计数从头算起 | 快照未生效或 source 偏移未对齐 | 查 checkpoint 配置与 source 可重放位置 |
| 升级后状态丢或对不上 | 未从 savepoint 迁移，后端/结构变更直接换 | 用升级前 savepoint 恢复，核对状态布局 |
| 下游出现重复结果 | sink 非幂等且未开两阶段提交 | 核对 sink 写入方式，补幂等或事务提交 |
| 快照间隔过短堆叠 | 最小间隔与超时配置不合理 | 调大 minPause 与间隔，降低快照压力 |
| 小状态作业状态受限 | 误用 RocksDB 大状态后端 | 小状态可换 HashMap 后端减访问开销 |

## 四、五个坑

1. **只开内部 checkpoint 就宣称端到端精确一次**
   现象：下游重复写或丢数据，结果对不上。
   原因：缺可重放 source 与幂等/事务 sink。
   怎么避免：三个条件齐备再承诺 exactly-once，缺一则按至少一次处理。

2. **大状态用全量快照**
   现象：快照时长逐次拉长，反压下频繁超时。
   原因：HashMap 后端或未启用增量 checkpoint。
   怎么避免：大状态选 RocksDB 增量，只拍变更部分。

3. **反压不治理任由 checkpoint 失败**
   现象：快照反复超时，作业稳定性下降。
   原因：慢算子阻塞 barrier 对齐，未先定位卡点。
   怎么避免：按 busy/背压指标找到慢算子，先解反压再调快照参数。

4. **升级不用 savepoint 直接换集群**
   现象：状态丢失，聚合与窗口从头重算。
   原因：版本或结构变更未走快照迁移。
   怎么避免：升级前触发 savepoint，从镜像恢复到新作业。

5. **快照间隔压得太短**
   现象：快照互相堆叠，资源被快照占用，业务处理被挤压。
   原因：间隔与最小间隔没留缓冲。
   怎么避免：按状态规模设间隔与 minPause，超时给足慢快照余量。

## 五、检查清单

```text
[ ] 理解有状态流处理为何要状态快照与故障恢复
[ ] 按状态规模选 HashMap 或 RocksDB 后端，大状态用增量 checkpoint
[ ] CheckpointConfig 间隔、超时、最小间隔与一致性级别配置合理
[ ] 作业按 EXACTLY_ONCE 配置，快照边界由 barrier 对齐划分
[ ] 能通过算子 busy/背压指标定位反压卡点
[ ] 快照时长拉长先查反压与状态增长，不只调超时
[ ] 升级、调并行度、迁后端前触发 savepoint 并从镜像恢复
[ ] source 记录偏移量可重放，故障后能从快照位置重读
[ ] sink 幂等去重或支持两阶段提交，随 checkpoint 事务落地
[ ] 端到端 exactly-once 三条件齐备才承诺精确一次
```
