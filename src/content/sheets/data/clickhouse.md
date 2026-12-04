---
title: ClickHouse 速查
description: 建表、写入、查询、运维命令与常见优化的一句话版本。
summary: 引擎选择、排序键与分区、批量写入、物化视图预聚合、系统表诊断与 part 膨胀排查，一张纸覆盖日常操作。
group: 数据与存储
order: 3
tags: [ClickHouse, OLAP, 数据库]
---

### 建表与引擎

```sql
CREATE TABLE app.logs (
    ts       DateTime,
    level    LowCardinality(String),
    service  LowCardinality(String),
    trace_id String,
    msg      String,
    dur_ms   UInt32
)
ENGINE = MergeTree
PARTITION BY toYYYYMMDD(ts)
ORDER BY (service, level, ts)
TTL ts + INTERVAL 30 DAY;
```

| 引擎 | 用途 |
| --- | --- |
| `MergeTree` | 基础（有序、分区） |
| `ReplicatedMergeTree` | 带副本 |
| `ReplacingMergeTree` | 按排序键去重（保留最后一条） |
| `SummingMergeTree` | 自动合并数值列（配合物化视图） |
| `AggregatingMergeTree` | 存 `-State` 聚合中间态 |
| `Distributed` | 分布式入口表 |
| `Kafka` | 从 Kafka 消费写入 |
| `Buffer` | 内存缓冲（小批写合并） |

### 类型与写入

```sql
UInt8 / UInt32 / UInt64       -- 无符号整数（首选，省空间）
Int32                          -- 有符号
Float64 / Decimal(18,4)        -- 金额用 Decimal，不要用 Float
String                         -- 通用字符串
LowCardinality(String)          -- 低基数（< 10 万不同值）
Date / DateTime / DateTime64(3)
Array(T) / Map(String, String)
Nullable(T)                     -- 尽量避免（有额外开销）
```

```sql
INSERT INTO app.logs VALUES (...), (...);   -- 批量（一次多行）
INSERT INTO app.logs SELECT ... FROM ...;   -- 从查询写
```

写入建议：每批 ≥ 1000 行（或每 1–5 秒一批）；不要逐条 insert；可用 Buffer 表或 Kafka 表做缓冲。

### 查询常用

```sql
-- 时间过滤（必带分区条件，避免扫全表）
SELECT * FROM app.logs WHERE ts >= now() - INTERVAL 1 HOUR;

-- 聚合 Top-N
SELECT service, count() AS cnt FROM app.logs
WHERE ts >= today() - 1 GROUP BY service ORDER BY cnt DESC LIMIT 10;

-- 去重计数（近似，快）与精确去重（贵）
SELECT uniq(trace_id) FROM app.logs WHERE ts >= today() - 1;
SELECT uniqExact(trace_id) FROM app.logs;

-- 分位与每组 Top-N
SELECT quantile(0.99)(dur_ms) FROM app.logs;
SELECT service, ts, dur_ms FROM app.logs
ORDER BY dur_ms DESC LIMIT 5 BY service;

-- 采样
SELECT count() FROM app.logs SAMPLE 0.1;
```

`LIMIT n BY x` 是 ClickHouse 特有的"每组取前 n"。

### 常用组合

```sql
-- ① 表体积与 part 数量诊断：先找最大的表，再看 part 是否过多
SELECT table, formatReadableSize(sum(bytes_on_disk)) sz, sum(rows) rows
FROM system.parts WHERE active AND database='app'
GROUP BY table ORDER BY sum(bytes_on_disk) DESC;

SELECT table, count() parts FROM system.parts WHERE active GROUP BY table;

-- ② 慢查询定位：从 query_log 取耗时与内存最高的语句
SELECT query_duration_ms, memory_usage, query
FROM system.query_log
WHERE type='QueryFinish' AND query_duration_ms > 1000
ORDER BY query_duration_ms DESC LIMIT 10;

-- ③ 正在跑的查询与副本/磁盘状态
SELECT query_id, elapsed, read_rows, memory_usage, query FROM system.processes;
SELECT table, is_leader, absolute_delay FROM system.replicas;
SELECT name, formatReadableSize(free_space) free, formatReadableSize(total_space) total
FROM system.disks;

-- ④ 杀掉失控查询
KILL QUERY WHERE query_id = 'xxx';
```

### 输出怎么读

- **`system.parts.active`**：`active=1` 才是当前有效 part；被合并替换的旧 part 仍在表里但不计入查询。
- **`parts_count`**：单表 active part 建议 ≤ 300；持续上涨说明写入批次太小或合并跟不上，会拖慢查询（打开大量小文件）。
- **`query_log.memory_usage`**：单查询内存逼近 `max_memory_usage` 会被 OOM 杀掉；先看内存最高的那条，再决定加限制还是改查询。
- **`replicas.absolute_delay`**：副本相对主副本的延迟（秒），非零持续上涨说明复制链路或从副本 IO 有问题。
- **`read_rows` vs 结果行数**：扫描行数远大于输出行数，说明分区/排序键没利用上，扫了大量废数据。

### 物化视图与改表

```sql
CREATE MATERIALIZED VIEW app.mv_err_daily
ENGINE = SummingMergeTree
PARTITION BY day
ORDER BY (service, level, day)
AS SELECT toDate(ts) AS day, service, level, count() AS cnt
FROM app.logs WHERE level = 'ERROR' GROUP BY day, service, level;
```

物化视图只处理"新写入"，不回填历史；回填要 `INSERT INTO mv SELECT ...`（临时改名避免重复）。state 类聚合用 `countState/sumState` 写入、`countMerge/sumMerge` 读取。

```sql
ALTER TABLE app.logs ADD COLUMN region LowCardinality(String) DEFAULT '';  -- 加列，几乎零成本
ALTER TABLE app.logs MODIFY TTL ts + INTERVAL 90 DAY;
ALTER TABLE app.logs DROP PARTITION '20260901';
ALTER TABLE app.logs DELETE WHERE service = 'old';   -- mutation，重写 part，慎用
```

### 判据表

| 现象 | 先看什么 | 结论 |
| --- | --- | --- |
| 查询慢、文件句柄多 | `system.parts` 的 `parts_count` | 小 part 太多，批量写入或合并跟不上 |
| 查询被 OOM 杀 | `query_log.memory_usage` | 单查询内存超限，扩限制或改聚合/过滤 |
| 副本延迟 | `system.replicas.absolute_delay` | 复制链路或从副本 IO 问题，非数据丢 |
| 扫描行数巨大 | 分区条件与 ORDER BY | 没利用分区/排序键，扫了大量废数据 |
| 历史没进物化视图 | 视图只接新写入 | 需手动 `INSERT INTO mv SELECT` 回填 |

### 五个坑

1. **Mutation 重写 part**：`ALTER DELETE/UPDATE` 是后台重写整段 part，慢且占 IO；大批量删数据优先靠 TTL 或 DROP PARTITION。
2. **分区过多压垮元数据**：分区键粒度过细（如按分钟/按 trace_id）会让分区数爆炸，元数据与 merge 压力陡增；分区数控制在百到千量级。
3. **分布式表二次转发**：写 Distributed 表会先落地入口再转发到本地表，直写本地表更快；误以为分布式表是本地存储。
4. **金额用 Float 丢精度**：浮点存金额会出现尾差，必须用 `Decimal`；去重计数优先 `uniq` 近似，`uniqExact` 只在必须精确时用。
5. **ClickHouse 不支持事务**：认清 OLAP 定位，多行写入要么批量成功要么批量失败，别照搬 OLTP 的事务语义；并发更新同一行也不是它的强项。
