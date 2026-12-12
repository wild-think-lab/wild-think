---
title: 大数据到底在解决什么：批、流与湖仓（手把手）
module: 入门篇
summary: 从"一张订单表 3 亿行，报表查询要 40 分钟"讲起，先讲清单机数据库为什么撑不住、批与流各自放过什么、湖与仓的边界在哪，再动手装 PySpark 跑起第一个批作业、用同一个引擎跑一次持续 10 秒的流作业，亲手体会"批是有限集合、流是无限集合"。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：PySpark 需要 **Java 11 或 17**（Spark 3.5 支持 8/11/17，**不支持 21**）。

| 系统 | Java | Python | 说明 |
| --- | --- | --- | --- |
| Rocky 9 / Alma 9 | `dnf install -y java-17-openjdk-headless` | 自带 3.9 | 推荐 |
| Rocky 8 / Alma 8 | `dnf install -y java-11-openjdk-headless` | 自带 3.6 | 可用（3.6 偏老，pip 需升级） |
| CentOS 7 | `yum install -y java-11-openjdk-headless` | `yum install -y python3` | 必须装 python3 |
| Ubuntu 22.04 / 24.04 | `apt install -y openjdk-17-jre-headless` | 自带 | 推荐 |
| Debian 12 | `apt install -y openjdk-17-jre-headless` | 自带 | 推荐 |
| Windows / macOS 本机 | 装 JDK 17 | 3.9+ | 同样可行 |

**内存要求**：4GB 起（Spark local 模式默认吃 1G）。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Java 11/17 | `java -version` 能打出来 |
| Python 3.9+ | 3.6 也能跑但要升 pip |
| pyspark | 约 300MB 下载 |

```bash
java -version 2>&1 | head -2
python3 -V
# 预期：openjdk version "11" 或 "17"；Python 3.x（≥3.6）
```

### 第 0 步：装 PySpark

```bash
python3 -m venv ~/bd-venv
source ~/bd-venv/bin/activate
pip install -U pip -q
pip install pyspark==3.5.1 -q
python3 -c "import pyspark; print('pyspark', pyspark.__version__)"
# 预期：pyspark 3.5.1
```

国内下载慢可加镜像：`pip install -i https://pypi.tuna.tsinghua.edu.cn/simple pyspark==3.5.1`

| 报错 | 原因 | 处置 |
| --- | --- | --- |
| `JAVA_HOME is not set` | 没装 Java 或环境变量缺 | 装 JDK 并 `export JAVA_HOME=...` |
| `Unsupported class file major version 65` | Spark 不支持 Java 21 | 换 Java 17 |
| 下载中断 | 网络 | 换镜像重试 |

## 一、先弄懂：三个"为什么"

### 单机数据库为什么撑不住

| 瓶颈 | 说明 |
| --- | --- |
| 行式存储 | 只查 2 列也要读整行，IO 浪费几十倍 |
| 单机垂直扩展 | 加 CPU/内存有上限，且贵 |
| 事务约束 | 强一致带来锁与日志开销 |
| 无法水平分片查询 | 复杂 JOIN 跨库几乎不可做 |

**大数据的本质**：把"一台更强的机器"换成"很多台普通机器 + 能并行执行的模型"。

### 批与流放过什么

| 维度 | 批处理 | 流处理 |
| --- | --- | --- |
| 输入 | 有界集合（昨天的数据） | 无界集合（永远在来） |
| 延迟 | 分钟到小时 | 秒级甚至毫秒 |
| 正确性 | 可以全量重算 | 只能靠状态与检查点 |
| 典型引擎 | Spark、Hive、MR | Flink、Spark Structured Streaming |

### 湖 vs 仓

| | 数据湖 | 数据仓库 | 湖仓一体 |
| --- | --- | --- | --- |
| 存什么 | 原始文件（Parquet/JSON） | 建模后的表 | 湖上建表（Delta/Iceberg/Hudi） |
| Schema | 读时定义 | 写时强约束 | 表格式管 Schema + 事务 |
| 用户 | 数据工程师 | 分析师 | 两者 |
| 风险 | 变成"数据沼泽" | 贵、僵 | 生态尚在演进 |

## 二、动手 A：第一个批作业（有界数据）

### 第 1 步：造一份订单 CSV

```bash
mkdir -p ~/bd-lab/data && cd ~/bd-lab
python3 - <<'PY'
import random, csv
random.seed(7)
cities = ['太原', '石家庄', '北京', '上海']
with open('data/orders.csv', 'w', newline='', encoding='utf-8') as f:
    w = csv.writer(f)
    w.writerow(['order_id', 'city', 'amount', 'ts'])
    for i in range(1, 20001):
        w.writerow([i, random.choice(cities), round(random.uniform(10, 500), 2),
                    f'2026-12-{random.randint(1,10):02d} 10:{random.randint(0,59):02d}:00'])
print('生成 20000 行')
PY
wc -l data/orders.csv
head -3 data/orders.csv
# 预期：20001 行；表头 + 两行样例
```

### 第 2 步：用 Spark 做一次分组聚合

```bash
cat > batch_job.py <<'PY'
from pyspark.sql import SparkSession
from pyspark.sql import functions as F

spark = (SparkSession.builder
         .appName('batch-demo')
         .master('local[2]')
         .config('spark.sql.shuffle.partitions', '4')
         .getOrCreate())

df = (spark.read.csv('data/orders.csv', header=True, inferSchema=True))

print('行数:', df.count())
print('分区数:', df.rdd.getNumPartitions())

agg = (df.groupBy('city')
         .agg(F.count('*').alias('orders'),
              F.round(F.sum('amount'), 2).alias('gmv'),
              F.round(F.avg('amount'), 2).alias('avg_amount'))
         .orderBy(F.desc('gmv')))
agg.show(truncate=False)

agg.write.mode('overwrite').parquet('data/out/city_gmv')
print('已写出 parquet')
spark.stop()
PY
python3 batch_job.py 2>&1 | grep -v WARN | tail -12
# 预期：打印行数与分区数；表格里 4 个城市按 gmv 降序；最后"已写出 parquet"
```

### 第 3 步：验证产物是列式文件

```bash
ls data/out/city_gmv
python3 - <<'PY'
from pyspark.sql import SparkSession
s = SparkSession.builder.master('local[2]').appName('read').getOrCreate()
s.read.parquet('data/out/city_gmv').show()
s.stop()
PY
# 预期：目录里有 _SUCCESS 与 part-*.parquet；能读回同样的 4 行
```

| 观察点 | 说明 |
| --- | --- |
| 输出是目录不是单文件 | 分布式写入，每个分区一个文件 |
| `_SUCCESS` | 作业成功的标记文件 |
| Parquet | 列式 + 压缩，只读需要的列 |

## 三、动手 B：同一个引擎跑一次流作业

### 第 1 步：用 rate 源造"无限数据"

```bash
cat > stream_job.py <<'PY'
from pyspark.sql import SparkSession
from pyspark.sql import functions as F

spark = (SparkSession.builder
         .appName('stream-demo')
         .master('local[2]')
         .config('spark.sql.shuffle.partitions', '2')
         .getOrCreate())
spark.sparkContext.setLogLevel('ERROR')

# rate 源：每秒 rowsPerSecond 行，永不结束（无界）
src = (spark.readStream
       .format('rate')
       .option('rowsPerSecond', '5')
       .load())

agg = (src.withColumn('bucket', F.col('value') % 5)
          .groupBy('bucket')
          .count())

q = (agg.writeStream
        .outputMode('complete')
        .format('console')
        .option('truncate', 'false')
        .trigger(processingTime='2 seconds')
        .start())

q.awaitTermination(10)     # 只跑 10 秒，方便观察
q.stop()
spark.stop()
print('流作业已停止')
PY
python3 stream_job.py 2>&1 | grep -E 'Batch|bucket|\||流作业' | head -20
# 预期：每 2 秒一个 Batch，5 个 bucket 的 count 持续增长（说明数据是无界的）
```

### 第 2 步：批与流的代码对照

| 环节 | 批 | 流 |
| --- | --- | --- |
| 读 | `spark.read.csv(...)` | `spark.readStream.format(...)` |
| 算 | 同样 DataFrame API | **同样 API** |
| 写 | `.write.parquet(...)` | `.writeStream...start()` |
| 结束 | 自动结束 | 需要 `stop()` 或条件 |

**结论**：Structured Streaming 就是"把批的代码用在无界表上"，这是它比早期 DStream 好用的根本原因。

### 第 3 步：验证"只有流才有的问题"

```bash
cat > stream_late.py <<'PY'
from pyspark.sql import SparkSession
from pyspark.sql import functions as F

spark = SparkSession.builder.master('local[2]').appName('late').getOrCreate()
spark.sparkContext.setLogLevel('ERROR')

src = spark.readStream.format('rate').option('rowsPerSecond', '3').load()
agg = src.groupBy(F.window('timestamp', '5 seconds')).count()

q = (agg.writeStream.outputMode('update').format('console')
     .option('truncate', 'false').trigger(processingTime='2 seconds').start())
q.awaitTermination(12)
q.stop(); spark.stop()
PY
python3 stream_late.py 2>&1 | grep -E 'window|count' | head -12
# 预期：出现按 5 秒窗口分组的统计；窗口会持续被"补写"（update 模式），这就是流特有的状态问题
```

| 流特有难题 | 说明 |
| --- | --- |
| 状态 | 窗口累计、去重都要存状态 |
| 迟到数据 | 到得晚的事件算哪个窗口（watermark） |
| 恰好一次 | checkpoint + 幂等 sink |
| 背压 | 上游太快，下游消费不动 |

## 四、动手 C：湖仓形态与"为什么要表格式"

### 第 1 步：看一眼"朴素数据湖"的问题

```bash
mkdir -p data/lake/orders
cp data/orders.csv data/lake/orders/dt=2026-12-11.csv
cp data/orders.csv data/lake/orders/dt=2026-12-12.csv
ls data/lake/orders
# 预期：两个按日期命名的文件（这就是最朴素的"分区目录"）

python3 - <<'PY'
from pyspark.sql import SparkSession
s = SparkSession.builder.master('local[2]').appName('lake').getOrCreate()
s.sparkContext.setLogLevel('ERROR')
df = s.read.option('header', True).option('inferSchema', True).csv('data/lake/orders')
print('两份文件相加的行数:', df.count())   # 40000，重复数据也照算
s.stop()
PY
# 预期：两份文件相加的行数: 40000 —— 覆盖写变成"重复追加"，没有事务
```

| 朴素湖的问题 | 表格式怎么解决 |
| --- | --- |
| 重复文件无法去重 | 元数据记录"哪些文件属于当前版本" |
| 写到一半失败留下脏文件 | 提交协议（原子提交） |
| 无法 UPDATE/DELETE | 支持行级变更（copy-on-write / merge-on-read） |
| 无法时间旅行 | 保留快照，可按版本读 |

```bash
echo "表格式代表：Delta Lake / Apache Iceberg / Apache Hudi；PySpark 可用 delta-spark 包体验"
echo "pip install delta-spark==3.2.0，然后 .format('delta') 读写"
# 预期：打印说明（选做实验，需额外下载 jar）
```

### 第 2 步：什么时候真的需要大数据栈

| 你的情况 | 建议 |
| --- | --- |
| 单表 < 5000 万行、查询简单 | 加索引 + 读写分离，别上大数据 |
| 需要多表关联分析、数据量 TB 级 | 数仓（ClickHouse/Doris/Spark） |
| 秒级实时看板 | 流处理 + OLAP |
| 只是"日志想存起来" | 对象存储 + 按需查询（Athena/Trino） |
| 团队 3 人以下 | 优先托管服务，别自建集群 |

```bash
echo "判断一句话：数据量 × 查询复杂度 × 实时性要求，三者有一个到极限才值得上栈。"
# 预期：打印判断原则
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 启动报 Java 版本错 | JDK 太新/太旧 | `java -version` |
| `local[*]` 把机器跑死 | 核心数全占 | 改 `local[2]` |
| 输出目录一堆小文件 | 分区太多 | 写前 `coalesce/repartition` |
| 流作业不输出 | 用了 `append` 但没聚合 | 改 `complete/update` |
| 流作业重启后重复 | 没配 checkpoint | `.option('checkpointLocation', ...)` |
| 数据湖行数翻倍 | 覆盖写变追加 | 用表格式或先清目录 |

## 六、五个坑

1. **一上来就搭集群**
   现象：3 台机器跑 5GB 数据，运维成本远超收益。
   怎么避免：先单机 Spark，扛不住再扩。

2. **`master('local[*]')` 用于生产**
   现象：和系统进程抢 CPU。
   怎么避免：本地实验限定 `local[2]`。

3. **流作业不设 checkpoint**
   现象：重启后从头发，重复写。
   怎么避免：`checkpointLocation` + 幂等 sink。

4. **把 CSV 当数据湖长期存储**
   现象：查询慢、无 Schema、无法增量。
   怎么避免：Parquet + 分区目录，或表格式。

5. **以为流处理延迟一定低**
   现象：微批模式下 2 秒一批。
   怎么避免：明确 SLA，选连续处理或更小 trigger。

## 七、本章要点与练习

**要点**

- 大数据 = 多台普通机器 + 可并行模型，不是"更大的数据库"；
- 批处理有界、流处理无界，Structured Streaming 让两者共用一套 API；
- 湖存原始文件，仓存建模表，湖仓用表格式补上事务；
- 只有"量 × 复杂度 × 实时性"到极限才值得上栈；
- 流必配 checkpoint，否则重启即重复。

**练习**

1. 把 `orders.csv` 扩到 20 万行，记录 `count()` 耗时变化。
2. 把 `spark.sql.shuffle.partitions` 改成 1 与 16，各跑一次聚合，比较输出文件数。
3. 给流作业加 `checkpointLocation`，中断后重启，观察是否续上。
4. 用 `explain()` 打印 `agg` 的执行计划，找出 shuffle 发生在哪一步。
5. 用一句话向同事解释：为什么"数据湖里放两个同一天的 CSV"会导致报表翻倍。
