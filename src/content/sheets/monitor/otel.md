---
title: OpenTelemetry 速查
summary: 采集器三段式配置与接线、处理器顺序、自身指标判读、尾部采样保留策略、pipeline 类型隔离与排障五个坑。
group: 监控与日志
order: 1
tags: [OpenTelemetry, 可观测, 采集]
---

### 基础配置结构

Collector 配置分三段：`receivers` 收数据、`processors` 处理数据、`exporters` 发数据，最后在 `service.pipelines` 里把三段按信号类型串起来。traces、metrics、logs 是三条独立 pipeline，各自引用自己的 receiver、processor、exporter，不要把不同信号类型混在一条管道里。

```yaml
receivers:    # 收：接收 SDK/探针/日志发来的数据
processors:   # 处理：限流、批量、打标签、采样、过滤
exporters:    # 发：转发到后端（Tempo/Prometheus/Loki 等）
service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [memory_limiter, batch]
      exporters: [otlphttp]
    metrics:
      receivers: [prometheus]
      processors: [batch]
      exporters: [prometheusremotewrite]
    logs:
      receivers: [filelog]
      processors: [batch]
      exporters: [loki]
```

改完配置先 `otelcol validate --config=config.yaml` 校验语法再启动；多 Collector 分层时边缘负责接收、中心负责批量转发，两层之间用 OTLP 对接。

### 常用 receiver 与 exporter

receiver 决定数据从哪进来，exporter 决定数据发到哪。下面是日常最常配的几类，endpoint 按后端实际地址填。

```yaml
receivers:
  otlp:                       # SDK 直连的标准接收口
    protocols:
      grpc: {endpoint: 0.0.0.0:4317}
      http: {endpoint: 0.0.0.0:4318}
  prometheus:                 # 拉取自身或下游指标
    config:
      scrape_configs:
        - job_name: self
          static_configs:
            - targets: [localhost:8888]
  filelog:                    # 采集本地日志文件
    include: [/var/log/*.log]
    start_at: end

exporters:
  otlphttp:
    endpoint: http://tempo:4318
  prometheusremotewrite:
    endpoint: http://prometheus:9090/api/v1/write
  loki:
    endpoint: http://loki:3100/loki/api/v1/push
  debug:
    verbosity: detailed       # 调试期把数据打到 Collector 控制台
```

`filelog` 的 `start_at: end` 只追新日志，排查存量历史日志时改成 `beginning`；鉴权凭据走 secret 或环境变量注入，不要明文写进配置。

### 处理器顺序与接线

processor 在 pipeline 里按声明顺序依次执行，顺序错了会直接出问题。防 OOM 的 `memory_limiter` 必须放最前，先把内存闸住；`batch` 聚合放在打标签之后、采样之前；采样类处理器放在靠近出口的位置，避免对已丢弃的数据再做处理。

```yaml
processors:
  memory_limiter:             # ① 最先：内存接近上限时拒绝新数据，防 OOM
    check_interval: 1s
    limit_mib: 512
  resource:                   # ② 补公共标签：服务名、环境、地域
    attributes:
      - key: service.name
        value: order-service
        action: upsert
  batch:                      # ③ 聚合成批，减少出口连接次数
    timeout: 5s
    send_batch_size: 1024
  tail_sampling:              # ④ 尾部采样（详见采样一节）
    decision_wait: 10s
  filter:                     # ⑤ 过滤无关内容，靠近出口
    traces:
      exclude:
        match_type: regexp
        attributes:
          - key: http.route
            value: /healthz
```

`attributes` 处理器用 `upsert` 补标签、`delete` 删标签；`resource` 补的是资源级属性，全局可查。pipeline 里引用 processor 时按上面的顺序列，调换顺序会改变行为：先 batch 后 resource，补的标签进不了批次内容；先采样后 filter，被采样保留的数据还要再过一遍过滤。

### 常用组合

```bash
# ① 后端查不到某服务的数据：先确认 Collector 收到了，再看出口有没有发失败
curl -s localhost:8888/metrics | grep otelcol_receiver_accepted_spans
curl -s localhost:8888/metrics | grep otelcol_exporter_send_failed_spans

# ② 接 SDK 前先本地验配置：debug exporter 打到控制台，确认内容与标签正确
otelcol --config=config-debug.yaml
# 控制台看 traces/metrics/logs 的字段，再切到真实 exporter

# ③ 排查日志被当指标丢掉：核对三条 pipeline 的 receiver 类型有没有接错
kubectl logs -n otel deploy/otel-collector | grep -iE "pipeline|dropped|error"

# ④ 内存持续上涨：确认 memory_limiter 在 pipeline 最前，再看 batch 大小与采样策略
curl -s localhost:8888/metrics | grep otelcol_process_memory_rss

# ⑤ 交接排障：导出自身指标与版本，连同配置片段一起给后端
otelcol --version
curl -s localhost:8888/metrics | grep otelcol_ > /tmp/otel-metrics.txt
```

现场先分三段看：receiver 收到没、processor 丢没丢、exporter 发出没，定位到哪一段再深入。

### 输出怎么读

Collector 自身指标暴露在 `:8888/metrics`，排障主要看入口计数、出口失败、批次大小与内存四类。

```bash
curl -s localhost:8888/metrics | grep otelcol_
```

| 指标 | 含义 | 正常与异常 |
| --- | --- | --- |
| `otelcol_receiver_accepted_spans` | 入口接收的跨度数 | 有增长说明 SDK 数据到了；恒为 0 先查网络与端口 |
| `otelcol_exporter_send_failed_spans` | 出口发送失败数 | 持续增长是后端不可达或鉴权失败，不是 Collector 本身问题 |
| `otelcol_processor_batch_batch_send_size` | 每批发送条数 | 过低说明批次没聚合起来，过高可能撞后端限制 |
| `otelcol_process_memory_rss` | 进程常驻内存 | 平稳为正常；单调上涨要查内存限制与泄漏 |
| `otelcol_receiver_refused_spans` | 入口被拒绝条数 | 增长多为 memory_limiter 触发或接收队列满 |

读指标时注意区分信号类型：spans 属于 traces，data point 属于 metrics，log record 属于 logs，指标名按对应类型核对。入口在涨、出口失败也在涨，问题在后端连通性；入口不动，问题在 SDK 到 Collector 的链路。

### 采样策略

全量采集成本高，尾部采样在数据经过处理后按结果决定保留哪些：错误、慢请求优先保留，正常快请求按概率采。下面策略先保错误与慢，剩余再按比例抽样。

```yaml
tail_sampling:
  decision_wait: 10s          # 等待窗口，窗口内聚齐整条链路再决策
  policies:
    - name: errors            # 策略一：错误状态一律保留
      type: status_code
      status_code: {status_codes: [ERROR]}
    - name: slow              # 策略二：超过阈值的慢请求保留
      type: latency
      latency: {threshold_ms: 500}
    - name: pct               # 策略三：其余按概率抽样
      type: probabilistic
      probabilistic: {sampling_percentage: 5}
```

`decision_wait` 越长，能聚齐的跨服务链路越完整，但 Collector 内存占用也越高。错误策略要排在概率策略之前，否则正常样本先被抽走，错误样本反而留不下来。采样只作用于 traces；指标与日志一般不做这种尾部采样，按后端容量决定是否保留全量。

### 判据表

| 现象 | 首查 | 结论方向 |
| --- | --- | --- |
| 后端查不到某服务数据 | receiver accepted 与 exporter failed | 入口没收到查链路，出口失败查后端 |
| 日志被当成指标丢掉 | pipeline 类型与 receiver 接线 | 三条管道信号类型不能混 |
| 无法按服务名过滤 | resource attributes 有无 service.name | 缺公共标签，聚合时对不上维度 |
| 内存持续上涨 | memory_limiter 是否在最前 | 处理器顺序或批次大小需要调整 |
| 错误样本很少 | 采样策略是否保留了 ERROR | 错误优先级排在概率抽样之前 |

### 五个坑

1. **memory_limiter 放后面**：先聚合、批量再加内存闸，数据已经把内存吃满才拦截，OOM 照样发生；它必须是 pipeline 里第一个 processor。
2. **三条 pipeline 信号混用**：把 filelog 接到 traces 管道、或把 metrics 接到 logs 管道，类型不匹配会被丢弃并报类型错误，接线前先核对 receiver 产出的信号类型。
3. **采样没保留错误**：只配概率抽样会把错误和慢请求一起采掉；务必先放状态码与延迟策略，再放概率策略。
4. **Collector 自身无监控**：只采业务可观测数据、不采自身指标，Collector 挂了或积压时无人知晓；`:8888/metrics` 要接入监控并告警。
5. **SDK 与 Collector 版本不匹配**：协议与特性随版本演进，跨大版本对接可能出现字段不认或连接失败；上线前核对双方版本与支持的 OTLP 协议，具体兼容矩阵以官方文档为准。
