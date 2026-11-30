---
title: Flink 与状态管理：checkpoint 与 exactly-once 的条件
module: 进阶篇
summary: 讲清有状态流处理为什么要管状态、checkpoint 怎么拍快照，以及端到端 exactly-once 成立的三个前提。
minutes: 55
---

## 一、先弄懂它是什么

**有状态流处理的本质，是把"过去来了哪些数据"记在内存里，再和当前数据一起算出结果；一旦进程挂掉，这份记忆就必须能被完整恢复。**

无状态算子只看当前一条记录，处理完就忘；有状态算子（按 key 聚合、去重、会话窗口、模式匹配）必须记住"每个 key 已经累计了什么"。流是永不停机的，故障恢复时不能从头重放全部历史，所以系统必须周期性地给状态拍快照，这就是 checkpoint 要解决的问题。

### 状态分两类，存放位置和恢复语义不同

```
Keyed State（按键状态）
  绑定到流的 key 上，只能在 KeyedStream 的算子里用
  典型：ValueState、ListState、MapState、ReducingState、AggregatingState
  并行度变化时按 key 重新分布，随 key 走

Operator State（算子状态）
  绑定到算子并行实例上，不区分 key
  典型：Source 的消费位点、Sink 的待提交缓冲、自定义对齐缓冲
  并行度变化时按实例重分配（均分或轮转）
```

**判据**：状态只和某个业务 key（如订单号、用户 id）有关，用 keyed state；状态是"这一个并行实例自己的进度"（如消费偏移量），用 operator state。混用会导致并行度调整后状态错乱。

### 状态大小直接决定托管内存与快照成本

```
小状态（几十万 key 以内）：常驻堆内存，访问快，快照开销小
大状态（亿级 key）：堆内存放不下，必须落盘到 RocksDB，访问要走磁盘，快照增量
状态膨胀的常见原因：去重集合只加不减、key 设计过细、会话超时没配 TTL
```

托管内存（managed memory）在批处理中主要给排序、哈希等算子用；流处理的 RocksDB 后端使用堆外本地磁盘存储状态，受 TaskManager 内存与本地磁盘配额约束。状态超出内存预算会触发 RocksDB 写盘、压缩甚至 RocksDB 超时，表现为处理延迟陡增。

### checkpoint：barrier 把无限流切成可快照的片段

```
Source ──┬── record ──┬── record ──┬── Barrier(n) ──┬── record ──►
         │            │            │                │
        上游注入 barrier，编号 n，沿数据流向下游扩散

下游多输入算子：
  对齐（align）：先到的 barrier 通道暂停消费，等所有通道都到 barrier
  对齐完成 → 异步拍状态快照 → 继续放行暂停的通道
  对齐期内其他通道的数据堆积，反压会放大对齐等待时间
```

barrier 是从 source 周期性注入的记录标记，不承载业务数据。快照是异步的：触发后状态后台复制/落盘，主处理流可以继续跑，不阻塞业务太久。对齐是 exactly-once 语义下的要求；at-least-once 可以跳过对齐，barrier 一到就快照，速度更快但恢复后可能重复处理。

### 状态后端：内存型与磁盘型的取舍

| 状态后端 | 状态存放 | 快照方式 | 适用场景 | 主要代价 |
| --- | --- | --- | --- | --- |
| HashMap（Heap） | JVM 堆内存 | 全量快照到远程存储 | 状态小、访问延迟敏感 | 状态大小受堆内存限制，GC 压力大 |
| RocksDB | 本地磁盘（LSM 树） | 增量快照，可压缩 | 状态大、需要水平扩展 | 单次读写走磁盘，延迟高于堆内存 |
| 变体/企业后端 | 以当前版本文档为准 | 以当前版本文档为准 | 特定托管环境 | 先核对官方支持矩阵 |

**判据**：状态远小于堆内存时优先堆后端，少一层磁盘读写；状态增长到亿级 key 或单机内存装不下时，再切 RocksDB。后端不是越快越好，而是和状态规模匹配。

### exactly-once 的三个前提，缺一条都只能是 at-least-once

```
① Source 可重放、可回拨
   消费位点随快照一起保存，故障后从上一个 checkpoint 的位点继续读
   不可重放的 Source（如无重放能力的本地文件流）做不到端到端精确一次

② 状态快照与 Sink 事务绑定到同一个 checkpoint
   状态快照成功的同一个 barrier 周期内，Sink 的待提交数据一起提交
   两阶段提交（2PC）：预提交随快照落盘，快照确认后正式提交

③ Sink 支持幂等写入或事务写入
   幂等：重复写同一主键结果不变（upsert、主键去重表）
   事务：写入在事务内，checkpoint 确认后才 commit，失败则 abort 回滚
```

**边界**：只把 Flink 内部状态配成 exactly-once，不等于端到端 exactly-once。Sink 如果直接 append 写无主键的日志文件，重跑必然产生重复记录；Source 如果不能回拨位点，故障后历史数据无法重建。三者必须同时成立。

### savepoint 与 checkpoint 是两类用途

| 维度 | checkpoint | savepoint |
| --- | --- | --- |
| 触发方式 | 框架按周期自动触发 | 用户手动触发 |
| 目的 | 故障恢复，失败重启后续跑 | 升级、改并行度、迁移、改逻辑、留档 |
| 生命周期 | 按保留策略自动清理 | 长期保留，用户主动删除 |
| 兼容性 | 同一作业版本内恢复 | 要求跨版本兼容，升级时按官方步骤迁移 |

### watermark 与迟到数据决定"状态里的窗口何时关闭"

```
watermark(t)：声明事件时间早于 t 的数据已基本到齐
窗口到 watermark 后触发计算并可清理对应状态
超过 watermark 到达的数据为迟到数据：丢弃 / 进侧输出流 /  allowed lateness 内再更新
```

**判据**：窗口结果比业务明细少，先查 watermark 策略与 allowed lateness；状态里残留大量过期窗口 key，说明窗口触发后没正确清理状态。

## 二、动手：带 keyed state 的 WordCount，开 checkpoint 并观察恢复

示意：以下作业需要 Flink Standalone / YARN / K8s 集群或本地 Flink 运行环境，依赖 Flink DataStream API 与 Kafka connector；参数名以当前版本文档为准。

```java
// WordCountWithCheckpoint.java（示意，Java/Pojo 结构按工程实际补全）
StreamExecutionEnvironment env = StreamExecutionEnvironment.getExecutionEnvironment();

// 周期性 checkpoint，间隔与超时按流量调整；checkpoint 存储路径指向分布式存储
env.enableCheckpointing(60_000L); // 60 秒一次，示意值
CheckpointConfig cfg = env.getCheckpointConfig();
cfg.setCheckpointingMode(CheckpointingMode.EXACTLY_ONCE);
cfg.setCheckpointTimeout(120_000L);
cfg.setMinPauseBetweenCheckpoints(30_000L);
cfg.setTolerableCheckpointFailureNumber(3);
// 状态后端：大状态换 EmbeddedRocksDBStateBackend；小状态用 HashMapStateBackend
env.setStateBackend(new HashMapStateBackend());

// Source：Kafka 可重放，位点纳入快照
KafkaSource<String> source = KafkaSource.<String>builder()
    .setBootstrapServers("kafka-1.internal:9092,kafka-2.internal:9092")
    .setTopics("wc-input")
    .setGroupId("flink-wc")
    .setStartingOffsets(OffsetsInitializer.committedOffsets(OffsetResetStrategy.LATEST))
    .setValueOnlyDeserializer(new SimpleStringSchema())
    .build();

DataStream<String> lines = env.fromSource(source, WatermarkStrategy.noWatermarks(), "kafka-source");

DataStream<Tuple2<String, Long>> counts = lines
    .flatMap((String line, Collector<String> out) -> {
        for (String w : line.split("\\s+")) { if (!w.isEmpty()) out.collect(w); }
    })
    .returns(Types.STRING)
    .keyBy(word -> word)
    .process(new KeyedProcessFunction<String, String, Tuple2<String, Long>>() {
        private ValueState<Long> count;
        @Override
        public void open(Configuration p) {
            count = getRuntimeContext().getState(
                new ValueStateDescriptor<>("count", Long.class));
        }
        @Override
        public void processElement(String word, Context ctx, Collector<Tuple2<String, Long>> out) throws Exception {
            Long c = count.value();
            c = (c == null) ? 1L : c + 1L;
            count.update(c);
            out.collect(Tuple2.of(word, c));
        }
    })
    .returns(Types.TUPLE(Types.STRING, Types.LONG));

// Sink：两阶段提交，依赖 Kafka 事务；语义边界见下方说明
KafkaSink<String> sink = KafkaSink.<String>builder()
    .setBootstrapServers("kafka-1.internal:9092,kafka-2.internal:9092")
    .setRecordSerializer(Schema.of(Types.STRING))
    .setDeliveryGuarantee(DeliveryGuarantee.EXACTLY_ONCE)
    .setTransactionalIdPrefix("wc-tx-")
    .build();
counts.map(r -> r.f0 + "," + r.f1).sinkTo(sink);

env.execute("wordcount-checkpoint");
```

```yaml
# flink-conf.yaml（示意片段，完整项以当前版本文档为准）
execution.checkpointing.interval: 60000
execution.checkpointing.mode: EXACTLY_ONCE
execution.checkpointing.timeout: 120000
execution.checkpointing.min-pause: 30000
state.backend.type: hashmap          # 大状态改为 rocksdb
state.checkpoints.dir: file:///data/flink/checkpoints
state.savepoints.dir: file:///data/flink/savepoints
```

```bash
# 提交作业；故意 kill 一个 TaskManager 后观察从最近 checkpoint 恢复
flink run -c com.example.WordCountWithCheckpoint ./job.jar
flink list
# 触发 savepoint（升级/改并行度前使用）
flink savepoint <jobId> file:///data/flink/savepoints
```

**观察点**：Web UI 的 Checkpoint 页盯两个数：Completed checkpoints 计数是否持续增长、最新 checkpoint 的 State Size 与 Alignment Duration；手动杀 TaskManager 后，日志里应看到从最近一次成功 checkpoint 恢复，Kafka 位点回到该 checkpoint 对应的偏移量。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| checkpoint 频繁超时失败 | 状态过大或快照写远端存储慢 | State Size、快照耗时、远端存储带宽 |
| 对齐时间长、延迟堆积 | 多输入通道速率不均，barrier 等慢通道 | 各输入通道速率、反压指标 |
| 恢复后结果重复 | Sink 只支持 append，未做幂等/事务 | Sink 写入方式、主键去重、事务配置 |
| 状态持续膨胀不释放 | 窗口/key 过期后状态未清理 | TTL 配置、窗口触发与状态清理逻辑 |
| RocksDB 读写延迟陡增 | 本地磁盘满或 compaction 跟不上 | 磁盘容量、 RocksDB compaction 队列 |
| savepoint 升级后无法恢复 | 算子/串行化类结构变了，兼容性破坏 | 算子 uid、类结构变更记录、官方迁移步骤 |
| 窗口统计偏少 | watermark 过激，迟到数据被丢弃 | watermark 策略、allowed lateness、侧输出条数 |

## 四、五个坑

1. **把 Flink 内部 exactly-once 当成端到端不重**：Source 不可重放或 Sink 无幂等，重跑照样重复，必须三段一起核对。
2. **大状态还用堆内存后端**：堆被撑爆触发频繁 Full GC，应切 RocksDB 并用增量快照。
3. **不设状态 TTL**：去重集合、会话状态只增不减，状态随时间无限膨胀。
4. **用 checkpoint 做版本迁移**：checkpoint 不保证跨版本兼容，升级前必须手动触发 savepoint。
5. **exactly-once 模式下忽略对齐成本**：多输入速率悬殊时对齐等待会放大延迟，必要时评估 at-least-once + 幂等 Sink 的组合。

## 五、检查清单

```text
[ ] Source 位点纳入快照，且支持从快照位点重放
[ ] 状态类型与 keyed/operator 归属正确，并行度调整后可重分布
[ ] 状态后端与状态规模匹配，大状态使用 RocksDB 增量快照
[ ] checkpoint 间隔、超时、最小间隔与失败容忍次数已按流量设定
[ ] Sink 开启幂等 upsert 或两阶段事务，事务前缀与隔离策略核对过
[ ] 窗口 watermark、allowed lateness 与迟到侧输出策略已明确并监控
[ ] 升级/改并行度前触发 savepoint，并验证可从该 savepoint 恢复
```
