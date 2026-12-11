---
title: 第 2 章 · 指标采集：Prometheus 的四个基本概念
module: 入门篇
summary: 用指标名、标签、样本、抓取目标四个概念看懂一条指标，理解拉取模型怎么把数据收进来。
minutes: 20
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「observability」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

把 Prometheus 想成上门抄水表的物业：住户不用报数，物业隔段记读数，抄表就是指标采集。**指标就是对系统状态的数字测量，按固定间隔记成随时间变化的数值。** 这一章只讲指标怎么来、怎么算；日志采集、告警规则、成本基数与组合查询分别在对应章节，这里不展开。

先认四个概念：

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

Prometheus 主动拉：它知道谁该在线，目标不响应本身就是异常；目标必须能被它访问。反过来推，被动上报（push）是另一种模型，只适合短生命周期任务。

### 一条指标长什么样

```
http_requests_total{method="GET", status="200", handler="/api/order"} 1024
└─ 指标名 ─────────┘└─ 标签，描述维度 ──────────────────────────────┘└ 读数 ┘
```

同一指标名下标签组合不同就是不同时间序列。标签只放取值有限的维度，用户编号、请求编号这类高基数取值不能放——基数治理在成本那一章，这里只记住"标签别塞枚举外的值"。

### 四种指标类型各自适用

```
Counter   只增不减的累计计数，如请求总数；查询前先套 rate()
Gauge     可上可下的瞬时值，如内存、连接数、队列长度
Histogram 分桶统计分布，如请求延迟，服务端聚合后可算分位数
Summary   客户端算好分位数，跨实例聚合易失真，少用
```

判据：累计数字选 Counter，瞬时状态选 Gauge，延迟分布选 Histogram；分位数需要跨实例汇总时不用 Summary。

### up 指标与 target 健康

每个抓取目标对应一条 `up{instance=...,job=...}` 序列：能抓到记 1，抓不到记 0。`up == 0` 先看目标是否起、端口是否通、路径是否对；它本身不代表应用内部报错，只代表抓取链路通不通。

### rate() 的语义陷阱

```
Counter 是启动至今的累计值，不能直接当速率
rate(x[5m]) 算区间内每秒平均增量，区间至少要含两个采样点
Counter 重启归零后，rate 会正确识别断点，不会把归零当负增长
```

常见陷阱：对 Gauge 套 `rate()` 没有意义；区间写得比抓取间隔还短会取不到点；`increase()` 与 `rate()` 同理，都是基于 Counter 的增量换算。

一套合格的指标地基理解与一套不合格的，差别在类型选对、拉取模型清楚、速率换算有据：

- 合格：四种类型按语义选，标签只放枚举，Counter 套 rate，up 先判抓取链路。
- 不合格：累计值当速率，标签塞用户编号，Histogram 桶边界不覆盖延迟，空结果以为是指标坏了。

**底线：指标名定测量、标签定维度；Counter 先套 rate；up 只代表抓取链路；区间至少两个采样点；标签不放高基数取值。**

## 二、动手：在 Prometheus 里抓一条指标

1. 校验抓取配置，确认 `scrape_configs` 语法与目标地址：

```yaml
# prometheus.yml
scrape_configs:
  - job_name: 'order-svc'
    metrics_path: /metrics
    scrape_interval: 15s
    scrape_timeout: 10s
    static_configs:
      - targets: ['10.0.2.15:9101', '10.0.2.16:9101']
```

```
$ promtool check config prometheus.yml
Checking prometheus.yml
SUCCESS: 1 rule files found
```

预期：配置语法通过；`scrape_timeout` 不超过 `scrape_interval` 一半；目标地址与端口和实际服务一致。

2. 查看抓取目标健康状态：

```
$ curl -s localhost:9090/api/v1/targets | jq '.data.activeTargets[] | {health, scrapeUrl}'
{
  "health": "up",
  "scrapeUrl": "http://10.0.2.15:9101/metrics"
}
```

预期：目标 `health` 为 `up`；异常条目给出上次失败原因（连接拒绝、路径 404、证书错误）。

3. 用 `promtool query instant` 查 up 与速率，避免记混指标名：

```
$ promtool query instant localhost:9090 up
up{instance="10.0.2.15:9101",job="order-svc"} 1
up{instance="10.0.2.16:9101",job="order-svc"} 1

$ promtool query instant localhost:9090 'sum(rate(http_requests_total[5m]))'
{job="order-svc"} 38.72
```

预期：`up` 全为 1；速率返回每秒增量而不是累计总数；result 为空先核对指标名与标签值。

4. 算延迟分位，核对桶分布：

```
$ promtool query instant localhost:9090 \
  'histogram_quantile(0.99, sum by (le) (rate(http_request_duration_seconds_bucket[5m])))'
{le="1"} 0.184
```

预期：p99 返回延迟数值；分位长期落在最大桶上，说明桶边界覆盖不了真实延迟，需要补桶。

**演练要求**：`scrape_configs` 过 `promtool check config`；目标 up 状态核对过；Counter 查询套 rate；Histogram 能算分位；空结果先查指标名与标签；超时不超间隔一半。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| up 序列为 0 | 目标没起、端口不通或路径不对 | targets 页面地址与上次失败原因 |
| 查询返回空结果 | 指标名拼错或标签值不匹配 | 按指标名分组统计找真实名字 |
| 计数器曲线一直上涨 | 直接看累计值，没换算速率 | 是否对 Counter 套了 rate() |
| 分位数失真落在最后桶 | 桶边界覆盖不了真实延迟 | 各延迟桶计数分布 |
| 序列数随用户量暴涨 | 标签放进高基数取值 | 按标签组合统计序列数 |
| rate 结果为 NaN 或空 | 区间内采样点不足 | 抓取间隔与区间长度 |
| 延迟指标用了 Summary | 跨实例聚合分位失真 | 指标类型是否应为 Histogram |
| 抓取频繁超时出空洞 | 超时过长或间隔太短 | scrape_timeout 与 interval 配比 |

## 四、五个坑

1. **拿累计值当速率**
   现象：曲线单调上涨，看不出每秒处理多少。
   原因：Counter 记的是启动至今总数。
   怎么避免：计数指标查询先套 `rate()`，区间至少两个采样点。

2. **标签塞高基数取值**
   现象：序列数随用户量暴涨，内存吃紧。
   原因：用户编号、请求编号进了标签。
   怎么避免：标签只留有限枚举，高基数放日志与链路。

3. **对 Gauge 套 rate()**
   现象：瞬时值曲线算出来的"速率"无意义。
   原因：Gauge 可上可下，不存在累计增量语义。
   怎么避免：瞬时值直接取值或做变化幅度对比，不套 rate。

4. **只看集群平均值**
   现象：整体正常，个别实例已出错。
   原因：聚合把单实例问题平均掉。
   怎么避免：关键指标按实例、任务分组，再做聚合。

5. **超时与间隔配比失衡**
   现象：频繁抓取超时，指标出空洞。
   原因：超时过长或间隔太短，目标来不及响应。
   怎么避免：超时不超过间隔一半，间隔按指标更新频率定。

## 五、检查清单

```
[ ] 能分清指标名、标签、样本、抓取目标
[ ] 说得出 Prometheus 主动拉取模型与访问地址
[ ] scrape_configs 通过 promtool check config
[ ] Counter 查询前都套 rate()
[ ] 标签只含有限枚举维度
[ ] 关键指标保留实例与任务维度
[ ] 延迟用 Histogram 并能算分位数
[ ] up 为 0 先查抓取链路而非应用内部
[ ] 超时不超过抓取间隔一半
[ ] 自定义指标少而准，不埋碎指标
```
