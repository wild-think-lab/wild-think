---
title: OpenTelemetry Collector：把"三种信号"收进一条管道
description: 可观测收集器：三种信号收进一条管道，接收器处理器导出器片段与顺序，三类管道的差别及自身运行指标。
date: 2026-11-20
tags: [监控,可观测,链路追踪]
---

### 起因：trace、metrics、logs 三套各采各的，想统一收进一条管道

可观测建设初期，追踪、指标、日志由不同代理或脚本采集，上报地址、标签格式、采样策略互不一致，排查时要在三套系统间来回切换。Collector 提供统一收集管道：收进 trace、metrics、logs 三种信号，经处理器清洗、聚合、批量，再导出后端。集中后业务只对接统一端点，后端切换扩容不必改埋点。理解管道组成、处理器顺序、三种信号差别与自身指标，才能真正用起来，而不是接了组件却查不到数据。

### Collector 角色与三种信号

Collector 是独立于业务进程的中间代理，负责接收、处理、导出可观测数据。三种信号各有特点：trace（链路）记录一次请求跨服务的调用链与耗时；metrics（指标）是聚合后的数值序列，如请求量、延迟分位、资源水位；logs（日志）是带时间戳的文本或结构化记录。三类数据模型不同，管道可以共享接收与导出能力，但处理规则要按信号分别配置。Collector 解耦了埋点与后端：业务上报到 Collector，后端由 Collector 统一对接。

```yaml
# Collector 配置骨架：receivers / processors / exporters / service 管道
receivers:
  otlp:
    protocols:
      grpc: { endpoint: 0.0.0.0:4317 }
      http: { endpoint: 0.0.0.0:4318 }

processors:
  batch: {}
  memory_limiter:
    check_interval: 1s
    limit_mib: 512

exporters:
  otlp/backend:
    endpoint: backend:4317
    tls: { insecure: true }

service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [memory_limiter, batch]
      exporters: [otlp/backend]
```

部署形态分两类：Agent 跟业务同机或同 Pod 采集本地数据；Gateway 集中接收多个 Agent 上报，做加工与导出。小团队可用单机 Collector 同时承担接收与转发；规模增大后分层，Agent 就近采集，Gateway 统一聚合。

### receivers、processors、exporters 配置

三类组件职责清晰：`receivers` 定义数据从哪来，支持 OTLP、Jaeger、Prometheus、文件日志等多种来源；`processors` 在管道中加工数据，如批量打包、内存限流、筛选丢弃、属性增删、采样；`exporters` 定义数据发到哪，对接 trace 后端、指标库、日志平台或消息队列。一个管道把接收、处理、导出串起来，同一份配置里可定义多条管道分别处理不同信号。

```yaml
receivers:
  otlp:
    protocols:
      grpc: { endpoint: 0.0.0.0:4317 }

processors:
  batch:
    send_batch_size: 1024
    timeout: 5s
  memory_limiter:
    limit_mib: 512
    spike_limit_mib: 128

exporters:
  otlp/backend:
    endpoint: backend:4317
```

配置要点：接收端口与业务埋点上报地址一致；处理器按需要组合；导出地址、鉴权与 TLS 按后端要求配置。新增接收端或后端时，在对应段落添加组件并挂到管道，不必改动业务埋点。处理器命名可带后缀区分用途，管道引用时明确顺序。

### 处理器顺序：batch、memory_limiter、retry

处理器在管道中按声明顺序执行，顺序影响效果与稳定性。`memory_limiter` 放在前面，在内存接近上限时拒绝或丢弃数据，防止 Collector 被压垮；`batch` 把零散数据打包成批次发送，减少网络请求；`retry` 针对导出失败重试，配合队列缓冲避免临时故障丢数据。常见顺序是先内存限流、再批量打包，导出失败由重试与队列兜底。

```yaml
processors:
  memory_limiter:
    check_interval: 1s
    limit_mib: 512
  batch:
    send_batch_size: 1024
    timeout: 5s
  retry:
    enabled: true
    max_retries: 3
```

顺序判读：先批量再限流，可能在打包阶段就占满内存；先限流再批量，能在内存压力到来前挡住增量。重试要配合有界队列，避免无限缓冲把内存耗尽。处理器之间共享数据时注意属性名冲突与采样先后：采样通常在批量前决定保留哪些链路。调试管道时可加调试导出器打印数据内容，确认加工是否符合预期。

### trace、metrics、logs 管道差别

三种信号数据模型不同，管道规则各有侧重。trace 关注跨度完整性与采样：需要保证一条链路的相关 span 不被拆散，头部采样或尾部采样策略在处理器配置。metrics 关注聚合与量级：指标可做汇总、过滤，控制上报基数与序列数量。logs 关注结构化解析与关联：从文本日志提取字段，附加服务名、环境等属性，关联 trace 上下文 ID。虽然共用 Collector 框架，但三条管道的处理器规则分别定义。

| 信号类型 | 数据特点 | 管道处理重点 |
| --- | --- | --- |
| trace 链路 | 跨服务调用跨度、耗时 | 采样策略、链路完整性、上下文传递 |
| metrics 指标 | 聚合数值序列 | 基数控制、过滤汇总、序列量级 |
| logs 日志 | 时间戳文本或结构化记录 | 字段解析、属性附加、关联 trace ID |
| 跨信号关联 | 同一 trace ID 串联三类数据 | 日志补充 span 上下文，指标定位时段 |

管道差别还体现在后端：trace 送链路后端，metrics 送时序库，logs 送日志平台，导出器按信号分流。同一份 Collector 配置内多条管道并行，互不干扰。新增信号类型时复制对应管道，调整处理器与导出目标即可。

### Collector 自身指标与排障

Collector 不是装上就万事大吉，要监控自身运行：接收数据量、导出成功率、队列积压、内存占用、处理器丢弃条数。自身指标暴露在 Collector 的 metrics 端点，纳入常规监控。常见"接了 OTel 还是查不到"的原因：埋点上报地址或端口不对；处理器顺序导致数据被限流丢弃；导出后端不可达且重试耗尽；信号管道未把接收端挂上去；属性或采样过滤掉了目标数据。

```bash
# 查看 Collector 自身指标与健康状态
curl http://localhost:8888/metrics

# 核对管道配置与加载状态
# 查看 Collector 日志中的接收、丢弃、导出错误
```

排障顺序：先确认业务数据是否到达 Collector（接收计数），再看处理器有无丢弃，最后检查导出是否成功。配置变更后重载 Collector，核对管道状态；多组件链路中分段定位，判断问题在埋点上报、Collector 加工还是后端写入。Collector 容量按数据量级规划内存与队列，高流量场景分层部署 Gateway 缓冲与转发。

### 本章要点

- Collector 统一接收、处理、导出 trace/metrics/logs，解耦业务埋点与后端；分 Agent 就近采集与 Gateway 集中聚合两种形态
- receivers 定来源，processors 做清洗批量采样，exporters 定去向；一条管道串联三类组件，可并行定义多条信号管道
- 处理器按声明顺序执行：先 memory_limiter 防内存超限，再 batch 打包，retry 与有界队列兜底导出失败
- trace 重采样与链路完整，metrics 重基数与序列量级，logs 重解析字段与 trace 关联；后端按信号分流导出
- 监控 Collector 自身接收量、导出成功率、队列积压、内存与丢弃条数；查不到数据按上报、加工、导出分段定位
- 配置变更后重载并核对管道状态，高流量分层部署，容量与队列按数据量级规划
