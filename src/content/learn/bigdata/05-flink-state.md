---
title: Flink 与流式状态：窗口、Watermark 与恰好一次（手把手）
module: 进阶篇
summary: 从"实时大屏上的数字比实际订单少了一截"讲起，先讲清流处理为什么会乱序、watermark 在等什么、状态存在哪、checkpoint 怎么做到恰好一次，再动手用 Spark 结构化流复现乱序与去重（无需装 Flink），最后用 Docker 起一个 Flink 跑通带 checkpoint 的作业。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：主路线用 PySpark 讲清语义（Java 11/17 即可）。第 C 节的 Flink 需要 Java 11/17 + Docker 或 tgz。

| 系统 | Java | 说明 |
| --- | --- | --- |
| Rocky 9 / Alma 9 | `dnf install -y java-17-openjdk-headless` | 推荐 |
| Rocky 8 / Alma 8 | `dnf install -y java-11-openjdk-headless` | 可用 |
| CentOS 7 | `yum install -y java-11-openjdk-headless python3` | 可用（Flink 用 tgz） |
| Ubuntu / Debian | `apt install -y openjdk-17-jre-headless` | 推荐 |
| Flink（选做） | Docker `flink:1.19-scala_2.12` | 1.19 支持 Java 11/17 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| PySpark 3.5 | 见第 1 章第 0 步 |
| 3GB 内存 | 流作业 + Docker 同时跑 |

```bash
source ~/bd-venv/bin/activate 2>/dev/null || true
python3 -c "import pyspark; print(pyspark.__version__)"
mkdir -p ~/bd-lab/flink && cd ~/bd-lab/flink
# 预期：3.5.x
```

## 一、先弄懂：流的四个基本问题

### 问题一：数据为什么乱序

| 原因 | 说明 |
| --- | --- |
| 多分区并行产生 | 分区之间没有全局顺序 |
| 网络与重试 | 先发的消息后到 |
| 客户端时钟不准 | 事件时间偏差 |

**推论**：不能"来一条算一条"，必须按**事件时间**分窗口，并允许等待。

### 问题二：watermark 在等什么

```text
watermark = 已见最大事件时间 - 允许迟到时长
窗口 [10:00, 10:05) 在 watermark >= 10:05 时才触发计算
```

| 概念 | 含义 |
| --- | --- |
| 事件时间 | 数据里自带的 `ts` |
| 处理时间 | 机器当前时间 |
| 允许迟到 | 窗口关掉后还给多久的宽限 |
| 迟到数据 | watermark 之后到的，默认丢弃，可侧输出收集 |

### 问题三：状态存在哪

| 类型 | 例子 | 存储 |
| --- | --- | --- |
| Keyed State | 每个用户最近一次登录 | 内存 + RocksDB |
| Operator State | Kafka 消费 offset | 内存 + checkpoint |
| 窗口状态 | 5 分钟内的累加值 | 内存，窗口结束清理 |

### 问题四：恰好一次靠什么

```text
源端可回放（Kafka offset）+ 状态快照（checkpoint）+ 目标端幂等/事务
= 端到端恰好一次
```

| 语义 | 含义 | 代价 |
| --- | --- | --- |
| at-most-once | 可能丢 | 最低 |
| at-least-once | 可能重 | 低 |
| exactly-once | 不丢不重 | 需 checkpoint + 幂等 |

## 二、动手 A：乱序 + watermark + 去重（PySpark）

### 第 1 步：造带乱序的输入

```bash
mkdir -p data/in data/out data/ckpt
cat > gen_late.py <<'PY'
import json, os, time, random

os.makedirs('data/in', exist_ok=True)
random.seed(7)
base = 1_700_000_000  # 固定基准秒
rows = []
for i in range(30):
    # 事件时间递增，但故意打乱写入顺序
    rows.append({'uid': f'u{i % 5}', 'order_id': f'o{i}', 'amt': 10 + i,
                 'event_time': base + i * 10})

for batch in range(3):
    random.shuffle(rows)
    path = f'data/in/part-{int(time.time())}-{batch}.json'
    with open(path, 'w', encoding='utf-8') as f:
        for r in rows:
            f.write(json.dumps(r) + '\n')
    print('写入', path, flush=True)
    time.sleep(2)
PY
python3 gen_late.py > gen.log 2>&1 &
sleep 3
head -2 data/in/part-*.json | head -4
# 预期：能看到 event_time 不连续（乱序）
```

### 第 2 步：按事件时间开窗 + watermark

```bash
cat > window_job.py <<'PY'
from pyspark.sql import SparkSession, functions as F

spark = (SparkSession.builder.appName('wm').master('local[2]')
         .config('spark.sql.shuffle.partitions', '2').getOrCreate())
spark.sparkContext.setLogLevel('ERROR')

schema = 'uid STRING, order_id STRING, amt INT, event_time LONG'
df = (spark.readStream.schema(schema).json('data/in')
      .withColumn('ts', F.to_timestamp(F.from_unixtime('event_time'))))

# 允许迟到 20 秒；10 秒一个窗口
agg = (df.withWatermark('ts', '20 seconds')
        .groupBy(F.window('ts', '10 seconds'), 'uid')
        .agg(F.count('*').alias('orders'), F.sum('amt').alias('amt')))

q = (agg.writeStream.outputMode('update')
        .format('console').option('truncate', 'false')
        .option('checkpointLocation', 'data/ckpt/wm')
        .trigger(processingTime='2 seconds').start())
q.awaitTermination(18); q.stop(); spark.stop()
PY
rm -rf data/ckpt/wm
python3 window_job.py 2>&1 | grep -E 'Batch|window|uid' | head -12
# 预期：出现若干窗口行，window 字段是 [开始, 结束)
```

### 第 3 步：去重（同一个 order_id 只算一次）

```bash
cat > dedup.py <<'PY'
from pyspark.sql import SparkSession, functions as F

spark = (SparkSession.builder.appName('dedup').master('local[2]')
         .config('spark.sql.shuffle.partitions', '2').getOrCreate())
spark.sparkContext.setLogLevel('ERROR')

schema = 'uid STRING, order_id STRING, amt INT, event_time LONG'
df = (spark.readStream.schema(schema).json('data/in')
      .withColumn('ts', F.to_timestamp(F.from_unixtime('event_time'))))

deduped = df.withWatermark('ts', '20 seconds').dropDuplicates(['order_id'])

q = (deduped.groupBy('uid').agg(F.count('*').alias('n'))
     .writeStream.outputMode('complete').format('console')
     .option('checkpointLocation', 'data/ckpt/dedup')
     .trigger(processingTime='2 seconds').start())
q.awaitTermination(15); q.stop()

total = 0
import os
for name in os.listdir('data/in'):
    total += sum(1 for _ in open('data/in/' + name, encoding='utf-8'))
print('输入文件总行数：', total)
spark.stop()
PY
rm -rf data/ckpt/dedup
python3 dedup.py 2>&1 | grep -E 'uid|Batch|总行数' | tail -10
# 预期：各 uid 的 n 之和 = 30（输入 90 行，order_id 只有 30 个，去重后 30）
```

| 手段 | 语义 | 边界 |
| --- | --- | --- |
| `dropDuplicates` + watermark | 窗口内去重 | 超出 watermark 的重复无法识别 |
| 幂等写（主键覆盖） | 端到端去重 | 需要目标端支持 upsert |
| 布隆/Redis 标记 | 跨窗口去重 | 需外部存储，注意过期 |

## 三、动手 B：状态与 checkpoint 的实证

### 第 1 步：看 checkpoint 目录里到底存了什么

```bash
ls -R data/ckpt/dedup | head -20
cat data/ckpt/dedup/commits/* 2>/dev/null | head -3
# 预期：offsets/、commits/、metadata、state/ 等目录；commits 里是批次号
```

| 目录 | 作用 |
| --- | --- |
| `offsets/` | 每批消费到哪（源端进度） |
| `commits/` | 哪些批已完成（幂等提交） |
| `state/` | 算子状态快照 |
| `metadata` | 版本与作业 id |

### 第 2 步：重启不重复（强杀再起）

```bash
rm -rf data/ckpt/dedup
python3 dedup.py > d1.log 2>&1 &
DPID=$!
sleep 8
kill -9 $DPID 2>/dev/null; echo "已强杀"
sleep 1
python3 dedup.py > d2.log 2>&1
grep -c 'Batch' d2.log
# 预期：重启后继续跑（不报错、不从头重复消费），Batch 从上次之后继续
```

**对比实验**：删掉 `data/ckpt/dedup` 再跑一次，观察"从头消费"的差异：

```bash
rm -rf data/ckpt/dedup
python3 dedup.py 2>&1 | grep -E 'uid|Batch' | head -4
# 预期：重新从最早数据开始（说明 checkpoint 是进度的唯一凭据）
```

### 第 3 步：状态大小与 TTL

| 配置 | 作用 | 建议 |
| --- | --- | --- |
| watermark | 决定窗口状态何时清理 | 按业务允许迟到设 |
| `dropDuplicates` 的 watermark | 去重状态保留多久 | 别设太大 |
| Flink `state.ttl` | 键控状态过期 | 必须设，否则无限增长 |
| RocksDB 状态后端 | 大状态落盘 | 状态 > 内存时用 |

```bash
echo "铁律：任何带状态的操作都必须有清理机制，否则跑一周就 OOM。"
# 预期：打印铁律
```

## 四、动手 C：真 Flink 跑一个带 checkpoint 的作业（选做）

### 第 1 步：起 Flink

```bash
docker run -d --name flink-jm -p 8081:8081 flink:1.19-scala_2.12 jobmanager
docker run -d --name flink-tm --link flink-jm:jobmanager flink:1.19-scala_2.12 taskmanager
sleep 8
curl -s http://127.0.0.1:8081/overview | head -c 300; echo
# 预期：返回 JSON，含 taskmanagers=1、slots-total 等
```

### 第 2 步：提交一个自带 checkpoint 的示例作业

```bash
docker exec -it flink-jm bash -lc '
  cd /opt/flink
  ./bin/flink run -d \
    -c org.apache.flink.streaming.examples.socket.SocketWindowWordCount \
    examples/streaming/SocketWindowWordCount.jar --port 9999
  sleep 3
  ./bin/flink list
'
# 预期：Running Jobs 里出现 SocketWindowWordCount
```

```bash
docker exec -it flink-jm bash -lc '
  ./bin/flink savepoint $(./bin/flink list | grep -oE "[0-9a-f]{32}") /tmp/sp
' 2>/dev/null || echo "job id 提取失败时，手动复制 flink list 里的 id"
# 预期：触发 savepoint 成功（这就是"状态快照"）
```

### 第 3 步：Flink 与 Spark 流的分工

| 维度 | Flink | Spark Structured Streaming |
| --- | --- | --- |
| 延迟 | 毫秒–秒 | 秒级（微批） |
| 状态 | 一等公民（TTL、RocksDB） | 支持但较弱 |
| 事件时间 | 原生 | 支持 |
| 生态 | 流为主 | 批流统一、SQL/ML 强 |
| 学习成本 | 高 | 中 |
| 选型建议 | 低延迟、复杂状态 | 已有 Spark 栈、准实时 |

```bash
echo "选型口诀：延迟到秒就够 → Spark；要毫秒或复杂状态机 → Flink。"
# 预期：打印口诀
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 窗口结果一直不出 | watermark 未推进 | 输入事件时间是否停滞 |
| 迟到数据丢失 | 超出允许迟到 | 加大 watermark 或侧输出 |
| 重启后重复 | 无 checkpoint/幂等 | `checkpointLocation` |
| 状态越来越大 | 没设 TTL/水位 | 状态后端指标 |
| Flink 作业重启丢状态 | 没配 checkpoint 目录 | `state.checkpoints.dir` |
| 数字比实际少 | 窗口未关 + 只看了 update | 等 watermark 推进后再看 |

## 六、五个坑

1. **用处理时间当事件时间**
   现象：补数据/重放时结果全变。
   怎么避免：用数据里的 `ts`。

2. **watermark 设成 0**
   现象：乱序数据全丢。
   怎么避免：按真实迟到分布设（P99 迟到时长）。

3. **不设状态 TTL**
   现象：跑几天状态爆内存。
   怎么避免：所有 keyed state 设过期。

4. **把 checkpoint 放本地临时盘**
   现象：容器重建后进度全丢。
   怎么避免：放对象存储/HDFS。

5. **以为 exactly-once 只靠框架**
   现象：源可回放但目标重复写。
   怎么避免：目标端幂等或事务。

## 七、本章要点与练习

**要点**

- 乱序是常态，必须按事件时间 + watermark 处理；
- watermark 是"我愿意等多久"的承诺，超时数据默认丢弃；
- 状态必须有清理机制（watermark / TTL）；
- 端到端恰好一次 = 可回放源 + checkpoint + 幂等写；
- Flink 强在低延迟与复杂状态，Spark 强在批流统一。

**练习**

1. 把 watermark 从 20 秒改成 5 秒，观察窗口结果差异。
2. 把 `gen_late.py` 的乱序幅度加大（跨 3 个窗口），记录丢了多少条。
3. 删掉 checkpoint 连跑两次 `dedup.py`，比较两次输出。
4. 在 Flink 里触发 savepoint 后重启作业，确认状态恢复。
5. 用一句话说明：为什么"处理时间窗口"在补数据场景下不可靠。
