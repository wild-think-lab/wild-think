---
title: HDFS 与 MapReduce：分块、副本与三阶段
module: 入门篇
summary: 128MB 块是怎么定的、副本放在哪、MapReduce 的 shuffle 为什么是性能天花板，以及为什么它被 Spark 取代。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「bigdata」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

**HDFS 的设计前提是"磁盘会坏，且比 CPU 便宜"**，所以它选择：分块 + 多副本 + 就近读。这一章讲 block 与副本对写入的影响、小文件为什么拖垮 NameNode、MapReduce 的 map/reduce 计数从哪看；流计算与 Spark 在大数据后续章节，这里不展开。

```
文件 → 切成固定大小的 block（默认 128MB）
每个 block → 3 个副本，放在不同机架的不同 DataNode
NameNode → 只存元数据（哪个 block 在哪台机器），DataNode 存真实数据
```

这解释了三件事：能存超大数据（单文件不受单机磁盘限制）；坏了不丢（3 副本容忍 2 台同时挂）；NameNode 是单点（元数据在内存，大集群需要联邦或高可用）。

### 128MB 这个数字怎么来的

```
块太小 → 元数据过多、寻址开销大
块太大 → 单块计算并行度不足、故障恢复重传代价高
128MB ≈ 一次磁盘顺序读"传输时间远大于寻址时间"的平衡点
```

判据：大量 1KB~1MB 小文件，每个文件一条 block 条目，NameNode 内存被条目数打爆。

### block 与副本对写入的影响

写文件时客户端先向 NameNode 申请 block 位置，再写入第一个 DataNode，由该节点按流水线复制到第二、第三个副本。写是流水线而非客户端写三份，所以客户端上传带宽只需一份。副本数决定可靠性：replication.factor=3 容忍两台节点同时故障；副本数设 1 等于放弃 HDFS 的核心保障。

### 小文件为什么拖垮 NameNode

每个文件、目录、block 都在 NameNode 内存里占一条元数据。小文件数量以百万计时，即使单文件内容很小，元数据占用的内存和寻址开销也会超过数据本身。小文件多的集群表现为 NameNode 堆紧张、启动慢、寻址延迟高。

### MapReduce 三个阶段与计数

```
Map    → 读分片，产出 (k, v)
Shuffle→ 按 key 分区、排序、拉到同一 reducer（最贵的一步）
Reduce → 聚合，写 HDFS
```

Shuffle 是性能天花板：大量磁盘 IO + 网络传输 + 排序，中间结果必须落盘。作业跑完后，map 输出记录数、reduce 输入输出记录数、shuffle 字节数都能在作业计数器里看到，据此判断瓶颈在 map 端还是 shuffle。

### WordCount 数据流与 Combiner

```
输入分片 → map 输出 (word, 1)
→ 分区（hash(word) % reducers）
→ 排序合并（同 key 聚成 [1,1,1]）
→ reduce 求和 → 输出 (word, N)
```

Combiner 在 map 端先局部聚合，减少 shuffle 数据量；但它可能不执行，逻辑必须与 reduce 兼容，不能依赖它保证正确性。

### 为什么被 Spark 取代

| 维度 | MapReduce | Spark |
| --- | --- | --- |
| 中间结果 | 落盘 | 尽量内存 + 可缓存 |
| 迭代计算 | 每轮重启作业 | DAG 内多阶段复用 |
| 表达力 | 只有 map/reduce | SQL/DataFrame/流 |
| 延迟 | 分钟级 | 秒级 |

MapReduce 没死：Hive 底层执行、大批量稳定 ETL 仍有场景；理解 shuffle 是理解 Spark 的基础。

一套合格的 HDFS/MR 理解与一套不合格的，差别在 block 副本清楚、小文件风险有数、计数能定位阶段：

- 合格：块大小与副本策略明确，小文件有合并手段，作业瓶颈按 map/shuffle/reduce 计数定位。
- 不合格：小文件直接入湖，副本设 1 省空间，只看作业成败不看计数，shuffle 倾斜无从判断。

**底线：副本数 ≥3 且机架感知；小文件先合并再入湖；shuffle 是成本中心，优先减数据量；作业计数按阶段读。**

## 二、动手：查看 HDFS 文件、块分布与作业计数

1. 列出目录文件、统计文件数与大小：

```
$ hdfs dfs -ls /data/in
-rw-r--r--   3 hadoop supergroup  134217728 2026-12-03 10:00 /data/in/a.txt
-rw-r--r--   3 hadoop supergroup   46137344 2026-12-03 10:01 /data/in/b.txt

$ hdfs dfs -count /data/in
       2            2       180355072 /data/in

$ hdfs dfs -du -h /data/in
128.0 M  /data/in/a.txt
 44.0 M  /data/in/b.txt
```

预期：`-count` 第二列是文件数、第三列是总大小；`-du -h` 按文件展示占用；两个命令对照可判断是否存在大量小文件。

2. 查看文件的 block 与副本位置：

```
$ hdfs fsck /data/in/a.txt -files -blocks -locations
/data/in/a.txt 134217728 bytes, 1 block(s):  OK
0. BP-1001:blk1001001 len=134217728 repl=3
  10.20.0.11:9866
  10.20.0.12:9866
  10.20.1.11:9866
```

预期：一个 128MB 文件占 1 个 block、3 个副本分布在不同节点；更大的文件会切成多个 block，副本数与 `dfs.replication` 一致。

3. 跑一个 WordCount，从作业计数器看各阶段记录数：

```
$ hadoop jar $HADOOP_HOME/share/hadoop/tools/lib/hadoop-streaming-*.jar \
  -input /data/in -output /data/out \
  -mapper 'wc -w' -reducer 'wc -l'

$ hdfs dfs -cat /data/out/part-00000
hello  2
world  1
```

4. 查看作业计数器，定位瓶颈阶段：

```
$ mapred job -counter job_1733200000000_0001 'org.apache.hadoop.mapreduce.TaskCounter' MAP_OUTPUT_RECORDS
18420
$ mapred job -counter job_1733200000000_0001 'org.apache.hadoop.mapreduce.TaskCounter' REDUCE_INPUT_RECORDS
9630
```

预期：map 输出记录数与 reduce 输入记录数对照，差值反映 shuffle 聚合量；某 reducer 输入远高于其它，是数据倾斜信号。

**演练要求**：能用 ls/count/du 看文件数与大小；fsck 核对 block 与副本分布；小文件有合并计划；作业计数按 map/shuffle/reduce 读；副本数与机架感知符合规划。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| NameNode 内存打满 | 小文件过多 | fsck 文件数、平均块大小 |
| 写入很慢 | 副本流水线阻塞或 DN 磁盘满 | DataNode 日志、磁盘水位 |
| 作业卡在 shuffle 99% | 数据倾斜，单 key 过多 | 各 reducer 输入量与计数器 |
| 读放大严重 | 小 block 加频繁随机读 | 块大小与是否已合并归档 |
| 单点故障风险高 | NameNode 无 HA | HA 配置与元数据备份 |
| 副本数低于规划 | 副本配置被改或节点掉线 | fsck 副本数与 replication 配置 |
| map 输出远大于 reduce 输入 | shuffle 聚合量大 | Combiner 是否生效、key 分布 |
| 作业失败后全量重跑 | 无检查点或推测执行未配 | 任务重试与容错配置 |

## 四、五个坑

1. **把海量小文件直接丢进 HDFS**
   现象：NameNode 堆紧张、启动慢、寻址延迟高。
   原因：每个文件一条元数据条目，数量压垮内存。
   怎么避免：先合并成归档（HAR/SequenceFile）或改用对象存储，小文件批量入库。

2. **副本数设 1 省空间**
   现象：单节点故障后数据丢失。
   原因：放弃了 HDFS 多副本容错的核心保障。
   怎么避免：生产副本数 ≥3，开启机架感知，副本分散到不同机架。

3. **在 map 里做重 IO 或重初始化**
   现象：map 阶段慢，任务反复重启。
   原因：每条记录都重复加载大资源。
   怎么避免：大资源在 setup 阶段一次性加载，map 内只做轻量处理。

4. **依赖 Combiner 保证正确**
   现象：某些数据下结果不对。
   原因：Combiner 可能不执行，或被多次调用。
   怎么避免：Combiner 逻辑必须与 reduce 兼容，正确性由 reduce 保证。

5. **NameNode 与 DataNode 混部在小机器**
   现象：元数据服务被数据 IO 拖慢。
   原因：两类负载争抢同一台机器的内存与磁盘。
   怎么避免：NameNode 独立部署并做 HA，元数据定期备份。

## 五、检查清单

```
[ ] 单文件接近块大小，小文件已合并归档
[ ] 副本数 ≥3，机架感知开启
[ ] NameNode 做 HA 并定期备份元数据
[ ] ETL 输出先合并再入湖
[ ] 能用 ls/count/du 核对文件数与占用
[ ] fsck 能查看 block 数与副本位置
[ ] 理解 shuffle 是成本中心，优先减数据量
[ ] 作业计数器能区分 map/shuffle/reduce 阶段
[ ] 数据倾斜按 reducer 输入量定位
[ ] 小文件增长有监控与定期合并机制
```
