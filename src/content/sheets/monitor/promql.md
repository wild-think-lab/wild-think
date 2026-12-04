---
title: PromQL 速查
summary: 指标类型与选择器、速率函数、面板表达式模板、聚合窗口函数、告警记录规则校验，附计数器重置与分位数异常五个坑。
group: 监控与日志
order: 9
tags: [Prometheus, PromQL, 监控]
---

### 基础语法

```promql
metric_name{label="value", label2=~"a|b", label3!="x"}   # 瞬时向量
metric_name{job="api"}[5m]                                # 区间向量，只能进 rate 等函数
metric_name offset 1d                                     # 昨天同一时刻
metric_name @ 1700000000                                  # 指定时间戳（实验特性）
```

正则运算符：`=~` 是全匹配，不是包含；`!~` 取反。想表达"包含"要写成 `=~".*api.*"`。标签值为空、不存在或被 relabel 删除时，序列不会出现在结果里，写规则前先确认目标标签确实存在。

| 类型 | 特征 | 用法 |
| --- | --- | --- |
| Counter | 只增不减 | `rate()` / `increase()` |
| Gauge | 可增可减 | 直接算，或 `avg_over_time()` |
| Histogram | `_bucket` 加 `le` 标签 | `histogram_quantile()` |
| Summary | 自带 quantile 标签 | 直接取分位值 |

### 常用组合

```promql
# ① QPS：按路径分组的每秒请求数
sum by (path) (rate(http_requests_total[5m]))

# ② 5xx 比例：错误请求占全部请求的比例
sum(rate(http_requests_total{status=~"5.."}[5m])) / sum(rate(http_requests_total[5m]))

# ③ P99 延迟：先按 le 聚合桶，再算分位
histogram_quantile(0.99, sum by (le) (rate(http_request_duration_seconds_bucket[5m])))

# ④ CPU 与内存使用率
100 - avg by (instance) (rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100
100 * (1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)

# ⑤ 实例存活与序列缺失
sum(up{job="api"}) / count(up{job="api"})
absent(up{job="api"})
```

```promql
# 磁盘使用率，排除 tmpfs/overlay 等虚拟文件系统
100 * (1 - node_filesystem_avail_bytes{fstype!~"tmpfs|overlay"} / node_filesystem_size_bytes{fstype!~"tmpfs|overlay"})

# Top 5 慢接口：平均延迟排序
topk(5, sum by (path) (rate(http_request_duration_seconds_sum[5m])) / sum by (path) (rate(http_request_duration_seconds_count[5m])))

# 同比：当前速率减去昨天同一时刻
sum(rate(http_requests_total[5m])) - sum(rate(http_requests_total[5m] offset 1d))
```

### 输出怎么读

速率函数里 `rate(x[5m])` 算区间内每秒平均增长速率，是面板和告警的默认选择；`irate(x[1m])` 只取最后两点算瞬时速率，适合看突刺，但短窗口更容易抖动。`increase(x[1h])` 给区间总增量，适合"这小时报了多少错"；`delta(x[1h])` 用于 Gauge 的差值。

计数器重启后会从 0 重新开始，`rate` 能正确处理这种回绕，但窗口太短或序列刚出现（不足两个样本）时结果为 0。`resets(x[1h])` 统计计数器重置次数，次数大于 0 对应进程重启；`changes(x[1h])` 统计序列值变化次数。

Histogram 分位数出现 `NaN`，常见两种原因：桶里样本不足，或表达式漏了 `sum by (le)` 把桶先聚合。`up == 0` 表示实例被抓到但不健康；`absent()` 表示序列根本不存在（抓取失败或标签没匹配上），是"服务彻底不见了"的兜底告警，比 `up==0` 更早发现。

### 聚合与窗口函数

```promql
sum(...)          # 求和
avg(...)          # 平均
max / min(...)    # 极值
count(...)        # 序列条数
stddev(...)       # 标准差
sum by (label) (...)      # 按 label 分组
sum without (instance) (...)  # 除某 label 外保留其余
```

`by` 与 `without` 不能同时用。`count()` 数的是序列条数，`count_over_time()` 数的是样本点数，两者不要混。窗口函数 `avg_over_time`、`max_over_time`、`min_over_time`、`quantile_over_time` 对区间向量取统计值，适合 Gauge 类指标做平滑。做跨实例汇总时先 `sum by` 把实例维度聚合掉，再算比例或分位，避免分母分子维度不一致导致结果错位。

### 告警与记录规则

```yaml
- alert: HighErrorRate
  expr: sum(rate(http_requests_total{status=~"5.."}[5m])) / sum(rate(http_requests_total[5m])) > 0.05
  for: 5m
  labels: { severity: page }
  annotations:
    summary: "5xx 比例 {{ $value | humanizePercentage }}"
```

告警规则必带三样：`for` 做防抖，避免一次抖动就触发；`severity` 用于分流通知；`runbook` 或处置入口告诉值班人怎么处理。记录规则把常用表达式预计算成新序列，面板查询从扫描原始样本变成读预聚合结果，查询从秒级降到毫秒级。

```yaml
- record: job:http_requests:rate5m
  expr: sum by (job) (rate(http_requests_total[5m]))
```

### 校验

```bash
promtool check rules rules/*.yml       # 校验规则语法与标签
promtool test rules test.yml           # 跑规则单测
promtool query instant http://localhost:9090 'up{job="api"}'
```

改完规则先 `check rules` 过语法，再用 `query instant` 在库里验证表达式返回是否符合预期；阈值表达式除以总量时注意分母为 0 会得到 `NaN`，必要时用 `or vector(0)` 兜底。

写面板时先确认指标名和标签：标签基数过高（如把 user_id、请求路径作为高基标签）会让序列数膨胀、查询变慢；面板变量下拉值要有限。同一指标在不同版本标签名可能不同，表达式里用 `or` 兼容新旧标签，避免升级后面板整页为空。做趋势对比时 `offset` 对齐周期，环比用昨天同一时刻，同比按周对齐星期几，避免工作日与周末直接比。

### 五个坑

1. **`rate` 窗口太短**：窗口小于抓取间隔的 4 倍，样本不足导致结果为 0 或剧烈抖动；计数器速率至少用 5m 窗口，抓取间隔大时相应拉长。
2. **分位数没按 le 聚合**：Histogram 直接 `histogram_quantile` 不先 `sum by (le)`，多实例桶混在一起得到 NaN 或错误分位；先聚合桶再算分位。
3. **把 Counter 当 Gauge 直接求差**：计数器只增，重启回绕后直接相减会出现负数；对 Counter 一律走 `rate`/`increase`，Gauge 才用 `delta`。
4. **`count` 与 `count_over_time` 混用**：前者数序列数，后者数样本数，做容量或样本统计时选错会得到差一个数量级的结果。
5. **大跨度实时查询打爆内存**：面板直接对长周期原始样本聚合，查询重、响应慢；高频大查询应落成记录规则预聚合，面板只引用结果序列。
