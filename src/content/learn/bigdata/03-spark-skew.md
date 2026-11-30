---
title: Spark 与数据倾斜：为什么任务总卡在 99%
module: 熟练篇
summary: DAG、宽窄依赖、shuffle 与分区，以及倾斜的四种解法——这一篇直接决定你的作业能不能跑完。
minutes: 55
---

## 一、先弄懂它是什么

**Spark 的核心是"把计算表达成 DAG，能省的落盘全省，但要 shuffle 的地方省不掉"。**

```
窄依赖：父分区 → 子分区 一对一（map/filter/union）→ 可在同一 stage 流水线执行
宽依赖：父分区 → 子分区 多对多（groupBy/join/repartition）→ 必须 shuffle
DAG 被宽依赖切成 stage，stage 之间才落盘
```

**这解释了两件事**：

```
① 为什么 filter 后再 groupBy 会快很多：shuffle 的数据量变小了
② 为什么"加一个 repartition 反而更慢"：多了一次全量 shuffle
```

### shuffle 的真实开销

```
map 端写出：按 key 分区 → 排序 → 落盘（spill）
reduce 端拉取：网络传输 + 归并排序 + 聚合
```

开销 = 磁盘写 + 网络传 + 排序 CPU，**三者都随数据量线性增长**。

### 数据倾斜是什么

```
某个 key 的数据量远大于其它 key → 对应的一个 task 要处理绝大部分数据
其它 task 几十秒结束，它跑几小时，整个 stage 就卡在 99%
```

**判据**：Spark UI 的 Stage 详情里，**Max 与 Median 的输入大小差一个数量级以上** → 倾斜。

### 四种解法

| 解法 | 做法 | 适用 |
| --- | --- | --- |
| 过滤热点 | 业务上空值/异常 key 直接丢弃 | 空 key 倾斜（最常见） |
| 加盐打散 | key 后拼随机后缀，聚合后再二次聚合 | 单一大 key（如热门商品） |
| 广播小表 | `broadcast(smallDf)` 让小表不进 shuffle | join 中一侧很小 |
| 提高并行度 | `repartition` / `spark.sql.shuffle.partitions` | 分区数过少导致的整体慢 |

**加盐的逻辑必须"两次聚合"**，否则打散后的结果不完整：

```python
# 第一次：加随机前缀后局部聚合
salted = df.withColumn('salt', F.floor(F.rand() * 10))
partial = salted.groupBy('key', 'salt').agg(F.sum('v').alias('v'))

# 第二次：去掉盐，再聚合
final = partial.groupBy('key').agg(F.sum('v').alias('v'))
```

### 分区数怎么定

```
经验：分区数据量 100~200MB / 分区；分区数 ≈ 总数据量 / 150MB
太少 → 单任务过重、OOM、倾斜放大
太多 → 小任务调度开销、小文件
```

**判据**：`spark.sql.shuffle.partitions` 默认 200，数据只有几 GB 时会导致大量空任务。

### 缓存与持久化

```
cache()/persist() → 只在"被多次使用"的中间结果上才有价值
MEMORY_ONLY 内存不够会丢分区重算；MEMORY_AND_DISK 更稳
用完 unpersist()，否则占内存
```

## 二、动手：制造倾斜并修掉它

```python
# skew.py
from pyspark.sql import SparkSession, functions as F

spark = (SparkSession.builder
         .master('local[8]')
         .config('spark.sql.shuffle.partitions', '8')
         .getOrCreate())

# 造数据：99% 的行 key 都是 hot
n = 2_000_000
df = spark.range(n).withColumn(
    'key', F.when(F.col('id') % 100 == 0, F.lit('hot')).otherwise(F.concat(F.lit('k'), (F.col('id') % 1000).cast('string'))
)
df.cache()

# 直接聚合：观察倾斜
agg = df.groupBy('key').count()
agg.orderBy(F.desc('count')).show(5)

# 加盐两阶段
salted = df.withColumn('salt', (F.col('id') % 16).cast('string'))
p1 = salted.groupBy('key', 'salt').count()
p2 = p1.groupBy('key').agg(F.sum('count').alias('count'))
p2.orderBy(F.desc('count')).show(5)
```

```bash
spark-submit --master local[8] skew.py
# 打开 http://localhost:4040 看 Stage 的 task 输入分布
```

**观察点**：第一次聚合时某个 task 的 Shuffle Read 远大于其它；加盐后 16 个任务分摊热点，最大任务耗时降到原来的约 1/16（有上限，因为还要二次聚合）。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Stage 卡 99% | 数据倾斜 | 各 task 输入大小 Max/Median |
| 作业 OOM | 单分区过大 / 缓存过多 | 分区数、executor 内存分布 |
| shuffle 数据量巨大 | 宽依赖前未裁剪 | filter/select 位置 |
| 大量小文件 | 分区数过多 | 输出前 `coalesce` |
| 任务很碎、总耗时长 | 分区数过多（调度开销） | 分区数与数据量比 |
| join 极慢 | 小表未广播 | `explain()` 看是否 BroadcastHashJoin |

## 四、五个坑

1. **无脑 `repartition(1000)`**：多一次全量 shuffle，可能更慢。
2. **对空 key 聚合**：null 全落到一个分区，典型倾斜。
3. **缓存了大表却只用一次**：白占内存还拖慢 GC。
4. **`collect()` 拉全量数据到 driver**：driver OOM 的头号原因。
5. **调大 executor 内存解决一切**：倾斜不解决，只是延后 OOM。

## 五、检查清单

```
[ ] `explain()` 确认 join 走了广播（小表）
[ ] 宽依赖前先 filter/select 收窄
[ ] 分区数按 100~200MB/分区 估算
[ ] 空 key / 热点 key 单独处理
[ ] 中间结果只在复用时缓存，用完释放
[ ] 输出前合并小文件
```
