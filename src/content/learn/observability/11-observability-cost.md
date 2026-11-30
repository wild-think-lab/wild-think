---
title: 可观测性的成本账：基数、采样与保留
module: 进阶篇
summary: 指标基数（cardinality）是账单爆炸的头号原因，采样与保留策略决定你花多少钱换来多少可查性。
minutes: 50
---

## 一、先弄懂它是什么

**可观测性的成本不是"存日志的硬盘钱"，而是"每个时间序列的索引 + 每个分片的查询开销"。**

```
成本 ≈ 活跃时间序列数 × 采样点数 × 保留时长 × 单点开销
```

**这解释了一个常见现象**：机器数量没变，账单涨了 3 倍 → 有人往标签（label）里塞了高基数维度（user_id、request_id、trace_id）。

### 高基数为什么致命

```
Prometheus 的倒排索引按 label 建；每个不同 label 值 = 一条独立序列
user_id 有 100 万种值 → 一个指标变成 100 万条序列
→ 内存、磁盘、查询全崩
```

**判据**：Prometheus 报 `too many outstanding requests` 或查询超时，同时 `prometheus_tsdb_head_series` 持续上涨 → 先查标签基数。

```
禁止放进 label 的：user_id、order_id、session_id、request_id、URL 全路径、异常堆栈
可以放进 label 的：service、env、region、status_code、method、error_type（枚举化）
```

### 采样与聚合：两种降本手段

| 手段 | 做法 | 代价 |
| --- | --- | --- |
| 降采样（downsampling） | 原始 15s 保留 15 天，1h 聚合保留 1 年 | 细节丢失，长周期趋势保留 |
| 采样（sampling） | 只记录 10% 的请求日志/链路 | 稀有错误可能采不到，需按错误全采 |
| 聚合（aggregation） | 记录 P99/均值而非全量分布 | 无法再算其它分位数 |

**规则**：错误与慢请求**全采**，正常请求**采样**；这就是"尾部采样"（tail-based sampling）。

### 日志的成本控制

```
① 级别：生产默认 INFO，排障时临时开 DEBUG（要有自动回退）
② 结构化：JSON 字段化，别把整个对象 dump 进一行
③ 体积：请求/响应体只记长度与摘要，不记全文
④ 保留：热 7 天可查、冷 90 天归档，超期删除
```

**判据**：单服务日志量 > 10GB/天 → 先看是不是打了全量请求体或 debug 没关。

### SLO 只对核心链路算

```
全部接口都做 SLO = 没有 SLO
选 3~5 个核心接口（登录、下单、支付、查询列表）
每个接口 1~2 个 SLI（成功率 + 延迟）
```

## 二、动手：找出基数炸弹

```bash
# 1) 当前序列总数（最重要的一个数）
curl -s localhost:9090/api/v1/query?query=prometheus_tsdb_head_series | jq '.data.result[0].value[1]'

# 2) 按指标名统计序列数，找异常大的
curl -s localhost:9090/api/v1/query?query='count by (__name__)({__name__=~".+"})' \
  | jq -r '.data.result[] | "\(.value[1])\t\(.metric.__name__)"' | sort -rn | head -15

# 3) 看 TSDB 状态
curl -s localhost:9090/api/v1/status/tsdb | jq '{headStats, seriesCountByMetricName: .data.seriesCountByMetricName[0:5]}'
```

```yaml
# 保留与降采样（Thanos / VictoriaMetrics 思路）
retention: 15d            # 原始精度保留
downsample:
  - resolution: 5m
    retention: 90d
  - resolution: 1h
    retention: 2y
```

**观察点**：`seriesCountByMetricName` 里排第一的指标就是账单主因；如果第一名是带 `user_id` 的指标，删掉这个标签能立刻降 90% 序列。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 存储暴涨但机器数不变 | 标签高基数 | `head_series`、`seriesCountByMetricName` |
| 查询随机超时 | 序列过多 / 查询跨太长区间 | 基数、查询跨度 |
| 告警风暴 | 同一根因拆成多条规则 | 规则分组与抑制 |
| 排障时"日志太多看不清" | 未结构化 / 未分级 | 字段与级别 |
| 稀有错误查不到 | 采样策略一刀切 | 改为尾部采样 |
| 历史趋势断档 | 保留期太短 | 降采样配置 |

## 四、五个坑

1. **把 trace_id 当 label**：一条链路一个序列，必爆。
2. **全量记请求体**：日志成本超过监控成本。
3. **只保留原始精度**：查询慢、磁盘贵，长趋势还看不出来。
4. **DEBUG 忘记关**：一次排障留下 10 倍日志量。
5. **所有接口都做 SLO**：算不过来，也没人看。

## 五、检查清单

```
[ ] 标签只放低基数枚举值
[ ] 序列总数有监控与阈值告警
[ ] 错误/慢请求全采，正常请求采样
[ ] 原始精度 + 降采样双层保留
[ ] 日志分级、结构化、保留期明确
[ ] SLO 只覆盖 3~5 个核心接口
```
