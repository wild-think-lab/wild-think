---
title: Spark 与数据倾斜：为什么任务总卡在 99%（手把手）
module: 熟练篇
summary: 从"10 个任务 9 个秒完，最后一个跑了 40 分钟"讲起，先讲清 DAG 的宽窄依赖与 shuffle 分区怎么把数据集中到一个 key，再动手造一份真实倾斜数据、用任务耗时与分区大小把倾斜量化出来、用加盐、广播 Join、AQE 三种手段分别修好并对比效果。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：只需 PySpark（Java 11/17 + Python 3.9+）。

| 系统 | Java | 说明 |
| --- | --- | --- |
| Rocky 9 / Alma 9 | `dnf install -y java-17-openjdk-headless` | 推荐 |
| Rocky 8 / Alma 8 | `dnf install -y java-11-openjdk-headless` | 可用 |
| CentOS 7 | `yum install -y java-11-openjdk-headless python3` | 可用 |
| Ubuntu / Debian | `apt install -y openjdk-17-jre-headless` | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| PySpark 3.5 | 见第 1 章第 0 步 |
| 4GB 内存 | 倾斜实验要真落盘 |

```bash
source ~/bd-venv/bin/activate 2>/dev/null || true
python3 -c "import pyspark; print(pyspark.__version__)"
mkdir -p ~/bd-lab/skew && cd ~/bd-lab/skew
# 预期：3.5.x
```

## 一、先弄懂：倾斜是怎么形成的

### 一条数据的旅程

```text
map 输出 (key, value)
  → 按 key 哈希取模分区：partition = hash(key) % N
  → 同一个 key 永远进同一个分区
  → 如果某个 key 占了 80% 数据，它所在分区就是"长尾任务"
```

### 倾斜的三种形态

| 形态 | 表现 | 常见来源 |
| --- | --- | --- |
| key 倾斜 | 单 key 数据量巨大 | 热门商品、默认值 `null`、测试账号 |
| 分区键选错 | 某分区无数据/某分区全量 | 按日期分区但数据集中在一天 |
| Join 倾斜 | 大表 join 小表走了 shuffle | 没走广播 |

### 判断"是不是倾斜"的三个证据

| 证据 | 怎么看 |
| --- | --- |
| 任务耗时悬殊 | Spark UI → Stage → Summary Metrics 的 Max/Median |
| shuffle 读写量悬殊 | Shuffle Read Size 最大值远超中位数 |
| 单 task 处理记录数悬殊 | 同一 stage 内 Records 差距几十倍 |

## 二、动手 A：造倾斜并量化它

### 第 1 步：生成"热门 key 占 80%"的数据

```bash
cat > gen.py <<'PY'
from pyspark.sql import SparkSession
spark = SparkSession.builder.master('local[4]').appName('gen').getOrCreate()
spark.sparkContext.setLogLevel('ERROR')

# 1000 个普通 key + 1 个超热 key（占 80%）
df = (spark.range(0, 500000, 1, 8)
      .selectExpr(
        "CASE WHEN id % 10 < 8 THEN 'hot:999' ELSE concat('k', cast(id % 1000 as string)) END AS key",
        "id AS val"))
df.write.mode('overwrite').parquet('data/events')
print('写入完成')
spark.stop()
PY
python3 gen.py 2>&1 | grep -v WARN | tail -2
# 预期：写入完成
```

### 第 2 步：跑一次聚合，观察分区大小

```bash
cat > skew_job.py <<'PY'
import time
from pyspark.sql import SparkSession, functions as F

spark = (SparkSession.builder.master('local[4]').appName('skew')
         .config('spark.sql.shuffle.partitions', '8')
         .getOrCreate())
spark.sparkContext.setLogLevel('ERROR')

df = spark.read.parquet('data/events')
t = time.time()
out = df.groupBy('key').count().orderBy(F.desc('count'))
out.show(5, truncate=False)

# 量化：每个分区的记录数
sizes = out.rdd.mapPartitionsWithIndex(
    lambda i, it: [(i, sum(1 for _ in it))]).collect()
print('分区记录数:', sizes)
print('耗时: %.2fs' % (time.time() - t))
spark.stop()
PY
python3 skew_job.py 2>&1 | grep -v WARN | tail -12
# 预期：hot:999 的 count 约 40 万；分区记录数里有一个明显偏大；耗时可观
```

### 第 3 步：在 Spark UI 里看"长尾任务"

```bash
echo "打开 http://127.0.0.1:4040 → Stages → 找到 shuffle 的 stage → 看 Summary Metrics"
echo "重点看 Max 与 75th percentile 的差距：差 10 倍以上就是倾斜"
# 预期：打印指引（作业运行期间浏览器打开）
```

| 指标 | 正常 | 倾斜 |
| --- | --- | --- |
| Max Duration / Median | < 3 倍 | > 10 倍 |
| Max Shuffle Read Size | 接近均值 | 高出数倍 |
| Max Records | 接近均值 | 差几十倍 |

## 三、动手 B：三种修法逐个验证

### 第 1 步：修法一——加盐（给热 key 拆成 N 份）

```bash
cat > salt.py <<'PY'
import time
from pyspark.sql import SparkSession, functions as F

spark = (SparkSession.builder.master('local[4]').appName('salt')
         .config('spark.sql.shuffle.partitions', '8').getOrCreate())
spark.sparkContext.setLogLevel('ERROR')

SALT = 8
df = spark.read.parquet('data/events')

# ① 打散：hot key 加随机后缀，普通 key 不动
salted = df.withColumn(
    'salted_key',
    F.when(F.col('key').startswith('hot:'),
           F.concat(F.col('key'), F.lit('#'), (F.rand() * SALT).cast('int')))
     .otherwise(F.col('key')))

t = time.time()
partial = salted.groupBy('salted_key').count()          # 局部聚合

# ② 还原：去掉后缀再合并一次
final = (partial
         .withColumn('key', F.regexp_replace('salted_key', '#\\d+$', ''))
         .groupBy('key').agg(F.sum('count').alias('count'))
         .orderBy(F.desc('count')))
final.show(3, truncate=False)
print('加盐耗时: %.2fs' % (time.time() - t))
spark.stop()
PY
python3 salt.py 2>&1 | grep -v WARN | tail -8
# 预期：hot:999 的 count 仍约 40 万（结果正确），耗时明显下降
```

**加盐的代价**：多一次聚合，代码更复杂；只对确认的热 key 加盐。

### 第 2 步：修法二——广播 Join（小表不进 shuffle）

```bash
cat > broadcast.py <<'PY'
import time
from pyspark.sql import SparkSession, functions as F

spark = (SparkSession.builder.master('local[4]').appName('bc')
         .config('spark.sql.autoBroadcastJoinThreshold', '10m').getOrCreate())
spark.sparkContext.setLogLevel('ERROR')

big = spark.read.parquet('data/events')
dim = spark.createDataFrame([('hot:999', '热门商品'), ('k1', '普通商品'), ('k2', '普通商品')],
                            ['key', 'name'])

t = time.time()
joined = big.join(F.broadcast(dim), 'key', 'left')
print('广播 join 行数:', joined.count())
print('耗时: %.2fs' % (time.time() - t))

t = time.time()
joined2 = big.join(dim, 'key', 'left')        # 自动判断是否广播
print('自动 join 行数:', joined2.count())
print('耗时: %.2fs' % (time.time() - t))
print(joined.explain()[:300])
spark.stop()
PY
python3 broadcast.py 2>&1 | grep -v WARN | tail -10
# 预期：两者行数相同；执行计划里出现 BroadcastHashJoin（无 shuffle 的 join）
```

| Join 类型 | 触发条件 | 特点 |
| --- | --- | --- |
| BroadcastHashJoin | 小表 < 阈值（默认 10MB） | 无 shuffle，最快 |
| SortMergeJoin | 两表都大 | 要 shuffle + 排序 |
| ShuffledHashJoin | 一表大但分区后能放下 | 折中 |

### 第 3 步：修法三——AQE 自动处理倾斜

```bash
cat > aqe.py <<'PY'
import time
from pyspark.sql import SparkSession, functions as F

def run(aqe):
    spark = (SparkSession.builder.master('local[4]').appName('aqe-' + str(aqe))
             .config('spark.sql.shuffle.partitions', '8')
             .config('spark.sql.adaptive.enabled', str(aqe).lower())
             .config('spark.sql.adaptive.skewJoin.enabled', str(aqe).lower())
             .config('spark.sql.adaptive.coalescePartitions.enabled', str(aqe).lower())
             .getOrCreate())
    spark.sparkContext.setLogLevel('ERROR')
    df = spark.read.parquet('data/events')
    t = time.time()
    n = df.groupBy('key').count().count()
    print(f'AQE={aqe} 结果={n} 耗时={time.time()-t:.2f}s')
    spark.stop()

run(False)
run(True)
PY
python3 aqe.py 2>&1 | grep -v WARN | tail -3
# 预期：两行，AQE=True 通常更快（自动合并小分区 + 拆分倾斜分区）
```

| AQE 子能力 | 作用 |
| --- | --- |
| `coalescePartitions` | 合并过小的 shuffle 分区 |
| `skewJoin` | 自动拆分超大的 join 分区 |
| `optimizeSkewedJoin` 阈值 | `spark.sql.adaptive.skewJoin.skewedPartitionFactor` |

### 第 4 步：三种修法对比

| 修法 | 适用 | 代价 | 效果 |
| --- | --- | --- | --- |
| 加盐 | 聚合类热 key | 代码复杂、多一次聚合 | 显著 |
| 广播 Join | 一大一小 | 小表必须放得下内存 | 显著 |
| AQE | 通用兜底 | 需 Spark 3.x | 中等偏好 |
| 过滤脏 key | `null`/测试账号 | 可能漏数据 | 直接 |

```bash
cat > null_key.py <<'PY'
from pyspark.sql import SparkSession, functions as F
spark = SparkSession.builder.master('local[2]').appName('nullk').getOrCreate()
spark.sparkContext.setLogLevel('ERROR')
df = spark.createDataFrame([(None, 1), (None, 1), (None, 1), ('a', 1)], ['k', 'v'])
print('未处理:', df.groupBy('k').count().collect())
print('过滤后:', df.filter(F.col('k').isNotNull()).groupBy('k').count().collect())
spark.stop()
PY
python3 null_key.py 2>&1 | grep -v WARN | tail -4
# 预期：null 聚成一条大记录；过滤后只剩 a（生产中要把 null 单独处理，不能直接丢）
```

## 四、动手 C：把倾斜排查流程固化成清单

### 第 1 步：四步定位法

| 步骤 | 动作 | 判据 |
| --- | --- | --- |
| 1 找 stage | Spark UI 找耗时最长的 stage | 是否含 `Exchange`（shuffle） |
| 2 比任务 | Summary Metrics 看 Max/Median | > 10 倍即倾斜 |
| 3 找 key | 对该 stage 的输入抽样 `groupBy(key).count()` 看 Top1 占比 | > 20% 即热 key |
| 4 选手段 | 聚合→加盐；join→广播；无脑→AQE | 见上表 |

```bash
cat > profile_keys.py <<'PY'
from pyspark.sql import SparkSession, functions as F
spark = SparkSession.builder.master('local[4]').appName('profile').getOrCreate()
spark.sparkContext.setLogLevel('ERROR')
df = spark.read.parquet('data/events')
total = df.count()
top = df.groupBy('key').count().orderBy(F.desc('count')).limit(3).collect()
for r in top:
    print(f'{r["key"]}: {r["count"]} 占 {r["count"]/total:.1%}')
spark.stop()
PY
python3 profile_keys.py 2>&1 | grep -v WARN | tail -4
# 预期：hot:999 约占 80% —— 这就是"找 key"这一步的产出
```

### 第 2 步：预防比治疗重要

| 预防手段 | 说明 |
| --- | --- |
| 建表时选好分区键 | 避免全量落一个分区 |
| 写入前过滤脏 key | `null`、`-1`、测试账号 |
| 默认开 AQE | 3.x 生产必开 |
| 大表 join 前先 `count` 小表 | 决定是否 `broadcast` |
| 监控任务耗时分布 | Max/Median 比值入告警 |

```bash
echo "监控指标建议：stage 的 max_task_duration / median_task_duration > 10 且持续 2 个周期 → 告警"
# 预期：打印建议
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 卡在 99% 不动 | 单 task 数据量过大 | Stage 的 Max Records |
| 某个 executor OOM | 热 key 全落一台 | Shuffle Read Size |
| 加盐后结果变多 | 还原逻辑漏了聚合 | 二次 `groupBy` 是否做了 |
| 广播失败 | 小表超阈值/放不进内存 | `autoBroadcastJoinThreshold` |
| AQE 开了没效果 | 版本太低或配置没生效 | `spark.sql.adaptive.enabled` |
| 每次都倾斜在同一 key | 业务本身有超热实体 | 需要业务层拆分 |

## 六、五个坑

1. **直接 `repartition(1000)` 想"打散"**
   现象：同 key 还是同分区，倾斜不变。
   怎么避免：改 key（加盐），不是改分区数。

2. **对所有 key 加盐**
   现象：多一次全量聚合，整体更慢。
   怎么避免：只对 Top N 热 key 加盐。

3. **`collect()` 大结果**
   现象：Driver OOM。
   怎么避免：`show(n)`/`take(n)`/写文件。

4. **`count()` 反复调用**
   现象：每次重算整条 DAG。
   怎么避免：`cache()` 后复用。

5. **以为 AQE 万能**
   现象：join 两端都巨大时仍倾斜。
   怎么避免：AQE + 业务拆分双管。

## 七、本章要点与练习

**要点**

- 倾斜 = 某个 shuffle 分区数据量远超其它，根因是 hash(key) 集中；
- 先用 Max/Median 证明倾斜，再看 Top1 key 占比；
- 聚合倾斜用加盐，join 倾斜用广播，通用兜底用 AQE；
- 脏 key（null/默认值）是隐形热 key；
- 预防靠分区键设计与监控告警。

**练习**

1. 把 `gen.py` 的热 key 占比从 80% 调到 50%，重跑 `skew_job.py` 比较耗时。
2. 把 `SALT` 从 8 改成 2 与 32，记录加盐耗时变化。
3. 给 `broadcast.py` 的 `dim` 加到 200MB，观察广播是否失败并记录报错。
4. 关掉 AQE 开 `spark.sql.adaptive.skewJoin.enabled=true`，说明为什么没效果。
5. 写一条监控规则：如何用 Spark 事件日志算出 Max/Median 比值。
