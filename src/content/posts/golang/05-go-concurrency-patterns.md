---
title: Go 指标暴露：expvar 与 prometheus/client_golang 怎么接
description: expvar 适用场景、Prometheus 注册表与三类指标选择、promhttp 挂载，以及标签基数和端口隔离。
date: 2023-07-05
tags: [Go, 监控, 指标, Prometheus]
---

### 起因：接口变慢了，却分不清是请求变多还是单请求变慢

一次例行排查，用户反馈页面加载变慢。看板上只有一条模糊的「接口状态」灯，没有 QPS、没有延迟分布、没有错误率。只能在日志里翻时间戳手工数请求量，判断到底是流量涨了还是下游拖慢了，一个问题查了大半天。监控那几篇讲的是告警怎么定阈值，这一篇只解决更靠前的一步：Go 服务自己要把什么指标暴露出来，标准库的 `expvar` 和 `prometheus/client_golang` 各自在什么场景下用。

### expvar：够用就别引第三方依赖

`expvar` 是标准库自带的指标包，类型简单：`expvar.NewInt` 计数、`expvar.NewFloat` 浮点、`expvar.NewMap` 键值分组。它通过 `http.DefaultServeMux` 挂在 `/debug/vars` 上，返回 JSON。适合内部工具、CLI 后端、规模不大的服务：不需要推送模型，不依赖采集端约定，自己 `curl` 一下就能看当前值。

```go
var (
    requestCount = expvar.NewInt("http_requests_total")
    activeUsers  = expvar.NewMap("active_users")
)

func handler(w http.ResponseWriter, r *http.Request) {
    requestCount.Add(1)
    activeUsers.Add(r.URL.Path, 1)
    w.WriteHeader(http.StatusOK)
}

// 标准库自动注册 /debug/vars
```

expvar 的短板是没有指标类型语义：它不知道一个数是只增的计数器还是会回落的仪表，也没有延迟分布的分桶能力；拿它做长期趋势和告警曲线，采集端还得自己攒。判断是否够用：只需要看清当前量级和粗略计数、服务不纳入集中监控体系，expvar 就够；要画延迟直方图、按标签分组聚合、接 Prometheus 拉取，就上 client_golang。

### 注册表与指标类型：Counter、Gauge、Histogram 各管什么

引入 `github.com/prometheus/client_golang/prometheus` 后，先建一个独立注册表，避免把默认全局注册表里的运行时指标和业务指标混在一起。指标类型按数据形态选：

- `Counter`：只增不回落的累计量，请求总数、错误总数；重启后归零是正常的，采集端做差分。
- `Gauge`：可上可下的瞬时值，当前在跑的 goroutine 数、队列长度、内存使用。
- `Histogram`：按桶记录延迟分布，能算分位数；请求耗时、响应大小用它，不要把平均耗时当成唯一指标。

```go
reg := prometheus.NewRegistry()

reqTotal := prometheus.NewCounterVec(
    prometheus.CounterOpts{Name: "http_requests_total", Help: "total HTTP requests"},
    []string{"method", "path"},
)
reqLatency := prometheus.NewHistogramVec(
    prometheus.HistogramOpts{
        Name:    "http_request_duration_seconds",
        Help:    "request latency distribution",
        Buckets: prometheus.DefBuckets,
    },
    []string{"method", "path"},
)
reg.MustRegister(reqTotal, reqLatency)
```

延迟一定要用 Histogram 记录分布，单独上报平均值会掩盖长尾：一半请求很快、极少数拖到几秒，平均值看着体面，用户感知却很差。怎么验证生效：拉一次 `/metrics`，确认对应指标名、标签和桶都在，数值随请求递增。

### promhttp 挂载与标签基数：把最容易拖垮采集端的坑讲清楚

注册好之后，用 `promhttp.HandlerFor(reg, promhttp.HandlerOpts{})` 挂路由。指标采集是定时拉取，挂载位置和主服务端口要分开考虑。

```go
mux := http.NewServeMux()
mux.Handle("/metrics", promhttp.HandlerFor(reg, promhttp.HandlerOpts{}))
go func() { _ = http.ListenAndServe(":9091", mux) }()
```

标签基数是最容易被忽略的风险点：标签组合数乘上采集周期，决定了时序库的存储压力。`user_id`、`request_id`、订单号这类高基数字段绝不能进标签，否则每次请求都生成一条新序列，Prometheus 内存和查询开销会被迅速压垮。标签维度只留低基数的类别：方法、路由路径、状态码、错误类型。路径参数要先归一化成模板（`/users/123` 归一成 `/users/:id`），不能把具体 ID 打进去。

### 指标与主端口的隔离原则

业务端口对外提供接口，指标端口对内开放，两者分开有两个理由：其一，`/metrics` 暴露的是内部运行信息，不该被外部访问到；其二，采集拉取本身会占用连接和 CPU，和业务流量混在同一个 mux 里，高并发时互相影响。指标端口只监听内网地址或本机，不挂到公网入口。如果部署环境只允许一个端口，就在主 mux 里单独给 `/metrics` 加访问控制，而不是直接裸奔。

### 判断表：这个数该用哪种指标类型

| 要观测的量 | 指标类型 | 不该选的方式 |
| --- | --- | --- |
| 请求总数、错误总数，只增 | Counter | 用 Gauge 记录累计量，回落时解释不清 |
| 队列长度、在线连接数、当前 goroutine 数 | Gauge | 用 Counter，数值下降会被当成异常 |
| 请求耗时、响应大小的分布与分位 | Histogram | 只上报平均值，长尾被平均掉 |
| 内部小工具、只看当前计数 | expvar | 为少量计数引入整套 Prom 依赖 |
| 标签维度：方法、路径模板、状态码 | 低基数标签 | 把用户 ID、请求 ID 打进标签 |
| 高并发服务的运行信息暴露 | 独立指标端口 + 内网监听 | 业务端口与 `/metrics` 混开且无访问控制 |

### 本章要点

- expvar 适合只需当前计数的内部场景；要趋势、分布和集中采集就用 client_golang，先建独立注册表
- Counter 记只增量，Gauge 记上下波动值，Histogram 记延迟分布；延迟必须看分位，平均值掩盖长尾
- 标签只留低基数字段，路径参数先归一化，高基数 ID 进标签会撑爆时序库
- `/metrics` 与业务端口隔离监听，指标信息不对外暴露，采集流量不挤占业务连接
- 挂完先拉一次端点核对指标名、标签和桶，数值随请求变化才算接成功
