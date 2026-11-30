---
title: 可观测性与部署：日志、指标、采样与镜像
module: 进阶篇
summary: 结构化日志字段、Prometheus 四类指标与直方图选桶、生产 pprof 取舍和多阶段镜像最小化。
minutes: 55
---

## 一、先弄懂它是什么

**可观测性不是"多打日志"，而是把系统运行状态拆成日志、指标、追踪三类信号，让外部能推断内部发生了什么。** 日志回答"某一时刻具体发生了什么"，指标回答"一段时间内整体趋势如何"，追踪回答"一次请求跨了哪些环节"。三者字段与口径要对齐，否则排障时互相对不上。

### 结构化日志的字段设计

```
ts          时间戳（UTC，带毫秒）
level       级别：debug / info / warn / error
trace_id    一次请求贯穿全链的标识
event       发生了什么事（稳定的事件名，不写成整段句子）
其余字段     上下文参数：用户标识、耗时、错误码
```

| 字段 | 作用 | 常见误用 |
| --- | --- | --- |
| `ts` | 排序与跨系统对齐 | 用本地时区、丢毫秒 |
| `level` | 按级别过滤告警 | 把异常流程也打成 info |
| `trace_id` | 串联一次请求的多条记录 | 每跳重新生成，链路断掉 |
| `event` | 可检索、可统计的事件名 | 文案写成自由长句，无法聚合 |

`slog` 是标准库的结构化日志包：`slog.New(handler)` 构造记录器，`TextHandler` / `JSONHandler` 决定输出格式，属性以键值对形式附加。**判据一**：日志里不打敏感字段；能从上下文取到的标识，不要在每条记录里重复塞大段对象。

### Prometheus 指标四类

| 类型 | 语义 | 典型用途 |
| --- | --- | --- |
| counter | 只增不减的累计计数 | 请求总数、错误总数 |
| gauge | 可上可下的瞬时值 | 并发数、队列长度、内存占用 |
| histogram | 按桶统计观测值分布 | 延迟分布、分位数（p95/p99） |
| summary | 客户端侧流式分位数 | 单机分位数，不便于跨实例聚合 |

**判据二**：counter 不能用来表达"当前剩多少"；当前值要用 gauge。延迟分位数优先用 histogram，服务端可以跨实例聚合；summary 的分位数无法在服务端重新汇总。

### 直方图的桶怎么选

桶边界要覆盖业务真实延迟区间：太慢的请求落进最后一个桶，分位数会被高估；桶设得太密，内存与序列数量上升。常见做法是先按经验给一组指数增长的边界，上线后看实际分布再调整。**判据三**：直方图只统计你观测到的样本；没埋点的路径，指标里不会凭空出现。

### pprof 在生产的取舍

```
CPU profile   按采样率抓函数耗时，有少量采样开销，按需开启
heap profile  看分配与存活对象，常态可挂，体积随堆增长
goroutine     看阻塞与栈分布，出问题时临时拉取
```

- CPU 采样不是逐指令追踪，开销有限但不为零；生产上按需开启，抓完即关。
- pprof 端点只绑内网或受控端口，公网开放等于把调用栈、内存布局交给外部。
- 生产抓 profile 要选低峰或单实例，避免采样叠加业务流量影响判断。

### 容器镜像最小化

```
构建阶段（完整工具链）          运行阶段（只带产物）
golang 镜像 ──► 编译静态二进制 ──► distroless / alpine
```

| 取舍点 | 做法 | 代价 |
| --- | --- | --- |
| 多阶段构建 | 编译与运行镜像分开，产物单独拷出 | 构建流程多一步 |
| 静态编译 | `CGO_ENABLED=0`，不依赖系统 C 库 | 用到 cgo 的库不能这样编 |
| 基础镜像 | distroless 极简、无包管理器 | 进容器排查工具少；alpine 带 shell 但体积略大 |
| 非 root | 运行用户降权，不用 root 起进程 | 个别依赖写目录权限要单独配置 |

**判据四**：镜像里不该留下源码、`go` 工具链和缓存；运行阶段只放二进制与必要证书，攻击面随层数减少。

## 二、动手：带 /metrics 与 /debug/pprof 的最小服务

示意：代码依赖 `github.com/prometheus/client_golang`；拉取指标与 profile 时地址使用文档保留段，本地跑前替换为你自己的监听地址。

```go
// cmd/server/main.go
package main

import (
	"log/slog"
	"net/http"
	"os"

	_ "net/http/pprof"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

var helloTotal = prometheus.NewCounter(prometheus.CounterOpts{
	Name: "hello_total",
	Help: "total hello requests",
})

func init() {
	prometheus.MustRegister(helloTotal)
}

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	slog.SetDefault(logger)

	mux := http.NewServeMux()
	mux.Handle("/metrics", promhttp.Handler())

	mux.HandleFunc("/hello", func(w http.ResponseWriter, r *http.Request) {
		helloTotal.Inc()
		logger.Info("hello",
			"event", "hello_request",
			"trace_id", r.Header.Get("X-Trace-Id"),
		)
		_, _ = w.Write([]byte("ok"))
	})

	// pprof 已由 import 注册到默认 mux；这里单独挂到受控端口更稳妥
	logger.Info("server start", "event", "start", "addr", "192.0.2.30:8080")
	if err := http.ListenAndServe("192.0.2.30:8080", mux); err != nil {
		logger.Error("serve", "event", "serve_error", "err", err)
		os.Exit(1)
	}
}
```

```dockerfile
# Dockerfile（多阶段构建）
# 构建阶段
FROM golang:1.22 AS build
WORKDIR /src
COPY go.mod ./
RUN go mod download
COPY . .
ENV CGO_ENABLED=0
RUN go build -trimpath -ldflags="-s -w" -o /app ./cmd/server

# 运行阶段：静态 distroless，非 root 运行
FROM gcr.io/distroless/static:nonroot
COPY --from=build /app /app
USER nonroot:nonroot
ENTRYPOINT ["/app"]
```

```bash
go mod init lab
go get github.com/prometheus/client_golang
go run ./cmd/server

# 另开终端观察指标与 profile（地址为文档保留段）
# curl http://192.0.2.30:8080/metrics
# go tool pprof http://192.0.2.30:8080/debug/pprof/heap

# 构建镜像（示意，本地装了容器运行时再执行）
# docker build -t lab-server:local .
```

**观察点**：访问几次 `/hello` 后拉 `/metrics`，盯 `hello_total` 是否随请求次数递增；再拉 heap profile，确认大对象集中在哪个函数。日志输出应是一行一条 JSON，含 `ts`、`level`、`event`、`trace_id`，而不是一整段自由文本。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 日志是自由文本，无法按事件聚合 | 没用结构化键值，event 写成长句 | 日志字段是否固定为 level/ts/trace_id/event |
| 指标趋势一直下降却被当计数器告警 | 把 counter 当 gauge 用 | 指标类型与语义是否匹配 |
| p95 延迟被最后一个桶抬高 | 桶边界没覆盖真实延迟区间 | 直方图桶分布与样本落桶情况 |
| 一次请求的日志拼不出完整链路 | trace_id 在某一跳重新生成 | 入口生成后是否随上下文透传 |
| 生产开启 CPU profile 后延迟抖动 | 采样叠加业务流量，开在高峰 | 是否按需开启、是否选了单实例低峰 |
| 镜像体积很大、带源码和工具链 | 运行阶段复用了构建镜像 | 是否多阶段构建、运行阶段只拷二进制 |
| 容器进程以 root 跑，文件可写 | 未降权、未配置非 root 用户 | Dockerfile 是否设置 `USER` 与目录权限 |
| 换 alpine 后动态链接报错 | 开了 cgo 却按静态编译部署 | `CGO_ENABLED` 与依赖是否需要系统 C 库 |

## 四、五个坑

1. **日志打敏感信息**：凭证、手机号、身份证进日志；上线前按字段做脱敏与级别审查。
2. **counter 表达瞬时值**：计数器只能累加，当前剩余量必须用 gauge，否则告警口径全错。
3. **pprof 挂在公网端口**：调用栈与堆信息泄露，还可能被反复抓取消耗 CPU；只绑内网或加鉴权。
4. **单阶段镜像把工具链带进运行环境**：体积大、攻击面大；编译产物与运行镜像必须分离。
5. **镜像以 root 运行**：容器被攻破后权限过大；用非 root 用户，必要目录单独授权。

## 五、检查清单

```text
[ ] 日志统一结构化输出，固定 level、ts、trace_id、event 字段，敏感字段脱敏
[ ] 指标类型与语义匹配：累计用 counter、瞬时值用 gauge、延迟分布用 histogram
[ ] 直方图桶边界覆盖真实延迟区间，上线后按实际分布复核调整
[ ] trace_id 在入口生成并随上下文透传，跨服务不重新生成
[ ] pprof 只在内网或鉴权后暴露，CPU profile 按需开启、抓完即关
[ ] 镜像采用多阶段构建，静态编译并去除调试符号，运行阶段不含源码与工具链
[ ] 容器以非 root 用户运行，必要写目录单独授权，基础镜像取舍已记录
```
