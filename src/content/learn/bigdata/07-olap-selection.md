---
title: OLAP 选型与调优：列存、ClickHouse 与物化视图（手把手）
module: 进阶篇
summary: 从"报表页转 40 秒，业务天天催"讲起，先讲清列存为什么比行存快、MPP 怎么并行、ClickHouse 与 Doris 各自适合谁，再动手用 DuckDB 亲测行存 vs 列存的差距、用分区与排序键把查询压到 1 秒内，并用物化视图消除重复计算。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：主路线用 **DuckDB**（列存、单文件、无服务），ClickHouse 放第 C 节用 Docker 做对照。

| 系统 | DuckDB | ClickHouse（选做） |
| --- | --- | --- |
| Rocky 9 / Alma 9 | `pip install duckdb` | Docker 或 rpm 仓库 |
| Rocky 8 / Alma 8 | `pip install duckdb` | Docker |
| CentOS 7 | `pip install duckdb` | 建议 Docker（rpm 源已难用） |
| Ubuntu / Debian | `pip install duckdb` | `apt install clickhouse-server`（官方仓库） |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| DuckDB 1.x | 本章主力 |
| 4GB 内存 / 2GB 磁盘 | 造 500 万行数据 |
| Docker（选做） | 跑真 ClickHouse |

```bash
source ~/bd-venv/bin/activate 2>/dev/null || true
python3 -c "import duckdb; print('duckdb', duckdb.__version__)"
mkdir -p ~/bd-lab/olap && cd ~/bd-lab/olap
# 预期：duckdb 1.x
```

### 装法与发行版差异（OLAP 引擎）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| DuckDB（嵌入式） | `pip install duckdb` | `pip install duckdb` | `apt install -y python3-pip` 后 `pip install duckdb` | 同 Ubuntu |
| ClickHouse | 官方源 `yum install -y clickhouse-server clickhouse-client` | `dnf install -y ...` 同上 | `apt install -y clickhouse-server clickhouse-client`（加官方源） | 同 Ubuntu |
| 轻量对照 | `sqlite3` 自带 | 同左 | `apt install -y sqlite3` | 同左 |

> **EOL 坑**：ClickHouse 官方已不支持 CentOS 7 的新版本（glibc 太老），只能装老版本或改用 Rocky 9；做本章对比实验用 DuckDB 最省事，一个 pip 包搞定。

## 一、先弄懂：为什么列存快

### 行存 vs 列存

| 维度 | 行存（MySQL） | 列存（ClickHouse/DuckDB） |
| --- | --- | --- |
| 存储 | 一行连续 | 一列连续 |
| 适合 | 点查、事务 | 扫描聚合 |
| 压缩 | 差（类型混杂） | 好（同类型连续） |
| 读取 | 读整行 | 只读用到的列 |

**一句话**：分析查询只碰几列、要扫几百万行——列存正好只读那几列。

### 为什么列存能压得狠

| 手段 | 效果 |
| --- | --- |
| 同类型连续 | 字典编码、RLE |
| 排序后局部性 | delta 编码、min-max 跳块 |
| 分区裁剪 | 直接跳过不相关文件/块 |
| 向量化执行 | 一次算 1024 行，少分支 |

### MPP 与单机的区别

| 形态 | 并行方式 | 代表 |
| --- | --- | --- |
| 单机多核 | 线程级并行 | DuckDB、ClickHouse 单节点 |
| MPP | 多节点分片 + 汇总 | Doris、StarRocks、Greenplum |
| 湖上查询 | 存算分离 | Trino、Spark SQL |

### 选型的四个问题

| 问题 | 影响选择 |
| --- | --- |
| 数据量多大？ | TB 以下单机够用 |
| 要多快？ | 亚秒级 → ClickHouse/Doris |
| 要不要更新/删除？ | 频繁更新 → Doris（Unique 模型）/PG |
| 团队会什么？ | 没人维护就别上 MPP |

## 二、动手 A：亲手测出行存与列存的差距

### 第 1 步：造 500 万行并写两种格式

```bash
cat > gen_big.py <<'PY'
import duckdb, time
con = duckdb.connect('olap.duckdb')
con.execute("DROP TABLE IF EXISTS events")
con.execute("""
CREATE TABLE events AS
SELECT
  i AS id,
  (i % 1000) AS user_id,
  ['太原','石家庄','北京','上海'][CAST(floor(random()*4) AS INT)+1] AS city,
  ['click','view','buy','refund'][CAST(floor(random()*4) AS INT)+1] AS action,
  round(random()*500, 2) AS amount,
  DATE '2026-01-01' + CAST((i % 300) AS INT) AS dt
FROM range(0, 5000000) t(i)
""")
print('行数:', con.execute("SELECT count(*) FROM events").fetchone()[0])
t = time.time()
con.execute("COPY events TO 'events.parquet' (FORMAT PARQUET)")
print('写 parquet 耗时 %.1fs' % (time.time()-t))
PY
python3 gen_big.py
ls -lh events.parquet
# 预期：5000000 行；parquet 体积通常几十 MB
```

### 第 2 步：对比"行存式读取"与"列存式读取"

```bash
cat > scan_cmp.py <<'PY'
import duckdb, time

# ① 模拟行存：把所有列都物化出来（相当于 SELECT *）
con = duckdb.connect('olap.duckdb')
t = time.time()
n = con.execute("SELECT count(*) FROM (SELECT * FROM 'events.parquet')").fetchone()[0]
print(f'读全部列: {n} 行 {time.time()-t:.2f}s')

# ② 列存优势：只读 city + amount
t = time.time()
r = con.execute("SELECT city, sum(amount) FROM 'events.parquet' GROUP BY city ORDER BY 2 DESC").fetchall()
print(f'只读两列: {time.time()-t:.2f}s ->', r)

# ③ 加过滤：分区/排序键的价值
t = time.time()
r = con.execute("SELECT count(*), sum(amount) FROM 'events.parquet' WHERE dt >= DATE '2026-10-01'").fetchall()
print(f'带日期过滤: {time.time()-t:.2f}s ->', r)
con.close()
PY
python3 scan_cmp.py
# 预期：三者耗时依次下降/接近；只读两列明显快于读全部列
```

| 观察点 | 结论 |
| --- | --- |
| 读全部列 vs 读两列 | 列裁剪真实生效 |
| 带过滤 vs 全表 | 谓词下推 + 跳块 |
| 压缩后体积 | 列存通常 3–10 倍压缩 |

### 第 3 步：看执行计划

```bash
python3 - <<'PY'
import duckdb
con = duckdb.connect('olap.duckdb')
print(con.execute("EXPLAIN SELECT city, sum(amount) FROM 'events.parquet' GROUP BY city").fetchdf().to_string(index=False)[:1200])
con.close()
PY
# 预期：计划里出现 PARQUET_SCAN（带 projection/filters）、HASH_GROUP_BY
```

## 三、动手 B：分区、排序键与物化视图

### 第 1 步：按日期分区重写（Hive 风格）

```bash
cat > partition_write.py <<'PY'
import duckdb, time
con = duckdb.connect('olap.duckdb')
t = time.time()
con.execute("""
COPY (SELECT * FROM events)
TO 'events_part' (FORMAT PARQUET, PARTITION_BY (dt), OVERWRITE_OR_IGNORE)
""")
print('分区写耗时 %.1fs' % (time.time()-t))
PY
python3 partition_write.py
find events_part -name '*.parquet' | wc -l
du -sh events_part
# 预期：约 300 个分区文件；总体积与单文件相近或更小
```

### 第 2 步：分区裁剪带来的提升

```bash
cat > partition_scan.py <<'PY'
import duckdb, time
con = duckdb.connect('olap.duckdb')

def bench(sql, label):
    t = time.time()
    r = con.execute(sql).fetchall()
    print(f'{label}: {time.time()-t:.3f}s -> {r}')

bench("SELECT count(*) FROM 'events.parquet' WHERE dt = DATE '2026-10-05'", '单文件全扫')
bench("SELECT count(*) FROM 'events_part/*/*.parquet' WHERE dt = DATE '2026-10-05'", '分区目录裁剪')
con.close()
PY
python3 partition_scan.py
# 预期：分区裁剪明显更快（只读 1 个文件而不是扫全部）
```

### 第 3 步：物化视图 / 预聚合物化表

```bash
cat > mv.py <<'PY'
import duckdb, time
con = duckdb.connect('olap.duckdb')

# 预聚合：城市 × 月
t = time.time()
con.execute("DROP TABLE IF EXISTS mv_city_month")
con.execute("""
CREATE TABLE mv_city_month AS
SELECT city, date_trunc('month', dt) AS m,
       count(*) AS cnt, sum(amount) AS amt
FROM events GROUP BY 1,2
""")
print('构建物化表 %.1fs' % (time.time()-t))

t = time.time()
r1 = con.execute("SELECT city, sum(amount) FROM events WHERE dt >= DATE '2026-09-01' GROUP BY city ORDER BY 2 DESC").fetchall()
print(f'走明细: {time.time()-t:.3f}s', r1)

t = time.time()
r2 = con.execute("SELECT city, sum(amt) FROM mv_city_month WHERE m >= DATE '2026-09-01' GROUP BY city ORDER BY 2 DESC").fetchall()
print(f'走物化: {time.time()-t:.3f}s', r2)
con.close()
PY
python3 mv.py
# 预期：两者结果一致（允许小数误差），物化表明显更快
```

| 手段 | 加速原理 | 代价 |
| --- | --- | --- |
| 分区 | 少读文件 | 小文件变多 |
| 排序键/主键 | 跳块、压缩更好 | 写入要排序 |
| 物化视图 | 直接读结果 | 需刷新、占空间 |
| 预聚合表 | 同上 | 粒度固定 |

### 第 4 步：调优顺序（不要一上来就加机器）

| 顺序 | 动作 | 典型收益 |
| --- | --- | --- |
| 1 | 只查需要的列 | 大 |
| 2 | 加时间过滤 + 分区 | 大 |
| 3 | 调排序键/主键 | 中 |
| 4 | 预聚合/物化视图 | 大（重复查询） |
| 5 | 加内存/加节点 | 最后考虑 |

## 四、动手 C：真 ClickHouse 对照（选做）

### 第 1 步：起 ClickHouse

```bash
docker run -d --name ch -p 8123:8123 -p 9000:9000 \
  -e CLICKHOUSE_PASSWORD='Lab-Pass-2026!' clickhouse/clickhouse-server:24.3
sleep 10
curl -s "http://127.0.0.1:8123/ping"
# 预期：Ok.
```

### 第 2 步：建表并导入同一份 parquet

```bash
curl -s "http://127.0.0.1:8123/?user=default&password=Lab-Pass-2026!" --data-binary "
CREATE TABLE IF NOT EXISTS events (
  id UInt64, user_id UInt32, city LowCardinality(String),
  action LowCardinality(String), amount Float64, dt Date
) ENGINE = MergeTree
PARTITION BY toYYYYMM(dt)
ORDER BY (city, dt)
"
echo "建表完成"

# 用 clickhouse-client 从 parquet 导入（容器内执行）
docker exec -i ch clickhouse-client --password 'Lab-Pass-2026!' -q \
  "INSERT INTO events SELECT * FROM file('events.parquet')" 2>/dev/null \
  || echo "容器内没有 parquet 文件时，用 clickhouse-client --query 'INSERT ... FORMAT Parquet' 从 stdin 导入"
# 预期：建表成功；导入方式二选一
```

### 第 3 步：同一查询对比

```bash
docker exec -i ch clickhouse-client --password 'Lab-Pass-2026!' -q "
SELECT city, round(sum(amount),2) AS amt, count() AS cnt
FROM events WHERE dt >= '2026-09-01'
GROUP BY city ORDER BY amt DESC FORMAT PrettyCompact
"
# 预期：与 DuckDB 结果同量级（导入成功时）
```

| 维度 | DuckDB | ClickHouse |
| --- | --- | --- |
| 部署 | 一个文件/进程内 | 服务端 |
| 并发 | 单机强，多写弱 | 高并发读强 |
| 更新删除 | 支持 | 弱（靠 MergeTree 变体） |
| 适合 | 本地分析、嵌入式 | 日志/行为分析大宽表 |
| 学习曲线 | 低 | 中 |

### 第 4 步：选型结论表

| 场景 | 首选 | 理由 |
| --- | --- | --- |
| 单机分析、数据 < 500GB | DuckDB | 零运维 |
| 行为日志、亚秒查询、高并发 | ClickHouse | 列存 + 向量化 |
| 需要频繁 upsert、join 多表 | Doris/StarRocks | Unique 模型 + MPP |
| 已有湖、要联邦查询 | Trino | 不搬数据 |
| 预算为零但要 TB 级 | ClickHouse 单机 + 分区 | 性价比 |

```bash
echo "选型铁律：先量数据量与 QPS，再谈引擎；没有压测的选型都是猜。"
# 预期：打印铁律
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 查询扫全表 | 没时间过滤/没分区 | `EXPLAIN` 的 scan 节点 |
| 分区很多但没变快 | 过滤列不是分区列 | 分区键是否匹配查询 |
| 写入越来越慢 | 小文件/分区过多 | 文件数与分区数 |
| 物化表与明细不一致 | 刷新失败或延迟 | 刷新任务日志 |
| ClickHouse 内存爆 | 大 group by / 高基数 | `max_memory_usage` |
| Join 很慢 | 右表太大 | 改预聚合或广播 |

## 六、五个坑

1. **`SELECT *` 做聚合**
   现象：读全部列，慢 10 倍。
   怎么避免：只选需要的列。

2. **按高基数列分区**
   现象：分区爆炸、小文件成灾。
   怎么避免：按日期/月分区。

3. **把 OLAP 当 OLTP 用**
   现象：频繁单行更新把引擎打崩。
   怎么避免：需要更新就用 Doris/PG。

4. **物化视图不设刷新**
   现象：报表读到隔夜数据。
   怎么避免：定时刷新 + 监控延迟。

5. **不压测就上 MPP**
   现象：三节点还不如单机。
   怎么避免：先单机压测找瓶颈。

## 七、本章要点与练习

**要点**

- 列存快在"只读需要的列 + 高压缩 + 向量化"；
- 分区与排序键是最便宜的两个加速手段；
- 物化视图/预聚合消除重复计算，但要付刷新成本；
- 调优顺序：列裁剪 → 过滤/分区 → 排序键 → 预聚合 → 加机器；
- 选型看数据量、QPS、更新需求，不看名气。

**练习**

1. 把 `gen_big.py` 的行数改到 2000 万，重跑 `scan_cmp.py` 记录耗时变化。
2. 给 `events_part` 换成分区键 `city`，观察文件数爆炸。
3. 用 `EXPLAIN ANALYZE` 找出 `partition_scan.py` 里最慢的一步。
4. 给 `mv_city_month` 写一个"每日刷新"的 SQL 并说明幂等性。
5. 用三句话说明：什么情况下 DuckDB 不够、必须上 ClickHouse。
