---
title: 第 2 章 · 指标采集：Prometheus 的四个基本概念
module: 入门篇
summary: 用指标名、标签、样本、抓取目标四个概念看懂一条指标，理解拉取模型怎么把数据收进来。
minutes: 20
---

## 一、先弄懂它是什么

把 Prometheus 想成上门抄水表的物业：住户不用报数，物业隔段记读数，抄表就是指标采集。

**指标就是对系统状态的数字测量，按固定间隔记成随时间变化的数值。** 先认四个概念：

```
指标名（metric）：这是什么测量，如 http_requests_total
标签（label）：哪个维度，如方法、状态码、处理函数
样本（sample）：某一时刻一条数值，指标名加标签加读数
抓取目标（target）：被 Prometheus 定期访问的地址
```

### 拉取模型

```
Prometheus  ──GET /metrics──▶  目标（node_exporter 或应用）
            ◀── 文本格式指标 ──
```

Prometheus 主动拉：它知道谁该在线，目标不响应本身就是异常；目标必须能被它访问。

### 一条指标长什么样

```
http_requests_total{method="GET", status="200", handler="/api/order"} 1024
└─ 指标名 ─────────┘└─ 标签，描述维度 ──────────────────────────────┘└ 读数 ┘
```

同一指标名下标签组合不同就是不同时间序列。标签只放取值有限的维度，用户编号、请求编号不能放。

### 四种指标类型

```
Counter   只增不减的累计计数，如请求总数；查询前先套 rate()
Gauge     可上可下的瞬时值，如内存、连接数、队列长度
Histogram 分桶统计分布，如请求延迟，可算分位数
Summary   客户端算好分位数，跨实例聚合易失真，少用
```

Counter 是累计值不能直接当速率，`rate()` 区间至少两个采样点，常用 `[5m]`。

## 二、动手：在 Prometheus 里抓一条指标

1. **查看抓取目标**：列出 target 与健康状态。

```bash
curl -s localhost:9090/api/v1/targets \
  | jq '.data.activeTargets[] | {health: .health, url: .scrapeUrl, labels: .labels}'
```

   预期：target 状态为 `up`；异常条目给出上次失败原因。

2. **找出真实指标名**：按指标名分组统计序列数，避免凭记忆拼写。

```bash
curl -sG localhost:9090/api/v1/query --data-urlencode \
  'query=count by (__name__)({__name__=~".+"})' \
  | jq -r '.data.result[] | "\(.value[1])\t\(.metric.__name__)"' | sort -rn | head -15
```

   预期：返回指标名与序列数对照，排前面的序列最多。

3. **算速率与分位**：Counter 套 `rate()`，Histogram 用 `histogram_quantile()`。

```bash
curl -sG localhost:9090/api/v1/query --data-urlencode \
  'query=sum(rate(http_requests_total[5m]))' | jq '.data.result'

curl -sG localhost:9090/api/v1/query --data-urlencode \
  'query=histogram_quantile(0.99, sum by (le) (rate(http_request_duration_seconds_bucket[5m])))' \
  | jq '.data.result[0].value[1]'
```

   预期：速率返回每秒增量，分位返回延迟数值；result 为空就核对指标名。

4. **访问目标 `/metrics` 路径**：看暴露的指标文本。
   预期：一行行指标名加标签再加读数，能和库里对上。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| target 状态为 DOWN | 目标没起、端口不通或路径不对 | targets 页面地址与失败原因 |
| 查询返回空结果 | 指标名拼错或标签值不匹配 | 分组统计找真实指标名 |
| 计数器曲线一直上涨 | 直接看累计值，没换算速率 | 套 `rate()` 取区间增量 |
| 分位数失真落在最后桶 | 桶边界覆盖不了真实延迟 | 各延迟桶计数分布 |
| 序列数随用户量暴涨 | 标签放进高基数取值 | 按标签组合统计序列数 |

## 四、五个坑

1. **拿累计值当速率**
   - 现象：曲线单调上涨，看不出每秒处理多少。
   - 原因：Counter 记的是启动至今总数。
   - 怎么躲：计数指标查询先套 `rate()`。

2. **标签塞高基数取值**
   - 现象：序列数随用户量暴涨，内存吃紧。
   - 原因：用户编号、请求编号进了标签。
   - 怎么躲：标签只留有限枚举，高基数放日志链路。

3. **只看集群平均值**
   - 现象：整体正常，个别实例已出错。
   - 原因：聚合把单实例问题平均掉。
   - 怎么躲：关键指标按实例、任务分组。

4. **间隔与超时失衡**
   - 现象：频繁抓取超时，指标出空洞。
   - 原因：超时过长或间隔太短。
   - 怎么躲：超时不超过间隔一半。

5. **指标埋得过碎**
   - 现象：指标上百条，查询看板变慢。
   - 原因：没区分核心测量项。
   - 怎么躲：自定义只留计数、延迟分布、在处理数。

## 五、检查清单

```text
[ ] 能分清指标名、标签、样本、抓取目标
[ ] 知道 Prometheus 主动拉取并能指出地址
[ ] Counter 查询前都套 rate()
[ ] 标签只含有限枚举维度
[ ] 关键指标保留实例与任务维度
[ ] 能用 HTTP API 查目标状态与指标名
[ ] 延迟用 Histogram 并能算分位数
[ ] 自定义指标少而准
```
