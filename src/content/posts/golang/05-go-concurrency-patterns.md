---
title: Go 指标暴露：expvar 与 prometheus/client_golang 怎么接
description: expvar 导出基础计数与映射，Prometheus 三类指标注册后挂端点，讲标签基数控制与自定义采集器。
date: 2023-07-05
tags: [Go,监控,Prometheus]
---

### 起因：服务上线了，却拿不到可信的运行数据

服务上线后最先缺的是可信运行数据：请求数、延迟、在线连接、队列积压。Go 标准库 expvar 能快速导出整数和映射，生产则通常用 Prometheus 采集，需要 client_golang 的计数器、仪表、直方图并通过 promhttp 挂到 `/metrics`。本篇讲 expvar 用法、Prometheus 三类指标注册挂载、标签基数控制，以及自定义 collector 的 Describe 与 Collect。

### expvar：标准库的计数器与映射

expvar 是 `expvar` 包提供的进程内变量注册表，导出的变量默认挂在 `/debug/vars` 这个 HTTP 路径下。`expvar.NewInt` 创建一个带名字的整数变量，用 `Add`、`Set` 维护值；`expvar.NewMap` 创建键值映射，适合按类别分组的计数，比如按接口名统计调用次数。expvar 的输出是 JSON，直接用浏览器或 `curl` 就能看到当前值，不需要额外依赖。

```go
import "expvar"

var (
    reqCount = expvar.NewInt("requests_total")
    routes   = expvar.NewMap("route_stats")
)

func handle(w http.ResponseWriter, r *http.Request) {
    reqCount.Add(1)
    routes.Add(r.URL.Path, 1)
    // 业务处理
}
```

expvar 维护的是当前快照值，不做时序采集，也不区分指标类型。它适合在开发和排障时快速暴露进程内部状态，例如缓存条目数、协程数、队列长度。由于挂在 `/debug/vars`，生产上要注意该路径的访问控制：不要把调试端点直接暴露到公网，必要时通过内网代理或鉴权保护。expvar 的变量在进程内全局唯一，重名注册会 panic，初始化时要统一管理命名，避免多个包各自注册同名变量互相覆盖。map 的键如果来自请求路径或用户标识，同样要控制基数，不能把高基数键塞进去造成内存膨胀。

### Prometheus 三类指标与注册

client_golang 提供 Counter、Gauge、Histogram 三种核心指标（Summary 较少用）。Counter 只增不减，用于累计请求数、错误数这类单调递增量；Gauge 可增可减，用于当前并发连接数、队列长度、内存占用这类可上下波动的瞬时值；Histogram 把观测值分到桶里，用于统计延迟分布和分位数。指标通过 `prometheus.NewCounterVec` 等构造器定义，带标签的用 `Vec` 版本，再 `MustRegister` 注册到默认注册表。

```go
var (
    httpReqs = prometheus.NewCounterVec(
        prometheus.CounterOpts{Name: "http_requests_total", Help: "total http requests"},
        []string{"path", "status"},
    )
    inFlight = prometheus.NewGaugeVec(
        prometheus.GaugeOpts{Name: "http_in_flight", Help: "in-flight requests"},
        []string{"path"},
    )
    reqLatency = prometheus.NewHistogramVec(
        prometheus.HistogramOpts{Name: "http_latency_seconds", Buckets: prometheus.DefBuckets},
        []string{"path"},
    )
)

func init() {
    prometheus.MustRegister(httpReqs, inFlight, reqLatency)
}
```

注册后的指标在业务代码里用 `WithLabelValues` 取到具体序列，再 `Inc()`、`Set()` 或 `Observe()`。指标命名遵循 Prometheus 约定：计数器以 `_total` 结尾，时间单位用秒、字节等标准基本单位，帮助文案写清楚指标含义。Help 字段不是装饰，它会出现在抓取文本里，是后续排查和他人理解指标的依据。同一个进程内重复注册同名指标会返回错误，`MustRegister` 在初始化阶段就会触发 panic，让问题在启动时暴露而不是运行期才发现。

### promhttp 挂载与端口隔离

指标采集靠 Prometheus 周期性抓取暴露出来的文本端点。client_golang 用 `promhttp.Handler()` 返回一个 HTTP handler，注册到 `/metrics` 路径即可被抓取。调试用的 expvar 端点和正式指标端点最好分开：业务端口承载接口流量，指标端点可以挂在独立端口或内网路径上，避免外部直接访问。

```go
func main() {
    // 业务服务在主端口
    go func() {
        _ = http.ListenAndServe(":8080", nil)
    }()

    // 指标端点独立端口，只对内网采集器开放
    mux := http.NewServeMux()
    mux.Handle("/metrics", promhttp.Handler())
    _ = http.ListenAndServe(":9090", mux)
}
```

独立端口便于网络策略上把 9090 限定给采集服务器访问，业务端口面向客户端。`promhttp.Handler()` 默认从默认注册表读取，自定义注册表时把注册表传入 `promhttp.HandlerFor`。抓取端点本身要被纳入监控：如果 `/metrics` 不可达，采集器会报抓取失败，这往往是服务进程卡住或端口策略变更的第一信号。端点响应要轻量，不要在 handler 里做重计算，复杂指标放到 collector 里按采集节奏更新。生产上不要在指标端口开放调试栈和 expvar 细节，遵循最小暴露原则。

### 标签设计与基数控制

标签是 Prometheus 多维查询的核心，也是最容易出事的地方。每个标签组合都是一条独立时序，标签基数就是组合数。把用户 ID、订单号、完整路径查询串这类高基数值放进标签，时序数量会随业务规模爆炸，既占内存又拖慢查询。标签应保留稳定、可枚举的维度，比如接口名、状态码、地区、版本号；高基数的具体标识放到日志里，而不是指标标签。

| 标签选择 | 基数特征 | 处理方式 |
| --- | --- | --- |
| 接口名 / 方法 | 数量有限、稳定 | 适合做标签 |
| 状态码 / 结果类别 | 可枚举、少量取值 | 适合做标签 |
| 用户 ID / 订单号 | 随业务无限增长 | 只进日志，不打标签 |
| 完整 URL 带查询串 | 组合数不可控 | 收敛为模板路径 |
| 实例 / 版本号 | 部署维度、有限 | 适合做标签 |

路径标签要先收敛成模板，例如 `/user/123` 归一到 `/user/:id`，否则每个用户 ID 都会形成一条时序。标签集合在指标定义时就要定下来，不要在运行期动态新增标签维度，也不要把错误信息原文塞进标签。基数问题通常在上线一段时间后才暴露：实例数和流量上涨后，时序总量线性放大，注册表内存和抓取时间随之上升。定期看当前各指标的时序数量，对明显偏高的指标回头审视标签设计。

### 自定义 collector：Describe 与 Collect

当指标来自外部系统、需要按批次计算，或者现有三类指标表达不了时，可以实现自定义 collector。collector 是一个实现 `Describe` 和 `Collect` 两个方法的类型：`Describe` 向注册表上报指标的描述信息，让注册阶段就能校验命名和类型；`Collect` 在每次抓取时被调用，把采集到的度量通过 channel 发回。

```go
type queueCollector struct {
    depth *prometheus.Desc
}

func (c *queueCollector) Describe(ch chan<- *prometheus.Desc) {
    ch <- c.depth
}

func (c *queueCollector) Collect(ch chan<- prometheus.Metric) {
    depth := readQueueDepth() // 每次抓取时读取
    ch <- prometheus.MustNewConstMetric(c.depth, prometheus.GaugeValue, float64(depth))
}
```

`Collect` 里不要做长时间阻塞或重查询，否则抓取超时会影响采集。读不到数据时宁可发一个合理的常数度量或跳过，也不要让 channel 永久阻塞。自定义 collector 注册方式与普通指标一致，`prometheus.MustRegister` 传入 collector 实例。描述对象用 `prometheus.NewDesc` 创建，带指标名、帮助文案和标签列表。需要注意 collector 上报的每个度量都要对应已 Describe 的描述，否则注册校验会提示不一致。把外部依赖的读数包进 collector，也便于集中处理超时和降级，不让采集失败拖垮指标端点。

### 本章要点

- expvar 用 `NewInt`/`NewMap` 暴露进程内快照，挂 `/debug/vars`，适合排障，生产需做访问控制
- Counter 累计单调量、Gauge 记瞬时值、Histogram 分桶统计延迟，按观测语义选类型
- 指标 `MustRegister` 进注册表，业务侧用 `WithLabelValues` 更新，命名和 Help 要规范
- `promhttp.Handler()` 挂 `/metrics`，指标端点独立端口并限定给内网采集器
- 标签只放可枚举的稳定维度，用户 ID、订单号、完整查询串等高基数值进日志
- 自定义 collector 实现 `Describe` 上报描述、`Collect` 抓取时发度量，避免阻塞和重计算
