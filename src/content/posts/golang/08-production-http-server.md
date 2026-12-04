---
title: 用 Go 写一个生产可用的 HTTP 服务（不是 demo）
description: 从 demo 到生产要补超时、中间件、日志、panic 恢复、限体积、健康检查与部署顺序等防护措施。
date: 2024-10-10
tags: [Go,HTTP,运维]
---

### 起因：能跑起来的 demo，离生产可用还差一整套防护

几行 ListenAndServe 就能起服务，但 demo 只验证功能，放到生产会被慢连接、突发流量、panic 和不当重启打穿。生产服务要在超时、中间件、日志、错误恢复、限体积、健康检查和部署顺序上补齐。本篇按超时、中间件链、限体积与健康端点、监控部署、限流讲清每项防什么、不设会怎样。优雅重启完整流程另篇，这里只到优雅关闭。

### http.Server 四个超时各防什么

`http.Server` 上有四个超时字段，分别约束连接的不同阶段，缺了慢速连接就可能把服务拖死。`ReadHeaderTimeout` 限制读请求头的时间，专门防 Slowloris 这类慢慢发头不结束的攻击；`ReadTimeout` 是读完整个请求体的上限；`WriteTimeout` 是写响应的上限；`IdleTimeout` 是 keep-alive 空闲连接保留时长。

| 超时字段 | 防护阶段 | 不设置的后果 |
| --- | --- | --- |
| ReadHeaderTimeout | 读取请求头 | 慢速发头连接长期占住，被 Slowloris 拖死 |
| ReadTimeout | 读取整个请求体 | 大请求体或慢上传占用连接与内存 |
| WriteTimeout | 写入响应 | 慢客户端拖住响应 goroutine |
| IdleTimeout | keep-alive 空闲 | 空闲连接堆积，耗尽文件描述符 |

```go
srv := &http.Server{
    Addr:              ":8080",
    Handler:           handler,
    ReadHeaderTimeout: 5 * time.Second,
    ReadTimeout:       15 * time.Second,
    WriteTimeout:      30 * time.Second,
    IdleTimeout:       120 * time.Second,
}
```

四个超时要按业务响应时长设定，不是越大越好：接口本身慢就放宽 WriteTimeout，但读头和空闲不能松。`ReadHeaderTimeout` 是最容易被漏掉、又最该补上的一项。超时只约束服务端读写阶段，下游调用慢不直接受这些字段控制，需要在 handler 里用上下文超时另行控制。

### 中间件链：recover、请求 ID、结构化访问日志

中间件按洋葱顺序包裹 handler，常见三层：最内层 recover 兜住 panic，中间记请求 ID，外层做结构化访问日志。`withRecover` 用 `defer recover()` 捕获异常，记录堆栈和路径后返回 500，避免连接被直接断开且无日志。访问日志包一层可记录状态码和字节数的 ResponseWriter，输出 method、path、status、耗时和请求 ID，JSON 格式能直接被日志系统解析。

```go
func withRecover(logger *slog.Logger, next http.HandlerFunc) http.HandlerFunc {
    return func(w http.ResponseWriter, r *http.Request) {
        defer func() {
            if rec := recover(); rec != nil {
                logger.Error("panic recovered", "panic", rec, "path", r.URL.Path)
                http.Error(w, `{"error":"internal"}`, http.StatusInternalServerError)
            }
        }()
        next(w, r)
    }
}
```

```go
func withLogging(logger *slog.Logger, next http.Handler) http.Handler {
    return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
        start := time.Now()
        rec := &statusRecorder{ResponseWriter: w, status: 200}
        next.ServeHTTP(rec, r)
        logger.Info("request", "method", r.Method, "path", r.URL.Path,
            "status", rec.status, "duration_ms", time.Since(start).Milliseconds(),
            "request_id", r.Header.Get("X-Request-Id"))
    })
}
```

`http.Server` 自身会恢复单个连接的 panic，不会让整个进程退出，但连接被直接断开、也没有可追溯日志，所以仍要自己写恢复中间件。请求 ID 从入口透传到日志和下游，便于一次请求跨服务排查。日志里记状态码要包装 ResponseWriter，否则默认写回 200，取不到真实状态。上下文超时通过 `context.WithTimeout` 透传给下游，handler 里还要检查 `ctx.Done()`，否则上下文取消并不能自动中断正在执行的逻辑。

### 请求体限体积与健康检查端点分工

请求体不限制时，超大上传会吃掉内存。用 `http.MaxBytesReader` 包在请求体上设上限，超限返回错误，避免一次性把大Body读进内存。健康检查要分存活和就绪两个端点：`/healthz`（或 `/livez`）只表示进程还在跑，不查依赖，失败由平台重启；`/readyz` 检查数据库、缓存等依赖是否可用，失败时把实例摘出流量，而不是重启。

```go
// 限制请求体最多 1 MiB
r.Body = http.MaxBytesReader(w, r.Body, 1<<20)

func readyz(w http.ResponseWriter, r *http.Request) {
    ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
    defer cancel()
    if err := db.PingContext(ctx); err != nil {
        w.WriteHeader(http.StatusServiceUnavailable)
        return
    }
    w.WriteHeader(http.StatusOK)
}
```

把存活和就绪混成一个端点是最常见错误：如果这个端点检查了数据库，数据库一挂就会触发批量重启，而重启实例同样连不上数据库，纯属无效重启。存活端点保持轻量，就绪端点才接依赖探测。限体积阈值按接口实际允许的上传大小设定，超出直接拒绝，不要读到一半再报错。

### pprof、部署方式与启动关闭顺序

pprof 用于排查 CPU、内存和 goroutine 问题，默认不应暴露给公网，只挂在内网端口或通过内网地址访问，避免把运行时内部接口对外开放。服务部署可打成二进制用 systemd 托管，也可以构建成容器镜像由平台编排；两种方式都要保证信号能传到主进程、日志输出到标准输出。

启动和关闭有两个先后坑：启动时不要在监听端口之前阻塞等待依赖，否则探针在端口未开时就判定失败，应先开端口，依赖是否就绪交给 `/readyz` 表达；关闭时先停 HTTP 服务、等在途请求结束，再释放数据库和连接池，不能反过来先关依赖。优雅关闭用 `srv.Shutdown(ctx)` 停止接收新连接并等待进行中请求，超时到点再强制结束；容器编排里的宽限期要大于关闭上下文的超时。完整的优雅重启、平滑换进程机制归到优雅重启专篇，这里只保证正常关闭不中断在途请求。

### 限流：单机与全局

限流保护服务自身不被突发流量打垮。单机可用令牌桶 `rate.Limiter`，按每秒速率和突发容量放行；但多实例部署时单机限额相加才是总量，需要全局限流时要靠 Redis 计数或在网关层做。生产通常双层：网关做全局限流挡住超额流量，应用层再做一层兜底保护自己。

```go
limiter := rate.NewLimiter(100, 200) // 100 rps，突发 200

func withRateLimit(next http.Handler) http.Handler {
    return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
        if !limiter.Allow() {
            http.Error(w, `{"error":"too many requests"}`, http.StatusTooManyRequests)
            return
        }
        next.ServeHTTP(w, r)
    })
}
```

单机限流按实例配置，水平扩容时整体容量随之放大；全局限流需要共享计数，一致性和延迟要权衡。限流拒绝返回 429，并在响应或日志里体现被限原因，便于上游退避重试。限流阈值结合压测得到的容量设定，留出余量，不要按峰值长期跑满。

### 本章要点

- 四个超时分别防慢速发头、慢上传、慢响应和空闲堆积，`ReadHeaderTimeout` 最易漏也最该补
- 中间件链兜 panic、透传请求 ID、记结构化访问日志；恢复中间件要返回 500 并留堆栈，日志包装 ResponseWriter 取真实状态码
- 用 `MaxBytesReader` 限制请求体；存活端点不查依赖、就绪端点才查，避免数据库故障触发无效批量重启
- pprof 只挂内网，先开端口再等依赖，关闭时先停 HTTP 再释放依赖，编排宽限大于关闭超时
- 上下文超时要靠 handler 检查 `ctx.Done()` 才真正生效，下游调用随取消中断
- 单机令牌桶兜底，网关做全局限流，阈值按压测容量留余量，拒绝时返回 429 便于退避
