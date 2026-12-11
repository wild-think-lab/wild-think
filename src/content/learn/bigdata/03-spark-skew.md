---
title: Spark 与数据倾斜：为什么任务总卡在 99%
module: 熟练篇
summary: DAG、宽窄依赖、shuffle 与分区，以及倾斜的四种解法——这一篇直接决定你的作业能不能跑完。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「bigdata」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

**Spark 的核心是"把计算表达成 DAG，能省的落盘全省，但要 shuffle 的地方省不掉"。**

```
窄依赖：父分区 → 子分区一对一（map/filter/union）→ 同一 stage 流水线
宽依赖：父分区 → 子分区多对多（groupBy/join/repartition）→ 必须 shuffle
DAG 被宽依赖切成 stage，stage 之间才落盘
```

这解释了两件事：filter 后再 groupBy 快很多，是因为 shuffle 数据量变小；加一个 repartition 反而更慢，是因为多了一次全量 shuffle。

### shuffle 的真实开销

```
map 端写出：按 key 分区 → 排序 → 落盘（spill）
reduce 端拉取：网络传输 + 归并排序 + 聚合
```

开销 = 磁盘写 + 网络传 + 排序 CPU，三者都随数据量线性增长。

### 数据倾斜是什么

```
某个 key 数据量远大于其它 key → 对应一个 task 处理绝大部分数据
其它 task 几十秒结束，它跑几小时，整个 stage 卡在 99%
```

### 从 Spark UI 定位倾斜 key

```
Stage 详情看各 task 的 Duration、Shuffle Read/Write 大小
Max 与 Median 输入大小差一个数量级以上 → 倾斜
点进倾斜 task，看其处理的 key 分布与来源分区
```

判据：先确认是单 key 倾斜还是分区数过少导致整体慢；两者解法不同。

### 三种解法对比

| 解法 | 做法 | 适用 | 局限 |
| --- | --- | --- | --- |
| 加盐打散 | key 拼随机后缀，两次聚合分摊热点 | 单一大 key（热门商品） | 需二次聚合，代码复杂 |
| 广播 join | `broadcast(smallDf)` 小表不进 shuffle | join 一侧很小 | 小表装得下 driver 内存 |
| 两阶段聚合 | 先局部聚合再全局聚合 | 热点 key 聚合类作业 | 不解决 join 倾斜 |

过滤热点：业务上空值/异常 key 直接丢弃，是最常见的空 key 倾斜处理。

加盐必须两次聚合，否则结果不完整：

```python
salted = df.withColumn('salt', F.floor(F.rand() * 10))
partial = salted.groupBy('key', 'salt').agg(F.sum('v').alias('v'))
final = partial.groupBy('key').agg(F.sum('v').alias('v'))
```

### adaptive 能不能自动救

```
spark.sql.adaptive.enabled：动态调整并行度、合并小分区
adaptive.skewJoin.enabled：识别倾斜 join 并拆分倾斜分区
```

自适应能缓解部分分区不均，但救不了业务上的极端热点 key，也替代不了加盐与广播；开启后仍要看 UI 确认倾斜是否消除。

### 分区数与缓存

分区数据量经验 100~200MB/分区；太少单任务过重 OOM，太多小任务调度开销加小文件。缓存只在中间结果被多次复用时才有价值，用完 `unpersist`。

一套合格的倾斜排查与一套不合格的，差别在 UI 定位到 key、解法对症、自适应不迷信：

- 合格：从 task 时长与 shuffle 量定位倾斜 key，按热点/小表/分区数选解法，开自适应后仍核对指标。
- 不合格：卡 99% 就加内存或 repartition，空 key 不处理，join 不广播，以为 adaptive 自动解决一切。

**底线：先从 UI 定位倾斜 key；热点加盐两阶段、小表广播、分区过少调并行；自适应只缓解不替代；改完核对 task 分布。**

## 二、动手：制造倾斜并修掉它

1. 造倾斜数据并直接聚合，观察 UI 分布：

```python
# skew.py
from pyspark.sql import SparkSession
from pyspark.sql import functions as F

spark = (SparkSession.builder
         .master('local[8]')
         .config('spark.sql.shuffle.partitions', '8')
         .getOrCreate())

n = 2_000_000
df = spark.range(n).withColumn(
    'key', F.when(F.col('id') % 100 == 0, F.lit('hot'))
            .otherwise(F.concat(F.lit('k'), (F.col('id') % 1000).cast('string'))))
df.cache()

agg = df.groupBy('key').count()
agg.orderBy(F.desc('count')).show(5)
```

```
$ spark-submit --master local[8] skew.py
+-----+------+
|  key| count|
|  hot| 20000|
|  k1 |  1999|
```

2. 打开 Spark UI（`http://localhost:4040`）看 Stage 的 task 分布：倾斜 task 的 Shuffle Read 与 Duration 远高于中位数；记下最大与中位输入大小比值。

3. 加盐两阶段打散热点：

```python
salted = df.withColumn('salt', (F.col('id') % 16).cast('string'))
p1 = salted.groupBy('key', 'salt').count()
p2 = p1.groupBy('key').agg(F.sum('count').alias('count'))
p2.orderBy(F.desc('count')).show(5)
```

预期：热点被 16 个分片分摊，最大 task 耗时降到原来约 1/16（二次聚合有上限）；再看 UI，Max/Median 输入大小回到同一量级。

4. 验证倾斜消除的指标：各 task Duration 与 Shuffle Read 接近、无长尾 task、stage 不再卡 99%；join 场景用 `explain()` 确认走了 BroadcastHashJoin。

**演练要求**：UI 能从 task 时长与 shuffle 量定位倾斜 key；三种解法按场景选；自适应参数开过但仍人工核对；改完 Max/Median 回到同量级；分区数按数据量估；中间结果复用才缓存。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Stage 卡 99% | 数据倾斜 | 各 task 输入大小 Max/Median |
| 作业 OOM | 单分区过大或缓存过多 | 分区数与 executor 内存分布 |
| shuffle 数据量巨大 | 宽依赖前未裁剪 | filter/select 位置 |
| join 极慢 | 小表未广播 | explain 是否 BroadcastHashJoin |
| 大量小文件 | 分区数过多 | 输出前 coalesce |
| 任务很碎总耗时长 | 分区数过多调度开销 | 分区数与数据量比 |
| 自适应开了仍有长尾 | 极端热点 key 未打散 | 倾斜 key 分布与加盐方案 |
| 空 key 集中一个分区 | null 落到同一分区 | groupBy 前过滤空 key |

## 四、五个坑

1. **无脑 repartition(1000)**
   现象：多一次全量 shuffle，作业反而更慢。
   原因：分区数盲目调大，没看数据量。
   怎么避免：按 100~200MB/分区估算，先确认是分区过少还是单 key 倾斜。

2. **对空 key 聚合**
   现象：null 全落到一个分区，典型倾斜。
   原因：未过滤空值就 groupBy。
   怎么避免：聚合前过滤或替换空 key，单独统计空值。

3. **缓存大表却只用一次**
   现象：白占内存还拖慢 GC。
   原因：persist 用在单次使用的中间结果。
   怎么避免：只缓存复用结果，用完 unpersist。

4. **collect 拉全量到 driver**
   现象：driver OOM。
   原因：大结果集被拉到单机。
   怎么避免：需要全量先聚合/采样，结果写外部存储。

5. **调大 executor 内存解决一切**
   现象：倾斜不解决，只是延后 OOM。
   原因：把内存当倾斜解法。
   怎么避免：先从 UI 定位倾斜 key，加盐/广播/调并行，内存按剩余需求配。

## 五、检查清单

```
[ ] explain 确认小表 join 走广播
[ ] 宽依赖前先 filter/select 收窄
[ ] 分区数按 100~200MB/分区估算
[ ] 空 key 与热点 key 单独处理
[ ] 热点 key 用加盐两阶段聚合
[ ] 自适应参数开启后仍人工核对 task 分布
[ ] 中间结果只在复用时缓存，用完释放
[ ] 输出前合并小文件
[ ] 改完 Max/Median 输入回到同一量级
[ ] 不把大结果集 collect 到 driver
```
