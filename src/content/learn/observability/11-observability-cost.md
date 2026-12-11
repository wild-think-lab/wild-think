---
title: 可观测性的成本账：基数、采样与保留
module: 进阶篇
summary: 指标基数（cardinality）是账单爆炸的头号原因，采样与保留策略决定你花多少钱换来多少可查性。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「observability」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

**可观测性的成本不是"存日志的硬盘钱"，而是"每个时间序列的索引 + 每个分片的查询开销"。**

```
成本 ≈ 活跃时间序列数 × 采样点数 × 保留时长 × 单点开销
```

这解释了一个常见现象：机器数量没变，账单涨了 3 倍 → 有人往标签（label）里塞了高基数维度（user_id、request_id、trace_id）。这一章算的是**成本账**：成本从哪来、怎么采样、保留多久；监控要解决什么问题在监控那一章，链路追踪怎么做在追踪那一章，这里不展开。

### 高基数为什么致命

```
Prometheus 的倒排索引按 label 建；每个不同 label 值 = 一条独立序列
user_id 有 100 万种值 → 一个指标变成 100 万条序列
→ 内存、磁盘、查询全崩
```

判据：Prometheus 报 `too many outstanding requests` 或查询超时，同时 `prometheus_tsdb_head_series` 持续上涨 → 先查标签基数。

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

规则：错误与慢请求**全采**，正常请求**采样**；这就是"尾部采样"（tail-based sampling）。

### 日志的成本控制

```
① 级别：生产默认 INFO，排障时临时开 DEBUG（要有自动回退）
② 结构化：JSON 字段化，别把整个对象 dump 进一行
③ 体积：请求/响应体只记长度与摘要，不记全文
④ 保留：热 7 天可查、冷 90 天归档，超期删除
```

判据：单服务日志量 > 10GB/天 → 先看是不是打了全量请求体或 debug 没关。

### SLO 只对核心链路算

```
全部接口都做 SLO = 没有 SLO
选 3~5 个核心接口（登录、下单、支付、查询列表）
每个接口 1~2 个 SLI（成功率 + 延迟）
```

一套合格的成本控制与一套不合格的，差别在基数受控、采样分层、保留分层：

- 合格：标签只放低基数枚举，错误全采正常采样，原始+降采样双层保留，SLO 只覆盖核心链路。
- 不合格：高基数标签进指标，全量记请求体，只留原始精度，所有接口都算 SLO。

**底线：先砍基数再谈扩容；错误与慢请求全采；原始精度与长周期趋势分层保留。**

## 二、动手：找出基数炸弹并核对保留策略

1. 看 TSDB 状态与各指标序列数，找异常大的：

```
$ curl -s localhost:9090/api/v1/status/tsdb | jq '.data.seriesCountByMetricName[0:5]'
[
  { "name": "http_requests_total", "count": 18420 },
  { "name": "order_events_total", "count": 15630 },
  { "name": "cache_hits_total", "count": 3120 }
]
```

预期：`seriesCountByMetricName` 排第一的指标就是账单主因；第一名若是带 user_id 的指标，删掉这个标签能立刻降一大截序列。

2. 按指标名统计序列数排序，定位异常项：

```
$ curl -s localhost:9090/api/v1/query?query='count by (__name__)({__name__=~".+"})' \
  | jq -r '.data.result[] | "\(.value[1])\t\(.metric.__name__)"' | sort -rn | head -15
18420   http_requests_total
15630   order_events_total
3120    cache_hits_total
```

预期：序列数远超同类的指标单独核查标签；再看活跃序列总数是否持续上涨。

3. 用 promtool 离线分析 TSDB 块的样本与序列分布：

```
$ promtool tsdb analyze /var/lib/prometheus/data/01HXYZ1234567890
Block Start: 2026-12-01 00:00:00
  Samples: 48,210,331  Series: 21,402  Chunks: 1,904,882
  Top 5 series by labels:
    http_requests_total{endpoint="/orders"}   6,120,331 samples
    order_events_total{type="create"}        4,820,114 samples
```

预期：分析结果指出样本量集中在哪些指标与标签；样本被少数高基数标签占满，就是优先砍的对象。

4. 核对保留与降采样配置：

```yaml
retention: 15d            # 原始精度保留
downsample:
  - resolution: 5m
    retention: 90d
  - resolution: 1h
    retention: 2y
```

观察点：原始精度短期可查，聚合精度长期留趋势；缺降采样时，长周期查询只能翻原始块，又慢又贵。

**演练要求**：标签只放低基数枚举；序列总数有监控与阈值；错误/慢请求全采、正常采样；原始+降采样双层保留；日志分级结构化；SLO 只覆盖 3~5 个核心接口。

## 三、判据表

| 成本来源 | 症状 | 先砍哪 |
| --- | --- | --- |
| 标签高基数 | 存储暴涨但机器数不变 | head_series、seriesCountByMetricName 定位指标与标签 |
| 序列过多 | 查询随机超时、跨区间变慢 | 基数收敛与查询跨度限制 |
| 告警规则冗余 | 告警风暴、规则反复计算 | 规则分组与抑制合并 |
| 日志未结构化 | 排障时日志太多看不清 | 字段化分级，去掉全量请求体 |
| 采样一刀切 | 稀有错误查不到 | 改为尾部采样，错误全采 |
| 只留原始精度 | 历史趋势断档、磁盘贵 | 增加降采样分层保留 |
| 全量记请求体 | 单服务日志量超 10GB/天 | 只记长度与摘要，关闭全量 dump |
| 所有接口都做 SLO | 指标与告警算不过来 | 收敛到 3~5 个核心接口 |

## 四、五个坑

1. **把 trace_id 当 label**
   现象：一条链路一个序列，序列数随请求量无限涨。
   原因：高基数标识进了指标标签。
   怎么避免：trace_id 只放日志与链路，指标标签用枚举维度。

2. **全量记请求体**
   现象：日志成本超过监控成本。
   原因：请求/响应体整段打进日志。
   怎么避免：只记长度与摘要，敏感内容不入库。

3. **只保留原始精度**
   现象：查询慢、磁盘贵，长趋势还看不出来。
   原因：没有降采样分层。
   怎么避免：原始短期保留，聚合精度长期留趋势。

4. **DEBUG 忘记关**
   现象：一次排障留下 10 倍日志量。
   原因：临时调高的日志级别没自动回退。
   怎么避免：DEBUG 限时开启并自动回退到 INFO。

5. **所有接口都做 SLO**
   现象：算不过来，也没人看。
   原因：核心与边缘混在一起定目标。
   怎么避免：SLO 只覆盖核心链路，边缘功能用常规告警。

## 五、检查清单

```
[ ] 标签只放低基数枚举值，无 user_id/request_id 等高基数维度
[ ] 序列总数有监控与阈值告警
[ ] 错误/慢请求全采，正常请求采样（尾部采样）
[ ] 原始精度 + 降采样双层保留
[ ] 日志分级、结构化、保留期明确
[ ] 请求/响应体只记长度与摘要
[ ] DEBUG 级别限时开启并自动回退
[ ] 定期用 promtool 分析块样本与序列分布
[ ] SLO 只覆盖 3~5 个核心接口
[ ] 成本来源可定位到具体指标、标签或日志项
```
