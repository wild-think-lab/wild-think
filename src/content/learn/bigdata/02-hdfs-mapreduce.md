---
title: HDFS 与 MapReduce：分块、副本与三阶段（手把手）
module: 入门篇
summary: 从"一个 100GB 文件，一台机器存不下也算不动"讲起，先讲清 128MB 块怎么定、副本为什么放三个机架、MapReduce 的 shuffle 为什么是天花板，再动手用 Spark RDD 亲手写出 map→shuffle→reduce 三阶段、用分区与 spill 观察磁盘落盘，最后用参数对比解释"为什么它被 Spark 取代"。
minutes: 140
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：本章主路线用 **PySpark 的 RDD API 模拟 MapReduce**（不需要装 Hadoop，CentOS 7 也能做）。想真跑 HDFS 的，看第 C 节的 Docker 路线。

| 系统 | Java | Python | 说明 |
| --- | --- | --- | --- |
| Rocky 9 / Alma 9 | `dnf install -y java-17-openjdk-headless` | 自带 | 推荐 |
| Rocky 8 / Alma 8 | `dnf install -y java-11-openjdk-headless` | 自带 3.6 | 可用 |
| CentOS 7 | `yum install -y java-11-openjdk-headless python3` | 需装 | 可用 |
| Ubuntu / Debian | `apt install -y openjdk-17-jre-headless` | 自带 | 推荐 |
| 想跑真 HDFS | Docker `apache/hadoop:3` | — | 选做 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| PySpark | 见第 1 章第 0 步 |
| 2GB 空闲内存 | local 模式 |

```bash
source ~/bd-venv/bin/activate 2>/dev/null || true
python3 -c "import pyspark; print('pyspark', pyspark.__version__)"
java -version 2>&1 | head -1
# 预期：pyspark 3.5.x；openjdk version "11" 或 "17"
mkdir -p ~/bd-lab/hdfs && cd ~/bd-lab
```

## 一、先弄懂：块、副本、三阶段

### 为什么是 128MB

| 考虑 | 128MB 的理由 |
| --- | --- |
| 寻址时间占比 | 磁盘寻址约 10ms，传输 128MB 约 1s，占比 1% 可接受 |
| NameNode 内存 | 每块约 150 字节元数据，块太小会撑爆内存 |
| 并行度 | 块数决定 map 任务数，太小则任务太碎 |

**可调但别乱调**：`dfs.blocksize` 默认 128MB，大文件顺序读场景可调 256MB。

### 副本为什么是 3

| 副本数 | 能坏几台 | 成本 |
| --- | --- | --- |
| 1 | 0 | 最低，最危险 |
| 2 | 1 | 中 |
| 3 | 2（默认） | 3 倍存储 |
| 机架感知 | 2 个同机架 + 1 个跨机架 | 防整机架断电 |

### MapReduce 的三阶段

```text
Map： 输入分片 → 逐条 map → 输出 (k,v)
Shuffle：分区 → 排序 → 溢写磁盘 → 归并 → 交给 reduce（最贵）
Reduce：按 key 聚合 → 输出
```

**为什么 shuffle 是天花板**：要走网络、要落盘、要排序，数据量是 map 输出的全部。

## 二、动手 A：用 RDD 手写一遍 MapReduce

### 第 1 步：造输入并做 wordcount（三阶段显式化）

```bash
cat > data/words.txt <<'EOF'
水冰月 水野亚美 火野丽
水冰月 木野真琴
爱野美奈子 水冰月 火野丽
土萌萤 水冰月
EOF
wc -l data/words.txt
# 预期：4
```

```bash
cat > mr_wordcount.py <<'PY'
from pyspark.sql import SparkSession

spark = (SparkSession.builder.appName('mr-demo').master('local[2]')
         .config('spark.ui.showConsoleProgress', 'false').getOrCreate())
sc = spark.sparkContext
sc.setLogLevel('ERROR')

lines = sc.textFile('data/words.txt', minPartitions=2)

# ① Map 阶段：每行 → 多个 (word, 1)
pairs = lines.flatMap(lambda line: [(w, 1) for w in line.split()])
print('map 后分区数:', pairs.getNumPartitions())

# ② Shuffle：按 key 重新分区（这里显式做一次，便于观察）
shuffled = pairs.partitionBy(2, lambda k: hash(k) % 2)
print('shuffle 后分区数:', shuffled.getNumPartitions())

# ③ Reduce 阶段：同 key 累加
counts = shuffled.reduceByKey(lambda a, b: a + b)

for k, v in sorted(counts.collect(), key=lambda x: -x[1]):
    print(f'{k}\t{v}')
spark.stop()
PY
python3 mr_wordcount.py 2>&1 | grep -v WARN | tail -10
# 预期：map 后分区数 2 / shuffle 后分区数 2 / 水冰月 4 / 火野丽 2 / 其它 1
```

### 第 2 步：看清"窄依赖 vs 宽依赖"

```bash
cat > dag.py <<'PY'
from pyspark.sql import SparkSession
spark = SparkSession.builder.appName('dag').master('local[2]').getOrCreate()
sc = spark.sparkContext
sc.setLogLevel('ERROR')

rdd = sc.parallelize(range(10), 2)
narrow = rdd.map(lambda x: x * 2)              # 窄依赖：不 shuffle
wide = narrow.map(lambda x: (x % 3, x)).groupByKey()   # 宽依赖：shuffle

print('map 的分区:', narrow.getNumPartitions(), '父分区:', narrow.toDebugString().count(b'('))
print('--- groupByKey 的 DAG ---')
print(wide.toDebugString().decode()[:400])
spark.stop()
PY
python3 dag.py 2>&1 | grep -v WARN | head -14
# 预期：能看到 ShuffledRDD / MapPartitionsRDD 的层级结构（这就是 DAG）
```

| 依赖 | 是否 shuffle | 例子 | 代价 |
| --- | --- | --- | --- |
| 窄依赖 | 否 | `map`、`filter`、`union` | 可流水线，便宜 |
| 宽依赖 | 是 | `groupByKey`、`reduceByKey`、`join` | 网络 + 落盘 |

### 第 3 步：`reduceByKey` vs `groupByKey`（经典对比）

```bash
cat > reduce_vs_group.py <<'PY'
from pyspark.sql import SparkSession
spark = SparkSession.builder.appName('cmp').master('local[2]').getOrCreate()
sc = spark.sparkContext
sc.setLogLevel('ERROR')

data = [(str(i % 100), 1) for i in range(200000)]
rdd = sc.parallelize(data, 4).cache()

a = rdd.reduceByKey(lambda x, y: x + y)      # map 端先局部聚合
b = rdd.groupByKey().mapValues(sum)          # 全量搬到 reduce 端

print('reduceByKey 结果数:', a.count(), '样例:', a.take(2))
print('groupByKey 结果数:', b.count())
spark.stop()
PY
time python3 reduce_vs_group.py 2>&1 | grep -v WARN | tail -4
# 预期：两者结果数一致（100）；groupByKey 通常更慢、更吃内存
```

| API | 是否 map 端预聚合 | 结果类型 | 建议 |
| --- | --- | --- | --- |
| `reduceByKey` | 是 | RDD[(k, v)] | 首选 |
| `aggregateByKey` | 是 | 可换类型 | 求平均等 |
| `groupByKey` | 否 | RDD[(k, Iterable)] | 仅在必须拿全量列表时用 |

## 三、动手 B：观察 shuffle 落盘与分区影响

### 第 1 步：加大数据量看 spill

```bash
cat > spill.py <<'PY'
from pyspark.sql import SparkSession
spark = (SparkSession.builder.appName('spill').master('local[2]')
         .config('spark.local.dir', '/tmp/spark-spill')
         .config('spark.shuffle.file.buffer', '32k')
         .getOrCreate())
sc = spark.sparkContext
sc.setLogLevel('ERROR')

data = [(f'k{i % 1000}', 'x' * 500) for i in range(300000)]
rdd = sc.parallelize(data, 4)
counts = rdd.reduceByKey(lambda a, b: a + b)
print('结果数:', counts.count())

st = sc.statusTracker()
print('stage 数:', len(st.getStageIds(0)))
spark.stop()
PY
rm -rf /tmp/spark-spill; mkdir -p /tmp/spark-spill
python3 spill.py 2>&1 | grep -v WARN | tail -4
ls /tmp/spark-spill | head -5
du -sh /tmp/spark-spill 2>/dev/null
# 预期：结果数 1000；/tmp/spark-spill 下出现 blockmgr 目录（shuffle 数据真的落盘了）
```

### 第 2 步：分区数对耗时的影响

```bash
cat > partitions.py <<'PY'
import time, sys
from pyspark.sql import SparkSession

n = int(sys.argv[1])
spark = SparkSession.builder.appName('part').master('local[2]').getOrCreate()
sc = spark.sparkContext
sc.setLogLevel('ERROR')

data = [(f'k{i % 500}', 1) for i in range(200000)]
rdd = sc.parallelize(data, 4).reduceByKey(lambda a, b: a + b, numPartitions=n)

t = time.time()
total = rdd.map(lambda kv: kv[1]).sum()
print(f'分区={n} 结果={total} 耗时={time.time()-t:.2f}s')
spark.stop()
PY
for n in 1 4 16; do python3 partitions.py $n 2>&1 | grep -v WARN | tail -1; done
# 预期：三行，分区过小时单任务串行更慢；分区过多时任务调度开销上升
```

| 经验 | 数值 |
| --- | --- |
| 每分区数据量 | 100–200MB |
| 分区数 | 集群核数的 2–4 倍 |
| 过多 | 小文件、调度开销 |
| 过少 | 单任务长尾、OOM |

### 第 3 步：DataFrame 版本对照（同一件事）

```bash
python3 - <<'PY' 2>&1 | grep -v WARN | tail -4
from pyspark.sql import SparkSession, functions as F
spark = SparkSession.builder.master('local[2]').appName('df').getOrCreate()
spark.sparkContext.setLogLevel('ERROR')
df = spark.read.text('data/words.txt')
out = (df.select(F.explode(F.split('value', r'\s+')).alias('w'))
         .groupBy('w').count().orderBy(F.desc('count')))
out.show()
spark.stop()
PY
# 预期：与 RDD 版结果一致，但代码短、且能自动优化执行计划
```

## 四、动手 C：真 HDFS（选做）+ 为什么被 Spark 取代

### 第 1 步：Docker 起一个单节点 HDFS

```bash
docker run -d --name hdfs -p 9870:9870 -p 9000:9000 apache/hadoop:3 sleep infinity
docker exec -it hdfs bash -lc '
  hdfs namenode -format -force > /dev/null 2>&1
  hdfs --daemon start namenode
  hdfs --daemon start datanode
  sleep 3
  hdfs dfsadmin -report | head -8
'
# 预期：报告中 Live datanodes (1)，容量与剩余空间
```

### 第 2 步：验证块与副本

```bash
docker exec -it hdfs bash -lc '
  hdfs dfs -mkdir -p /lab
  hdfs dfs -Ddfs.blocksize=1048576 -put /etc/services /lab/services 2>/dev/null || echo "文件不存在就换一个"
  hdfs dfs -stat "%o %r %n" /lab/services
  hdfs fsck /lab/services -files -blocks | head -8
'
# 预期：能看到 blocksize 与 replication；fsck 列出该文件的块清单
```

| 命令 | 作用 |
| --- | --- |
| `hdfs dfs -ls` | 看目录 |
| `hdfs fsck /path -files -blocks` | 看块分布与副本健康 |
| `hdfs dfsadmin -report` | 集群容量与节点 |
| `hdfs dfs -setrep -w 2 /path` | 改副本数 |

### 第 3 步：MR 为什么被 Spark 取代

| 维度 | MapReduce | Spark |
| --- | --- | --- |
| 中间结果 | 每阶段落 HDFS | 内存/本地磁盘，DAG 串联 |
| 迭代计算 | 每轮读写磁盘 | `cache()` 后内存迭代 |
| API | 只有 map/reduce | RDD + DataFrame + SQL + 流 |
| 延迟 | 分钟级 | 秒级 |
| 容错 | 任务重算 | 血缘 + checkpoint |

```bash
echo "结论：MR 的模型没错，错在'每个阶段都落盘'；Spark 保留模型、去掉落盘。"
# 预期：打印结论
```

### 第 4 步：小文件问题（真实高频）

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| NameNode 内存吃紧 | 每个文件/块约 150 字节元数据 | 合并小文件 |
| 查询很慢 | 每个文件一个任务 | `coalesce` 后再写 |
| 流式写入产生海量小文件 | 每次微批一个文件 | 定时 compaction |

```bash
python3 - <<'PY' 2>&1 | grep -v WARN | tail -3
from pyspark.sql import SparkSession
spark = SparkSession.builder.master('local[2]').appName('small').getOrCreate()
spark.sparkContext.setLogLevel('ERROR')
df = spark.range(0, 1000, 1, 200)          # 200 个分区 → 200 个文件
df.write.mode('overwrite').csv('data/out/many')
df.coalesce(2).write.mode('overwrite').csv('data/out/few')
print('done')
spark.stop()
PY
ls data/out/many | wc -l
ls data/out/few | wc -l
# 预期：many 约 200 个 part 文件；few 只有 2 个
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 作业卡在某个 stage | shuffle 数据倾斜 | Spark UI 的 stage 详情 |
| 磁盘被打满 | shuffle spill 太多 | `spark.local.dir` 使用量 |
| 任务数特别多 | 输入文件太小太多 | `ls` 文件数 |
| `groupByKey` OOM | 单 key 数据量过大 | 换 `reduceByKey` |
| HDFS 写入慢 | 副本数 3 + 小文件 | 合并 + 调块大小 |
| NameNode 启动不了 | 没 format 或重复 format | 看 `hdfs namenode -format` 日志 |

## 六、五个坑

1. **用 `groupByKey` 做求和**
   现象：数据全搬到 reduce，OOM。
   怎么避免：`reduceByKey`/`aggregateByKey`。

2. **分区数沿用默认 200**
   现象：小数据 200 个任务，全是调度开销。
   怎么避免：按数据量算，`repartition/coalesce`。

3. **小文件直接进 HDFS**
   现象：NameNode 内存爆。
   怎么避免：先合并再写，或定时 compaction。

4. **以为副本越多越安全**
   现象：写放大 3 倍，集群扛不住。
   怎么避免：默认 3 就够，冷数据可降 2。

5. **在 map 里做重活**
   现象：map 阶段超时、被推测执行打乱。
   怎么避免：map 只做轻量转换，聚合交给 reduce。

## 七、本章要点与练习

**要点**

- 块大小是"寻址占比 + NameNode 内存"的折中，默认 128MB；
- 副本 3 是可靠性与成本的平衡，机架感知防整机架故障；
- MapReduce 三阶段里 shuffle 最贵（网络 + 落盘 + 排序）；
- 窄依赖可流水线，宽依赖必 shuffle；
- MR 被 Spark 取代的核心原因是"中间结果不再落 HDFS"。

**练习**

1. 把 `mr_wordcount.py` 的 `partitionBy(2, ...)` 改成 `partitionBy(4, ...)`，观察输出顺序与分区。
2. 用 `toDebugString()` 打印 `join` 的 DAG，标出 shuffle 边界。
3. 把 `reduce_vs_group.py` 的数据量加到 200 万，对比两者耗时与内存。
4. 用 `coalesce(1)` 重写 `many` 目录，比较文件数与后续读取耗时。
5. 在 HDFS 里对同一文件执行 `-setrep 2`，用 `fsck` 观察副本变化。
