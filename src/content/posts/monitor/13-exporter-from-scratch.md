---
title: 从零写一个 Prometheus Exporter（Go，120 行）
description: 用 Go 写可运行采集器：自定义描述与收集接口、命名与标签边界、指标端点挂载、格式自检、重复注册与部署方式。
date: 2024-08-17
tags: [Go,Prometheus,监控]
---

### 起因：先想清指标设计，再动手写采集器

写 exporter 最容易把能拿到的信息都暴露出去。动手前先判断指标有没有人看、类型对不对、标签会不会高基数；没人看的指标是负担，标签取值膨胀会让时间序列暴涨。本篇用 Go 写一个能挂到 Prometheus 的 exporter，讲 collector 的 Describe/Collect、NewDesc 与常量和变量标签、命名规范、/metrics 挂载与本地校验，以及重复注册 panic 和两种部署方式。

### collector 结构与指标定义

自定义 collector 持有业务客户端和需要导出的指标描述。客户端库提供的 `NewDesc` 构造函数生成指标描述，参数包括指标名、帮助文本、变量标签名列表和常量标签。常量标签在描述里固定不变，随所有这条指标一起导出；变量标签在每次 Collect 时按具体取值附加，取值集合必须受控，不能把请求 ID、用户 ID、完整路径这类高基 Cardinality 值放进去。

```go
type Collector struct {
    mu     sync.Mutex
    client *Client
    queueDesc *prometheus.Desc
    upDesc    *prometheus.Desc
}

func NewCollector(c *Client) *Collector {
    return &Collector{
        client: c,
        upDesc: prometheus.NewDesc(
            "myexporter_up",
            "1 if the target is reachable, 0 otherwise.",
            nil,
            prometheus.Labels{"env": "lab"}, // 常量标签
        ),
        queueDesc: prometheus.NewDesc(
            "myexporter_queue_length",
            "Pending items in the upstream queue.",
            []string{"queue"}, // 变量标签：取值只有几个队列名
            nil,
        ),
    }
}
```

| 指标类型 | 用途 | 命名与标签注意 |
| --- | --- | --- |
| counter | 只增不减的计数 | 名称以 `_total` 结尾，值只增 |
| gauge | 可增可减的瞬时值 | 如连接数、队列长度，不带 `_total` |
| histogram | 分桶统计耗时 | 名称以 `_seconds` 等单位结尾 |
| summary | 客户端分位数 | 一般优先用 histogram 在服务端算 |

命名遵循 `<exporter>_<对象>_<单位>`，单位写在名字末尾（`_seconds`、`_bytes`），不放进标签；指标名只用小写字母、数字和下划线。counter 必须带 `_total` 后缀，否则 `promtool` 会提示类型与命名不符。变量标签的取值要先枚举清楚，新增一个取值就多一条时间序列。

### Describe 与 Collect 实现

`Describe` 把 collector 持有的所有描述发给注册器，用于启动时校验指标名和标签维度是否冲突；回调 `Collect` 方法时，经通道把当前指标送出。两个方法是自定义 collector 必须实现的接口。Collect 里要加锁，因为采集可能并发；上游出错时也要发出 `up=0`，不能 panic 退出，否则 Prometheus 会认为整个 exporter 挂掉、所有指标消失。

```go
func (c *Collector) Describe(ch chan<- *prometheus.Desc) {
    ch <- c.upDesc
    ch <- c.queueDesc
}

func (c *Collector) Collect(ch chan<- prometheus.Metric) {
    c.mu.Lock()
    defer c.mu.Unlock()

    stats, err := c.client.Stats()
    if err != nil {
        ch <- prometheus.MustNewConstMetric(c.upDesc, prometheus.GaugeValue, 0)
        return
    }
    ch <- prometheus.MustNewConstMetric(c.upDesc, prometheus.GaugeValue, 1)
    ch <- prometheus.MustNewConstMetric(
        c.queueDesc, prometheus.GaugeValue, float64(stats.QueueLength), stats.Name)
}
```

`MustNewConstMetric` 用描述和当前值构造常量指标，变量标签值作为可变参数按 `NewDesc` 里声明的顺序传入。Collect 本身只应读取内存里的最新值，不要在这里跑耗时的下游查询；慢数据源放到后台定时采集，Collect 直接取结果。指标发出后不要再保留引用去改值，每次抓取都按当前状态重新构造。

### 上游超时与后台采集模式

访问上游必须带超时，否则上游卡住会拖垮 Prometheus 抓取。超时时间要小于 Prometheus 的 `scrape_timeout`（默认常见 10 秒），建议设 3 到 5 秒。慢速数据源不适合在 Collect 里同步拉取，标准做法是后台 goroutine 定时采集、把结果写进内存，Collect 只读内存值，保证抓取在毫秒级完成。

```go
func (c *Client) Stats() (*Stats, error) {
    ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
    defer cancel()
    req, _ := http.NewRequestWithContext(ctx, "GET", c.base+"/stats", nil)
    resp, err := c.http.Do(req)
    if err != nil {
        return nil, err
    }
    defer resp.Body.Close()
    var s Stats
    if err := json.NewDecoder(resp.Body).Decode(&s); err != nil {
        return nil, err
    }
    return &s, nil
}
```

```go
func (c *Collector) startBackground(ctx context.Context) {
    t := time.NewTicker(10 * time.Second)
    defer t.Stop()
    for {
        select {
        case <-ctx.Done():
            return
        case <-t.C:
            if stats, err := c.client.Stats(); err == nil {
                c.mu.Lock()
                c.cached = stats
                c.mu.Unlock()
            }
        }
    }
}
```

后台采集失败时保留上一次缓存并更新 `up=0`，不要清空指标也不要panic。采集周期按上游承受能力和指标新鲜度折中，不必和抓取周期完全一致。

### main 注册、metrics 挂载与本地校验

main 里解析监听地址和上游地址，构造客户端和 collector，用独立 `Registry` 注册，再用 `promhttp.Handler` 把 `/metrics` 挂到 HTTP 服务。独立 registry 比默认 registry 可控，不会把进程内其他默认指标混进来；`/healthz` 单独给探针用，和 `/metrics` 分开。

```go
func main() {
    addr := flag.String("listen", ":9101", "listen address")
    target := flag.String("target", "http://127.0.0.1:8080", "upstream")
    flag.Parse()

    col := NewCollector(NewClient(*target, &http.Client{Timeout: 5 * time.Second}))
    reg := prometheus.NewRegistry()
    reg.MustRegister(col)

    mux := http.NewServeMux()
    mux.Handle("/metrics", promhttp.HandlerFor(reg, promhttp.HandlerOpts{Timeout: 8 * time.Second}))
    mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok")) })
    log.Fatal(http.ListenAndServe(*addr, mux))
}
```

```bash
go build -o myexporter .
./myexporter --target http://127.0.0.1:8080
curl -s localhost:9101/metrics | grep myexporter
curl -s localhost:9101/metrics | promtool check metrics
```

期望 `/metrics` 输出带 `# HELP`、`# TYPE` 和当前值的文本，`promtool check metrics` 报告格式和命名通过。接进 Prometheus 后在 Targets 页面看是否 UP，Graph 页查 `myexporter_up`。校验不过时先看指标名是否大小写和下划线合规、counter 是否带 `_total`、标签取值是否受控。

### 重复注册 panic、部署方式与常见错误

同一个注册器里注册两个同名、同标签维度的指标会直接 panic，启动即崩；常见于 collector 被重复注册，或包级默认指标和自定义指标重名。避免方式是每个 collector 只注册一次，使用独立 registry，启动时看日志确认注册通过。部署有两种：独立进程，exporter 单独部署、被 Prometheus 抓取；sidecar，和被监控应用同机或同 Pod 伴随运行，负责把应用内部状态转成指标。

常见错误与做法：Collect 里做重下游查询会抓取超时，应改为后台定时采集、Collect 读内存；把请求路径或 ID 当标签会造成高基数，应改用受控分组名；上游出错直接 panic 会让所有指标消失，应发 `up=0` 并正常返回；同名指标重复注册会启动 panic，应单 collector 注册一次并用独立 registry；指标名带大写或连字符校验不通过，只用小写、数字和下划线。

独立进程适合采集主机或第三方系统指标，sidecar 适合拿不到内部埋点、需要代理转换的应用。两种方式都要保证 exporter 自身能被健康检查，上游不可达时仍输出 `up=0` 而不是退出进程。部署后观察抓取时长和序列数量，确认没有高基数标签拖垮存储。

### 本章要点

- 写前先定指标有没有用、类型对不对、标签基数是否受控，无意义指标不暴露
- `NewDesc` 区分常量标签与变量标签，变量标签取值枚举清楚；counter 带 `_total`，耗时用 `_seconds` 单位后缀
- `Describe` 发描述做校验，`Collect` 加锁并发安全，出错发 `up=0` 不 panic
- 上游请求超时小于 scrape_timeout，慢数据源走后台采集、Collect 只读内存
- 独立 registry 注册一次防重复注册 panic，`promhttp.Handler` 挂 `/metrics`，`promtool check metrics` 自检格式
- 部署分独立进程与 sidecar 两种，上游不可达保持输出 `up=0`，上线后盯抓取时长与序列基数
