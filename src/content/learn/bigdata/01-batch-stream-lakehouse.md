---
title: 大数据到底在解决什么：批、流与湖仓
module: 入门篇
summary: 为什么单机数据库撑不住、批处理和流处理各自放过什么、数据湖与数仓的边界在哪。
minutes: 45
---

## 一、先弄懂它是什么

**大数据的"大"不是指文件大，而是指"单机放不下、单机算不完、单机来不及"。**

```
数据量 > 单机磁盘     → 需要分布式存储（HDFS/对象存储）
计算 > 单机 CPU 时间  → 需要分布式计算（MapReduce/Spark/Flink）
延迟要求 < 批处理周期 → 需要流处理
```

**这三条对应三种技术方向**，选错的成本远大于调优。

### 批处理与流处理的本质区别

| 维度 | 批处理（Batch） | 流处理（Stream） |
| --- | --- | --- |
| 输入 | 有界数据集（文件/分区） | 无界数据流 |
| 延迟 | 分钟~小时 | 毫秒~秒 |
| 正确性关注 | 全量结果一致 | 事件时间与乱序 |
| 重算成本 | 可回溯重跑 | 需保存状态 + checkpoint |
| 典型引擎 | MapReduce、Spark SQL、Hive | Flink、Spark Structured Streaming |

**关键概念：事件时间 vs 处理时间**

```
事件时间：数据里自带的"事情发生时刻"
处理时间：系统收到它的时刻
两者差 = 延迟 + 乱序；迟到数据必须靠 watermark 处理，否则窗口统计永远不准
```

**判据**："大屏数字和明细对不上" → 窗口没处理乱序数据，或者重复消费。

### 数据湖 vs 数据仓库 vs 湖仓一体

```
数据仓库：结构化、schema-on-write、查询快、贵（如 Hive/ClickHouse/数仓产品）
数据湖：原始文件、schema-on-read、便宜、灵活（S3/HDFS + Parquet）
湖仓一体：湖里存原始 + 表层做表格式管理（Iceberg/Hudi/Delta）
```

**判据**："报表要 10 分钟才出" → 你可能在拿数据湖当数仓用（无索引、无统计、全表扫）。

### 分层的现实意义（ODS/DWD/DWS/ADS）

```
ODS 原始层   原样落库，不动数据
DWD 明细层   清洗、去重、统一口径
DWS 汇总层   按主题聚合（宽表）
ADS 应用层   直接给报表/接口
```

**为什么必须分层**：不分层的后果是每个报表各写一套 SQL，口径互相矛盾且无法复用。

### 一致性的三种语义

```
at-most-once   可能丢
at-least-once  可能重（绝大多数默认）
exactly-once   不丢不重（需幂等或事务支持）
```

**现实做法**：链路做到 at-least-once，下游用**幂等写入**（按主键覆盖/去重）达成业务上的 exactly-once。

## 二、动手：看清"单机 vs 分布式"的量级差

```bash
# 生成 500 万行 CSV 观察单机处理耗时（约几百 MB）
python - <<'PY'
import random, csv, time
t=time.time()
with open('big.csv','w',newline='') as f:
    w=csv.writer(f); w.writerow(['id','uid','amount','ts'])
    for i in range(5_000_000):
        w.writerow([i, random.randint(1,100000), round(random.random()*1000,2), 1700000000+i])
print('gen', round(time.time()-t,1),'s')
PY

# 单机 awk 聚合
time awk -F, 'NR>1{s[$2]+=$3} END{for(k in s) print k, s[k]}' big.csv | wc -l
```

```bash
# 同样的活儿交给 Spark（本地模式）
spark-submit --master local[4] agg.py
```

```python
# agg.py
from pyspark.sql import SparkSession, functions as F
spark = SparkSession.builder.appName('agg').getOrCreate()
df = spark.read.option('header', True).csv('big.csv', inferSchema=True)
res = df.groupBy('uid').agg(F.sum('amount').alias('total'))
res.write.mode('overwrite').parquet('out/agg')
print(res.count())
```

**观察点**：单机 awk 在数据超过内存时可跑但不快；Spark 的价值不是"单次更快"，而是**数据能超过单机内存、任务可并行、失败可重算**。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 报表口径不一致 | 未分层，各写各的 | 是否有 DWD 统一口径 |
| 大屏数字跳动/回退 | 流处理乱序或重复消费 | watermark、幂等键 |
| 查询越来越慢 | 小文件过多 / 无分区裁剪 | 分区设计、文件数 |
| 作业频繁 OOM | 数据倾斜 / 单分区过大 | Spark UI 的 shuffle 分布 |
| 延迟远超预期 | 批处理链路被当成实时用 | 架构选型 |
| 存储成本暴涨 | 原始数据无生命周期 | 保留策略、压缩格式 |

## 四、五个坑

1. **先上大数据栈再想需求**：小数据用 Postgres + 索引往往更快更省钱。
2. **不分层直接 ADS**：口径混乱的源头。
3. **流批两套代码**：结果永远对不齐，维护翻倍。
4. **忽略小文件问题**：HDFS/对象存储上百万小文件能把元数据压垮。
5. **用处理时间做窗口**：一有延迟数据就错，且无法回溯修正。

## 五、检查清单

```
[ ] 先算清数据量与延迟要求，再选批/流
[ ] 有 ODS/DWD/DWS/ADS 分层与口径文档
[ ] 事件时间 + watermark 处理乱序
[ ] 下游写入幂等，容忍重复
[ ] 分区与文件大小有规范（建议 100~500MB/文件）
[ ] 原始数据有生命周期与压缩策略
```
