---
title: 链路追踪：一次请求走了哪
module: 进阶篇
summary: Trace 与 Span 的模型、OpenTelemetry 的接入姿势、采样与成本，五个"接了链路追踪还是断"的原因。
minutes: 45
---

## 一、先弄懂它是什么

**一次请求跨了 6 个服务，日志和指标都只能说"某个服务慢了"，只有追踪能说"慢在哪一跳"。**

```
Trace（整条链路）= 一个 trace_id
  └ Span（一跳）= 有开始/结束/耗时/属性，span 之间有父子关系
        └ 子 Span（一次 DB 查询、一次 RPC、一次缓存读）
```

**这就是追踪与指标的本质差别**：指标是"聚合视角"，追踪是"单次请求视角"，靠 trace_id 把两者连起来（指标可 exemplar 关联）。

### 上下文怎么传（这是能不能串起来的关键）

```
HTTP：traceparent: 00-<trace_id>-<span_id>-<flags>（W3C 标准头）
gRPC：metadata 里带同样的键
消息队列：写进消息头，消费端取出继续
异步任务：把上下文塞进任务参数里
```

**"断了"几乎都是这一步漏了**：跨进程、跨线程池、跨 MQ 时上下文丢了，链路就变成几段孤立的 span。

### OpenTelemetry 的三层

| 层 | 作用 |
| --- | --- |
| API | 业务代码只依赖这一层（`Tracer`、`Span`） |
| SDK | 实现采样、批量导出、资源属性 |
| Collector | 独立进程：接收 → 批处理 → 采样 → 导出到后端（可做统一出口） |

**判据**：换后端不想改代码 → 走 OTLP 到 Collector，再由 Collector 转 Jaeger/Tempo/商业 APM。

### 采样：成本与可观测性的取舍

```
头部采样（head-based）：入口决定采不采，同一条链路要么全采要么全扔 → 一致性好，漏掉慢请求
尾部采样（tail-based）：先全收，在 Collector 按"慢/错"决定保留 → 慢请求全留，成本高
概率采样：固定比例，简单，适合高 QPS 打底
```

**经验组合**：入口按服务设概率（如 5%）+ 尾部对 `error=true` 或 `duration > P99` 全留。

### Span 该记什么

```
必记：span kind（server/client/producer/consumer）、status、错误信息
有价值：db.statement、http.route、peer.service、messaging.system
别记：请求体全文、用户隐私字段、高基数字段
```

**判据**：追踪存储成本失控，先看"每个 span 的属性是不是塞了业务大字段"。

### 边界

```
追踪能答：这一跳耗时多少、谁调了谁、错误在哪一层
追踪不能答：总量趋势（指标）、日志原文（日志）、长期留存审计（成本太高）
采样一旦做错，慢请求没被采到 → 追踪看起来"没有问题"
```

### 模型先搞清楚

```
Trace：一次完整请求（一个 trace_id）
└─ Span：其中的一段（DB 查询、HTTP 调用、函数）
   ├─ 起止时间、耗时
   ├─ 父子关系（谁调用了谁）
   └─ 属性（状态码、SQL、目标服务）
```

**"只有日志没有 span"** → 知道出错但不知道慢在哪一段。

### 接入（OpenTelemetry 思路）

```
① SDK 埋点（自动 instrumentation 优先）
② 上下文传播（HTTP header 透传 traceparent）
③ Exporter 上报（OTLP → Collector → 后端）
```

```bash
# 环境变量是最省事的接入方式（多数语言支持）
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4317
OTEL_SERVICE_NAME=order-api
OTEL_TRACES_SAMPLER=parentbased_traceidratio
OTEL_TRACES_SAMPLER_ARG=0.1
```

**要点**：采样 10%（parentbased 保证同链路一致采样）。

### 上下文传播（最关键的一步）

```
网关生成 traceparent → 应用接收并继续 → 出站请求带上
```

```
traceparent: 00-<trace_id>-<span_id>-01
```

**"只在入口生成、出站不带"** → 调用下游就断了，看不到跨服务。

### 与日志对齐

```json
{"ts":"...","level":"info","msg":"db query","trace_id":"a1b2","span_id":"c3d4","ms":42}
```

**日志里带 trace_id/span_id** → 可以在日志与 trace 之间互相跳转。

### 采样与成本

```
① 头部采样（trace 级别，10%）
② 尾端采样（只保留慢/错 trace，100% 错误）
③ 存储保留：热 1 天 / 冷 7 天
```

**"100% 全采样 + 永久保留"** → 存储成本爆炸，最后被迫关掉。

### 五个"接了还是断"

**① 出站不带 header**

```
跨服务 trace 断在第一跳
```

**② 异步/线程池丢上下文**

```
新线程拿不到 parent span → 变成新 trace
```

**③ 消息队列没透传**

```
Kafka 消息里没带 trace 字段 → 消费者另起一条
```

**④ 采样策略不一致**

```
上游采了、下游没采 → 半条链路
```

**⑤ 时钟不同步**

```
跨机器 span 时间错位 → 耗时算出负数
```

### 排障用法

```
慢请求 → 打开 trace → 看哪个 span 耗时占比最大
         → 展开属性（SQL / 目标地址 / 状态码）
```

**判据**：一个 P99 请求里 80% 时间在一个 span → 优化那一段。

### 检查清单

```
□ 统一 trace_id（入口生成）
□ 出站请求透传 traceparent
□ 异步/线程池有上下文传播
□ MQ 消息带 trace 字段
□ 采样策略全局一致（parentbased）
□ 错误/慢请求 100% 保留
□ 日志含 trace_id
□ 时钟同步（NTP）
□ 有保留期与成本上限
□ 有"trace 完整率"监控
```
