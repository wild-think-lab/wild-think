---
title: HDFS 与 MapReduce：分块、副本与三阶段
module: 入门篇
summary: 128MB 块是怎么定的、副本放在哪、MapReduce 的 shuffle 为什么是性能天花板，以及为什么它被 Spark 取代。
minutes: 50
---

## 一、先弄懂它是什么

**HDFS 的设计前提是"磁盘会坏，且比 CPU 便宜"**，所以它选择：分块 + 多副本 + 就近读。

```
文件 → 切成固定大小的 block（默认 128MB）
每个 block → 3 个副本，放在不同机架的不同 DataNode
NameNode → 只存元数据（哪个 block 在哪台机器），DataNode 存真实数据
```

**这解释了三件事**：

```
① 为什么能存超大数据：单文件不受单机磁盘限制
② 为什么坏了不丢：3 副本容忍 2 台机器同时挂
③ 为什么 NameNode 是单点：元数据内存有限，大集群需要联邦/高可用
```

### 128MB 这个数字怎么来的

```
块太小 → 元数据过多、寻址开销大
块太大 → 单块计算并行度不足、故障恢复时重传代价高
128MB ≈ 一次磁盘顺序读的"传输时间远大于寻址时间"的平衡点
```

**判据**：大量 1KB~1MB 小文件 → 每个文件一个 block 条目，NameNode 内存被打爆。

### MapReduce 的三个阶段

```
Map    → 读分片，产出 (k, v)
Shuffle→ 按 key 分区、排序、拉取到同一 reducer（最贵的一步）
Reduce → 聚合，写 HDFS
```

**Shuffle 是天花板的原因**：大量磁盘 I/O + 网络传输 + 排序，中间结果必须落盘。

### 一个经典问题：WordCount 的数据流

```
输入分片 → map 输出 (word, 1)
→ 分区（hash(word) % reducers）
→ 排序合并（同 key 聚成 [1,1,1]）
→ reduce 求和 → 输出 (word, N)
```

**Combiner 的作用**：在 map 端先局部聚合，减少 shuffle 数据量——**这是 MapReduce 唯一的"免费优化"**。

### 为什么被 Spark 取代

| 维度 | MapReduce | Spark |
| --- | --- | --- |
| 中间结果 | 落盘 | 尽量内存 + 可缓存 |
| 迭代计算 | 每轮重启作业 | DAG 内多阶段复用 |
| 表达力 | 只有 map/reduce | SQL/DataFrame/流 |
| 延迟 | 分钟级 | 秒级 |

**但 MapReduce 没死**：Hive 的底层执行、大批量稳定 ETL 仍有场景；理解它的 shuffle 是理解 Spark 的基础。

### HDFS 的读写流程（要点）

```
读：Client → NameNode 拿 block 位置 → 直接连 DataNode 读（就近选副本）
写：Client → NameNode 申请 → 写入第一个 DN → 流水线复制到第二、第三个 DN
```

**关键**：写是"流水线"而非"客户端写三份"，所以客户端上传带宽只需一份。

## 二、动手：跑通一个本地 HDFS 与 WordCount

```bash
# 单机伪分布式（Docker 方式最快）
docker run -d --name hdfs -p 9870:9870 -p 9000:9000 \
  -e CLUSTER_NAME=test apache/hadoop:3 hdfs

# 进容器操作
docker exec -it hdfs bash
hdfs dfs -mkdir -p /data/in
echo "hello world hello" > a.txt
hdfs dfs -put a.txt /data/in/
hdfs dfs -ls /data/in
hdfs dfs -cat /data/in/a.txt
```

```bash
# 用 streaming 跑 WordCount（不需要写 Java）
hadoop jar $HADOOP_HOME/share/hadoop/tools/lib/hadoop-streaming-*.jar \
  -input /data/in -output /data/out \
  -mapper 'wc -w' -reducer 'wc -l'
hdfs dfs -cat /data/out/part-00000
```

**观察点**：`hdfs dfs -ls` 显示的是逻辑文件，真实 block 在 DataNode 目录里；`-put` 一个 300MB 文件会看到 3 个 block（128+128+44）。

```bash
# 看 block 分布
hdfs fsck /data/in/a.txt -files -blocks -locations
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| NameNode 内存打满 | 小文件过多 | `fsck` 文件数、块大小设置 |
| 写入很慢 | 副本流水线阻塞/DN 磁盘满 | DataNode 日志、磁盘 |
| 作业卡在 shuffle 99% | 数据倾斜（单 key 过多） | 各 reducer 输入量 |
| 读放大严重 | 小 block + 频繁随机读 | 块大小、是否合并 |
| 单点故障 | NameNode 无 HA | `dfs.ha.namenodes` 配置 |
| 作业失败后全量重跑 | 未开推测执行/无 checkpoint | 任务重试配置 |

## 四、五个坑

1. **把海量小文件直接丢进 HDFS**：先合并成归档（HAR）或改用对象存储。
2. **副本数设 1 "省空间"**：等于放弃 HDFS 的核心保障。
3. **在 map 里做重 IO**：应放到 setup 一次性加载。
4. **依赖 Combiner 保证正确**：它可能不执行，逻辑必须与 reduce 兼容。
5. **把 NameNode 和 DataNode 混部在一台小机器**：元数据被数据 IO 拖死。

## 五、检查清单

```
[ ] 单文件接近块大小，避免小文件
[ ] 副本数 ≥ 3，机架感知开启
[ ] NameNode 做 HA + 定期元数据备份
[ ] ETL 输出先合并再入湖
[ ] 理解 shuffle 是成本中心，优先减数据量
```
