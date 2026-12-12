---
title: 数据管道实战：Kafka 到 OLAP 的一条完整链路（手把手）
module: 进阶篇
summary: 从"报表数字和业务库对不上，谁也说不清哪一段丢了数据"讲起，先讲清采集/缓冲/计算/服务四段各自该放什么、为什么不建议跳过消息队列，再动手用 Spark 把一条端到端链路跑起来（源→流计算→分区落盘→查询），并用 checkpoint + 幂等重写验证"不丢不重"。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：主路线只用 PySpark（**不需要 Kafka**，用文件流与 rate 源模拟"持续到达"）。想接真 Kafka 的看第 C 节，需要额外 jar。

| 系统 | Java | 说明 |
| --- | --- | --- |
| Rocky 9 / Alma 9 | `dnf install -y java-17-openjdk-headless` | 推荐 |
| Rocky 8 / Alma 8 | `dnf install -y java-11-openjdk-headless` | 可用 |
| CentOS 7 | `yum install -y java-11-openjdk-headless python3` | 可用 |
| Ubuntu / Debian | `apt install -y openjdk-17-jre-headless` | 推荐 |
| 要接真 Kafka | 见[Kafka 章](/wild-think/learn/middleware/06-kafka-in-depth/) | 选做 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| PySpark 3.5 | 见第 1 章第 0 步 |
| 3GB 内存 | 流 + 批同时跑 |

```bash
source ~/bd-venv/bin/activate 2>/dev/null || true
python3 -c "import pyspark; print(pyspark.__version__)"
mkdir -p ~/bd-lab/pipe && cd ~/bd-lab/pipe
# 预期：3.5.x
```

## 一、先弄懂：四段链路各管什么

### 四段职责

| 段 | 职责 | 可选组件 | 不该做什么 |
| --- | --- | --- | --- |
| 采集 | 从业务库/日志拿增量 | CDC（Debezium）、Filebeat、Sqoop | 不做复杂转换 |
| 缓冲 | 削峰、解耦、可回放 | Kafka、Pulsar | 不做业务逻辑 |
| 计算 | 清洗、聚合、关联 | Spark、Flink | 不做存储 |
| 服务 | 供查询 | ClickHouse、Doris、ES | 不做原始数据长期存储 |

### 为什么不能跳过消息队列

| 直连的写法 | 出问题时 |
| --- | --- |
| 业务库 → 直接写 OLAP | 业务库压力大；OLAP 挂了就丢数据 |
| 业务库 → 定时脚本拉 | 只能拉"当前状态"，拿不到变更过程 |
| 有 MQ | 业务只管发，下游随意加消费者；可回放补数据 |

### "不丢不重"的三件套

| 环节 | 手段 |
| --- | --- |
| 源端 | 记录 offset / binlog 位点 |
| 计算 | checkpoint（Spark）或 savepoint（Flink） |
| 目标 | 幂等写（按主键覆盖）或事务写 |

## 二、动手 A：用文件流模拟一条链路

### 第 1 步：造"持续到达"的输入目录

```bash
mkdir -p data/in data/out data/ckpt
cat > gen_files.py <<'PY'
import json, os, time, random, sys

os.makedirs('data/in', exist_ok=True)
random.seed(11)
cities = ['太原', '石家庄', '北京']
for batch in range(5):
    path = f'data/in/orders-{int(time.time())}-{batch}.json'
    with open(path, 'w', encoding='utf-8') as f:
        for i in range(200):
            f.write(json.dumps({
                'order_id': f'{batch}-{i}',
                'city': random.choice(cities),
                'amount': round(random.uniform(10, 300), 2),
                'ts': time.strftime('%Y-%m-%d %H:%M:%S'),
            }, ensure_ascii=False) + '\n')
    print('写入', path, flush=True)
    time.sleep(3)
PY
python3 gen_files.py > gen.log 2>&1 &
sleep 2
ls data/in | head -3
# 预期：已出现 1–2 个 orders-*.json 文件（后面每 3 秒新增一个）
```

### 第 2 步：流作业：清洗 + 按城市聚合 + 落 Parquet

```bash
cat > stream_pipe.py <<'PY'
from pyspark.sql import SparkSession, functions as F

spark = (SparkSession.builder.appName('pipe')
         .master('local[2]')
         .config('spark.sql.shuffle.partitions', '2')
         .getOrCreate())
spark.sparkContext.setLogLevel('ERROR')

schema_hint = 'order_id STRING, city STRING, amount DOUBLE, ts STRING'

raw = (spark.readStream
       .schema(schema_hint)
       .json('data/in'))

clean = (raw
         .filter(F.col('amount') > 0)                    # 清洗：丢掉异常金额
         .withColumn('city', F.coalesce(F.col('city'), F.lit('未知'))))

agg = (clean.groupBy('city')
            .agg(F.count('*').alias('orders'),
                 F.round(F.sum('amount'), 2).alias('gmv')))

q = (agg.writeStream
        .outputMode('complete')
        .format('parquet')
        .option('path', 'data/out/city_gmv')
        .option('checkpointLocation', 'data/ckpt/city_gmv')
        .trigger(processingTime='3 seconds')
        .start())

q.awaitTermination(20)
q.stop()
spark.stop()
print('流作业结束')
PY
python3 stream_pipe.py 2>&1 | grep -v WARN | tail -4
# 预期：流作业结束；data/out/city_gmv 下出现 parquet 文件
```

### 第 3 步：查询"服务层"

```bash
python3 - <<'PY' 2>&1 | grep -v WARN | tail -10
from pyspark.sql import SparkSession
s = SparkSession.builder.master('local[1]').appName('serve').getOrCreate()
s.sparkContext.setLogLevel('ERROR')
df = s.read.parquet('data/out/city_gmv')
df.orderBy('city').show(truncate=False)
print('总 GMV:', df.agg({'gmv': 'sum'}).collect()[0][0])
s.stop()
PY
# 预期：三行城市聚合 + 总 GMV（数字应与输入总量吻合）
```

| 段 | 本实验对应 |
| --- | --- |
| 采集 | `gen_files.py` 持续写 json |
| 缓冲 | `data/in` 目录（真实场景换 Kafka topic） |
| 计算 | `stream_pipe.py` |
| 服务 | `data/out/city_gmv`（真实场景换 ClickHouse） |

## 三、动手 B：验证"不丢不重"

### 第 1 步：杀掉作业再重启（验证 checkpoint）

```bash
rm -rf data/out/city_gmv data/ckpt/city_gmv
python3 gen_files.py > gen2.log 2>&1 &
python3 stream_pipe.py > s1.log 2>&1 &
SP=$!
sleep 8
kill -9 $SP 2>/dev/null; echo "已强杀作业"
sleep 1
python3 stream_pipe.py > s2.log 2>&1
grep -c '流作业结束' s2.log
# 预期：1（重启后能继续，不从头再来）
```

**判断有没有重复**：

```bash
python3 - <<'PY' 2>&1 | grep -v WARN | tail -6
from pyspark.sql import SparkSession
s = SparkSession.builder.master('local[1]').appName('chk').getOrCreate()
s.sparkContext.setLogLevel('ERROR')
df = s.read.parquet('data/out/city_gmv')
print('总 GMV:', df.agg({'gmv':'sum'}).collect()[0][0])
print('总单量:', df.agg({'orders':'sum'}).collect()[0][0])
s.stop()
PY
# 预期：与输入文件条数一致（200 × 生成批次数）；若翻倍说明 checkpoint 失效
```

```bash
echo "输入总条数：$(cat data/in/*.json | wc -l)"
# 预期：与上面"总单量"一致（complete 模式每次重写全量，所以是"最新快照"，不是累加）
```

### 第 2 步：换成"追加 + 幂等覆盖"（生产常用）

```bash
cat > foreach_batch.py <<'PY'
from pyspark.sql import SparkSession, functions as F

spark = (SparkSession.builder.appName('pipe2').master('local[2]')
         .config('spark.sql.shuffle.partitions', '2').getOrCreate())
spark.sparkContext.setLogLevel('ERROR')

raw = spark.readStream.schema('order_id STRING, city STRING, amount DOUBLE, ts STRING').json('data/in')

def upsert(batch_df, batch_id):
    """幂等写：按 city 覆盖，等价于 OLAP 的 UPSERT"""
    agg = (batch_df.groupBy('city')
           .agg(F.count('*').alias('orders'), F.round(F.sum('amount'), 2).alias('gmv')))
    (agg.write.mode('overwrite')
        .option('path', 'data/out/city_gmv_idem')
        .parquet('data/out/city_gmv_idem/%d' % batch_id))
    print('batch', batch_id, '写入', agg.count(), '行', flush=True)

q = (raw.writeStream
     .foreachBatch(upsert)
     .option('checkpointLocation', 'data/ckpt/idem')
     .trigger(processingTime='3 seconds')
     .start())
q.awaitTermination(15)
q.stop(); spark.stop(); print('done')
PY
rm -rf data/ckpt/idem data/out/city_gmv_idem
python3 foreach_batch.py 2>&1 | grep -E 'batch|done' | tail -6
ls data/out/city_gmv_idem | head -5
# 预期：多个 batch 目录，每个 batch 是一次幂等写（生产中按主键 UPSERT 到 OLAP）
```

| 写模式 | 语义 | 重复风险 |
| --- | --- | --- |
| `append` | 只追加新数据 | 重启可能重复 |
| `complete` | 每次全量重写 | 不重复，但代价高 |
| `foreachBatch` + 幂等 | 按批次 upsert | **推荐** |

### 第 3 步：端到端对账（最重要的一步）

```bash
cat > reconcile.py <<'PY'
import glob, json
from pyspark.sql import SparkSession

# 源端自己算一遍
src_total = 0.0
src_count = 0
for p in glob.glob('data/in/*.json'):
    for line in open(p, encoding='utf-8'):
        d = json.loads(line)
        if d['amount'] > 0:
            src_total += d['amount']; src_count += 1

s = SparkSession.builder.master('local[1]').appName('rec').getOrCreate()
s.sparkContext.setLogLevel('ERROR')
df = s.read.parquet('data/out/city_gmv')
out_total = df.agg({'gmv':'sum'}).collect()[0][0]
out_count = df.agg({'orders':'sum'}).collect()[0][0]
print(f'源端: {src_count} 单 / {src_total:.2f} 元')
print(f'目标: {out_count} 单 / {out_total:.2f} 元')
print('一致' if abs(src_total - out_total) < 0.01 and src_count == out_count else '不一致，需排查')
s.stop()
PY
python3 reconcile.py 2>&1 | grep -v WARN | tail -4
# 预期：源端与目标端金额、单量一致
```

| 对账不一致的排查顺序 | 查什么 |
| --- | --- |
| 1 | 源端过滤条件是否一致（`amount > 0`） |
| 2 | 是否有批次重复计入 |
| 3 | 时间窗口是否截断（作业停得早） |
| 4 | 数值精度（`double` 与 `decimal`） |

## 四、动手 C：接入真 Kafka（选做）

### 第 1 步：加 kafka 连接器

```bash
# 需要联网下载 jar（Spark 不带 kafka 源）
pip install -q pyspark==3.5.1
# 运行时可指定：--packages org.apache.spark:spark-sql-kafka-0-10_2.12:3.5.1
echo "用 spark-submit 或 spark.jars.packages 加载连接器"
# 预期：打印说明（无网环境跳过本节）
```

### 第 2 步：读取与写入

```bash
cat > kafka_pipe.py <<'PY'
from pyspark.sql import SparkSession, functions as F

spark = (SparkSession.builder.appName('kpipe').master('local[2]')
         .config('spark.jars.packages', 'org.apache.spark:spark-sql-kafka-0-10_2.12:3.5.1')
         .getOrCreate())
spark.sparkContext.setLogLevel('ERROR')

df = (spark.readStream.format('kafka')
      .option('kafka.bootstrap.servers', '127.0.0.1:9092')
      .option('subscribe', 'orders')
      .option('startingOffsets', 'earliest')
      .load())

parsed = (df.selectExpr('CAST(value AS STRING) AS v')
            .select(F.from_json('v', 'order_id STRING, city STRING, amount DOUBLE').alias('d'))
            .select('d.*'))

q = (parsed.writeStream.format('parquet')
     .option('path', 'data/out/from_kafka')
     .option('checkpointLocation', 'data/ckpt/kafka')
     .trigger(processingTime='5 seconds')
     .start())
q.awaitTermination(30); q.stop(); spark.stop()
PY
echo "有 Kafka 时执行：python3 kafka_pipe.py（需先在 Kafka 里生产几条 json 消息）"
# 预期：打印执行提示
```

### 第 3 步：四段链路的选型对照

| 数据量 / 要求 | 采集 | 缓冲 | 计算 | 服务 |
| --- | --- | --- | --- | --- |
| 小（GB 级、分钟级） | 定时脚本 | 可省 | Spark 批 | MySQL/PG |
| 中（TB 级、分钟级） | CDC | Kafka | Spark | ClickHouse |
| 大（TB+、秒级） | CDC + 日志采集 | Kafka 多分区 | Flink | Doris/ClickHouse |
| 仅日志分析 | Filebeat | Kafka | Spark/Trino | ES/对象存储 |

```bash
echo "选型原则：先定 SLA（延迟、吞吐、成本），再选组件；不要为了'技术先进'上 Flink。"
# 预期：打印原则
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 重启后数据翻倍 | 没 checkpoint / 用了 append | `checkpointLocation` |
| 数据变少 | 过滤条件与源端不一致 | 对账脚本 |
| 流作业不退出 | 没设 `awaitTermination` 超时 | 加时长 |
| 输出一堆小文件 | 每批一个文件 | 定时 compaction |
| 读 Kafka 卡住 | topic 名/分区/权限 | `kafka-consumer-groups` |
| 金额有小数误差 | `double` 精度 | 改 `decimal(18,2)` |

## 六、五个坑

1. **跳过缓冲直连**
   现象：OLAP 一抖就丢数据、无法回放。
   怎么避免：至少留一个可回放的中间层。

2. **`append` 模式 + 无 checkpoint**
   现象：重启重复写入。
   怎么避免：checkpoint + 幂等写。

3. **`complete` 模式用于大表**
   现象：每批全量重写，越跑越慢。
   怎么避免：改用 `foreachBatch` upsert。

4. **不做端到端对账**
   现象：出问题才发现口径不一致。
   怎么避免：每天自动对账一次。

5. **用 `double` 存金额**
   现象：对账差几分钱。
   怎么避免：`decimal(18,2)`。

## 七、本章要点与练习

**要点**

- 四段：采集、缓冲、计算、服务，各司其职；
- 缓冲层存在的意义是削峰、解耦、可回放；
- 不丢不重靠 offset + checkpoint + 幂等写三件套；
- `append/complete/foreachBatch` 三种写模式各有取舍；
- 没有对账的管道等于没做。

**练习**

1. 把 `trigger` 从 3 秒改成 1 秒，观察输出文件数量与耗时变化。
2. 删掉 checkpoint 重启一次，记录"总单量"翻倍的现象。
3. 给 `reconcile.py` 加"按城市对账"，找出差异最大的城市。
4. 把金额字段改成 `decimal(18,2)`，重跑对账看是否还有误差。
5. 用一句话解释：为什么"complete 模式"不会重复但代价高。
