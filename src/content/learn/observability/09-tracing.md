---
title: 链路追踪落地：OpenTelemetry 接入、采样与上下文传播
module: 进阶篇
summary: OpenTelemetry 的三层接入、traceparent 上下文透传、头部与尾部采样的取舍，把追踪从概念落到能跑。
minutes: 45
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「observability」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

链路追踪把一次请求跨多个服务的调用串成一条 trace，方便定位慢在哪一跳、错在哪一环。这一章从落地角度讲 OpenTelemetry 的接入层次、trace 上下文怎么跨服务传播、头部采样与尾部采样的取舍，以及把追踪跑起来要核对什么。指标与日志在对应章节，这里聚焦追踪接入。

### trace、span 与上下文

```
trace：一次完整请求的调用链，有唯一 trace ID
span：链路中的一个操作，如一次接口、一次数据库调用
上下文：携带 trace ID 与 span ID，跨服务传递
```

一条 trace 由多个 span 组成，父子关系连成树。每个 span 记录操作名、时间、状态与属性。没有上下文传播，跨服务的 span 就拼不成同一条链。

### OpenTelemetry 三层接入

```
SDK：生成与处理 span、配置采样与导出
Instrumentation：自动埋点框架、库产生 span
Exporter：把 span 发到收集端或后端
```

接入通常是装 SDK、挂上对应框架的自动埋点、配置导出端点。自动埋点覆盖常见框架与数据库；自定义业务操作手动加 span。三层配齐，链路数据才能从产生到上报打通。

### 上下文传播

跨服务调用时，上下文通过请求头部传递，标准字段如 `traceparent`，携带 trace ID 与父 span ID。下游读取头部恢复上下文，新建的 span 挂到父 span 下。HTTP 调用、消息队列都要保证上下文透传；丢失上下文会让下游 span 变成新的孤立链。

### 采样取舍

```
头部采样：在请求入口决定采不采，决定后全链一致，省资源但可能漏掉尾部才出错的请求
尾部采样：先保留完整链路，结束后按错误、慢等条件决定是否保留，能留住问题链但占存储
```

头部采样实现简单、开销低；尾部采样按结果选链，问题链保留更全但需要缓冲与存储。实际常按级别组合：正常流量低比例采样，错误与慢请求提高采样率。

### 埋点要带什么信息

span 名称描述操作，属性补充分类信息（接口、服务、错误标记）。关键业务步骤手动加 span；不要把敏感信息写进属性。能从追踪里看出调用顺序、耗时与失败点，埋点才算有效。

### 落地前核对项

接入后先验证：trace ID 能否跨服务串起来、span 父子关系是否正确、采样后是否还能看到问题链、导出端点可达。追踪数据量大时先估算采样率与存储。链路打通后再补业务属性，而不是一开始堆满字段。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| trace | 一次请求完整调用链 |
| span | 链路中的单个操作 |
| traceparent | 跨服务传递上下文的标准头部 |
| SDK | 生成处理 span 并配置导出 |
| Instrumentation | 自动为框架库埋点 |
| Exporter | 上报 span 到收集端 |
| 头部采样 | 入口决定是否采样全链一致 |
| 尾部采样 | 链路结束后按条件保留 |

合格落地接入与只装 SDK 的差别在上下文透传打通、采样按场景选、埋点带有用属性、先验证链路再丰富：

- 合格：SDK/埋点/导出三层配齐，traceparent 跨服务透传，按头部尾部采样取舍，span 带操作名与错误属性，先验证串联再补字段。
- 不合格：只装 SDK 不透传上下文，下游 span 孤立，采样一刀切不考虑问题链，埋点无业务属性，链路没通就堆字段。

**底线：trace 由 span 树组成；上下文靠头部跨服务传播；SDK、自动埋点、导出三层配齐；头部采样省资源、尾部采样留问题链；先验证串联与父子关系，再补业务属性。**

## 二、动手：把 OTel 链路接起来

1. 安装 SDK 与埋点包：

```bash
pip install opentelemetry-sdk opentelemetry-instrumentation-requests
# 预期：SDK 与对应框架自动埋点就绪；按语言与框架选 instrumentation
```

2. 初始化 TracerProvider 与导出：

```python
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.exporter.otlp.http import OTLPSpanExporter

provider = TracerProvider()
provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(endpoint="http://collector:4318")))
# 预期：span 经批量处理器导出到收集端；端点不可达先核对网络
```

3. 自动埋点 HTTP 客户端：

```python
from opentelemetry.instrumentation.requests import RequestsInstrumentor
RequestsInstrumentor().instrument(tracer_provider=provider)
# 预期：requests 调用自动产生 span，并把上下文放进请求头部
```

4. 手动加业务 span：

```python
from opentelemetry import trace

tracer = trace.get_tracer("demo")
with tracer.start_as_current_span("order-create"):
    # 业务逻辑
    pass
# 预期：该操作成为链路上一个 span，记录耗时与状态
```

5. 验证上下文串联：

```bash
# 发起一次跨两个服务的请求，在后端查 trace ID 是否一致
# 预期：上下游 span 挂在同一 trace 下；上下文丢失会出现孤立新链
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 下游 span 不在同一链路 | 上下文头部未透传 | 核对 traceparent 是否随请求传递 |
| 只看到孤立 span | 父子关系未建立 | 检查上下文恢复与 span 挂载 |
| 问题链路没被采到 | 头部采样率过低 | 错误慢请求提高采样率或改尾部采样 |
| 导出无数据 | Exporter 端点或处理器问题 | 核对导出端点、网络与批量处理器状态 |
| span 缺业务信息 | 未加自定义属性 | 在关键步骤补充操作名与属性 |
| 追踪数据量过大 | 采样率过高或埋点过细 | 调整采样策略，裁剪低价值 span |
| 自动埋点未生效 | instrumentation 未挂上 | 核对对应框架埋点包与初始化顺序 |
| 属性含敏感信息 | 埋点写入了凭证等字段 | 清理敏感字段，只保留必要属性 |

## 四、五个坑

1. **不透传上下文导致链路断裂**
   现象：下游服务 span 自成新链，拼不到上游。
   原因：traceparent 等上下文未随请求传递。
   怎么避免：HTTP 与消息通道都携带并恢复上下文，验证 trace ID 一致。

2. **只装 SDK 不配导出**
   现象：本地生成 span 但后端看不到数据。
   原因：缺 Exporter 或端点配置。
   怎么避免：配齐 SDK、埋点、导出三层，先验证数据能上报。

3. **采样一刀切漏掉问题链**
   现象：出问题的请求没被记录。
   原因：头部采样率低，错误链未被采中。
   怎么避免：错误与慢请求提高采样，必要时用尾部采样按结果保留。

4. **埋点堆满无用字段**
   现象：span 属性繁多却看不出关键信息。
   原因：未按排查需要选属性。
   怎么避免：先打通链路，再补操作名、接口与错误标记等必要属性。

5. **自动埋点未生效**
   现象：框架调用没有自动 span。
   原因：instrumentation 包缺失或初始化顺序错。
   怎么避免：核对对应框架埋点包，在请求处理前完成初始化。

## 五、检查清单

```
[ ] 说得出 trace、span 与上下文的关系
[ ] 理解父子 span 如何连成调用树
[ ] 认得 OpenTelemetry SDK、Instrumentation、Exporter 三层
[ ] 知道 traceparent 头部跨服务传递上下文
[ ] 能说清头部采样与尾部采样的取舍
[ ] 理解错误慢请求可单独提高采样率
[ ] 会初始化 TracerProvider 与批量导出处理器
[ ] 会用自动埋点覆盖框架与库调用
[ ] 会手动为业务步骤加 span 与属性
[ ] 有练习目录，敢接起一条跨服务链路并验证 trace 串联
```
