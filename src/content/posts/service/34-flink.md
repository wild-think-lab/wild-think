---
title: Flink 上手：流处理到底在解决什么问题
description: Checkpoint 与 savepoint 区别，水位线乱序，背压定位与 flink/REST 查作业状态。
date: 2026-06-05
tags: [大数据,Kafka,分布式]
---

### 起因：流任务跑着跑着窗口结果少算，重启后还重复

一条实时聚合任务上线后，每分钟窗口计数偶尔偏少，重启恢复后部分结果又重复。排查分清两个问题：少算是水位线设置不当，乱序数据落进已关闭窗口被丢弃；重复是 Sink 不支持事务或幂等，Checkpoint 恢复后至少一次语义导致重放。Flink 处理乱序、迟到和故障恢复靠水位线、状态和 Checkpoint 机制，一致性要靠这套环节对齐。

### 有界/无界流与事件时间

批处理是把数据攒一段时间一次算完，延迟分钟到小时；流处理数据一到就算，延迟秒级，同时要处理乱序、迟到和故障。用 cron 每分钟跑一次，数据量大时会越跑越慢、追不上进度。

时间口径分事件时间（数据自带的发生时间）和处理时间（机器当前时间）。用处理时间算窗口，迟到数据会算错、结果不稳定；业务窗口应基于事件时间，并配合水位线容忍乱序。Source 要能提供事件时间戳，否则水位线无从生成。

流与批的边界按业务定：实时大屏、风控告警、实时报表走流处理；离线对账、历史回算、全量报表走批。同一套 Flink 可以流批两用，但窗口、时间语义和状态配置要分开评估。无界流要持续运行，必须考虑故障恢复、状态增长和版本升级；有界数据跑完即结束，状态随任务释放。用定时批任务拼实时效果，数据量上涨后会出现延迟堆积，且无法处理迟到与乱序，这是选型阶段就要避开的坑。

### 水位线与乱序迟到

水位线（watermark）是"认为这个时间之前的数据都到了"的进度标记。窗口在水位线超过结束时间后触发计算；水位线之前到达的迟到数据被视为晚到，按策略丢弃或侧输出。

```java
WatermarkStrategy.<Event>forBoundedOutOfOrderness(Duration.ofSeconds(5))
    .withTimestampAssigner((e, ts) -> e.getTs());
```

水位线大小是权衡：设太小，乱序数据落进已关闭窗口导致少算；设太大，窗口迟迟不触发，延迟升高。定水位线要看实测乱序分布，而不是拍固定值。超过容忍度的迟到数据要用侧输出流收集，单独补算或对账，不能直接静默丢掉。

水位线由 Source 或分配器按事件时间推进，空闲分区会拖慢整体水位线：某分区长时间没数据，水位线停在旧位置，其他分区窗口也无法关闭。需要给空闲分区标记空闲，避免空分区卡住全局进度。事件时间戳要从业务字段可靠提取，时钟回拨或字段缺失会让水位线错乱；Source 位点与水位线一起纳入 Checkpoint，恢复后才能从正确位置继续。

### 状态、Checkpoint 与 Savepoint 区别

状态是算子记住的中间结果。Keyed State 按 key 分开（ValueState/ListState/MapState），Operator State 是算子级，比如 Kafka offset。Checkpoint 是周期性自动快照，存到 HDFS/S3，用于故障恢复；Savepoint 是手工触发的快照，用于升级、迁移和版本变更。

| 概念 | 作用与用途 | 常见误配 |
| --- | --- | --- |
| Checkpoint | 周期自动快照，故障恢复并对齐消费位点 | 间隔与业务容忍不匹配，或未开启导致恢复丢状态 |
| Savepoint | 手工触发，升级、迁移、改并行度前留档 | 把 savepoint 当定期备份，长期不做自动快照 |
| Keyed State | 按 key 分区存聚合中间结果 | 状态无 TTL，无限增长撑爆内存/磁盘 |
| Watermark | 随事件推进容忍乱序、关闭窗口 | 取值与实际乱序不符，少算或高延迟 |

重启后数据重复或丢失，先查 Checkpoint 是否开启、Source 是否支持 offset 恢复、Sink 是否幂等或事务。精确一次是端到端承诺：Source 位点、状态快照、Sink 写入三者都对齐才成立；Sink 不支持事务时只能做到至少一次，会重复，需要下游幂等去重。

Checkpoint 间隔按业务可容忍恢复量定：间隔越短恢复重放的数据越少，但快照开销越大；大状态任务还要配置对齐超时与最小间隔，避免快照互相重叠。快照存储用分布式文件系统，开启增量检查点降低大状态开销；保留最近几个 Checkpoint，过期自动清理。Checkpoint 失败要告警，连续失败说明状态增长、存储抖动或并发配置异常，不能让任务在无快照状态下长期运行。Savepoint 不可作为周期备份，它是变更时点的手工留档，与自动 Checkpoint 分工不同。

### 背压定位：flink list 与 REST 查作业

任务变慢先判断是不是背压：下游处理不动，上游速率被拖住。命令行用 `flink list` 看作业与状态，REST API 查作业详情、并发与背压指标。

```bash
# 列出运行与已取消作业
flink list -m yarn-cluster
flink list -m yarn-cluster -r

# REST 查询作业列表与某个作业的运行状态、并发和背压
curl -s http://jobmanager:8081/jobs
curl -s http://jobmanager:8081/jobs/<job-id> | jq .state
curl -s http://jobmanager:8081/jobs/<job-id>/vertices | jq '.vertices[] | {name, status, backpressure}'
```

背压定位顺着瓶颈算子往下游找：某顶点输出缓冲区满、上游被反压，说明该算子处理能力不足。常见原因：key 倾斜，某个 key 数据量是别人百倍，单并发成瓶颈；状态访问慢；外部 Sink 写入受限。判断指标看 busy 时间、缓冲占用和 records 速率，而不是只看 CPU 平均值。

REST 返回的顶点状态要区分 OK、BUSY、BACKPRESSURE：下游受限导致上游被反压时，瓶颈往往在最下游那个慢算子，而不是 CPU 最高的上游。定位后先核对 Sink 写入吞吐、状态后端与磁盘 IO，再考虑扩并行度；盲目加并行度对 key 倾斜无效，需要先打散或加盐。作业重启、扩缩容都应基于 savepoint，保证状态与位点连续。

### 状态 TTL、倾斜与一致性

状态要配 TTL 清理：按 key 存全量历史会让内存或磁盘无限增长。窗口内的中间结果放状态，历史数据写外部存储，状态只留当前需要的部分。

```java
StateTtlConfig ttl = StateTtlConfig.newBuilder(Duration.ofDays(7))
    .setUpdateType(StateTtlConfig.UpdateType.OnCreateAndWrite)
    .cleanupInRocksDBCompactFilter(1000)
    .build();
valueStateDescriptor.enableTtlConfig(ttl);
```

key 倾斜先从数据分布确认，再考虑打散、加盐或扩并行度；并行度调整要基于 savepoint 重启。一致性验证：故障重启后核对窗口结果是否重复、是否少算，Sink 侧做幂等或事务；升级流程走 savepoint，确认快照可恢复再切流量。部署上小规模用会话集群，生产常用 YARN/K8s Application 模式，高可用配多 JobManager 加 ZK/K8s HA。

状态后端决定状态存放位置：堆后端把状态保存在内存，访问快但受堆大小限制；RocksDB 后端把状态落本地磁盘，可承载大状态，代价是序列化与读写开销。大状态任务优先 RocksDB，并开启增量检查点；状态持续上涨时先查 TTL 是否生效、key 是否无限累积，再谈扩内存。检查点到分布式存储的带宽、本地盘剩余空间都会影响快照时长，生产部署要把这些容量纳入规划。

### 本章要点

- 流处理基于事件时间算窗口，处理时间会被迟到数据算错；Source 需提供事件时间戳
- 水位线按实测乱序设定，太小少算、太大高延迟；超容忍迟到数据走侧输出补对账
- Checkpoint 周期自动用于故障恢复，Savepoint 手工触发用于升级迁移，两者用途不混
- 精确一次需 Source 位点、状态快照、Sink 事务/幂等对齐；Sink 非幂等只能至少一次，会重复
- 背压用 flink list 与 REST 查顶点状态和缓冲占用，沿瓶颈算子定位倾斜、慢状态访问或 Sink 受限
- 状态配 TTL 防无限增长，倾斜先看分布再打散或扩并行度，变更基于 savepoint 重启并验证一致性
