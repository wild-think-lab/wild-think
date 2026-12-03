---
title: Go 的 context：取消怎么一层层传下去
description: context 取消信号怎么逐层传，两种错误怎么判，cancel 泄漏与 WithoutCancel 何时用。
date: 2024-05-20
tags: [Go,并发,后端]
---

### 起因：一个超时接口挂住，下游三个 goroutine 全都没退下来

线上排查一个批量导出接口：上游超时返回后，还有三个 goroutine 在跑数据库查询和远程调用，CPU 和连接一直占着。翻代码发现 ctx 只传给了第一层，再往下换成了 context.Background()，取消信号到不了最深处。context 是一条从请求入口铺到最下游的取消链，任何一环断掉，上游取消就传不下去。本篇按传播链、错误判断、来源、反模式和新 API 五块讲清。

### 传播链：WithCancel/Timeout/Deadline 怎么一层层传

context 本身不可变，派生出来的子 ctx 会记录父节点。父 ctx 取消（超时、deadline 到、cancel 被调用）时，所有派生链上的子 ctx 的 Done channel 都会关闭：

```go
func handle(ctx context.Context) {
    ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
    defer cancel()

    ctx, cancel = context.WithCancel(ctx)
    defer cancel()

    // 把这个 ctx 继续传给数据库查询、远程调用、goroutine
}
```

三种派生的区别：

- `context.WithCancel(parent)`：手动调 cancel 才取消，用于"这个任务做完就退"。
- `context.WithTimeout(parent, d)`：到达时长后自动取消，最常用。
- `context.WithDeadline(parent, t)`：到具体时间点取消，适合全链路共享同一个截止时刻。

父子叠加：父取消子跟着取消，子取消不影响父。`WithTimeout` 内部就是 `WithDeadline(parent, time.Now().Add(d))`。每层都要 `defer cancel()`，不调会泄漏父节点引用，直到子 ctx 自然结束。

### ctx.Err()：Canceled 与 DeadlineExceeded 的判断

ctx 的 `Done()` channel 关闭后，`Err()` 返回错误，只有两种取值：

- `context.Canceled`：被主动 cancel（手动调用、上游请求取消、服务关闭）。
- `context.DeadlineExceeded`：超时或 deadline 到期。

判断时用 `errors.Is` 而不是直接比字符串：

```go
select {
case <-ctx.Done():
    switch {
    case errors.Is(ctx.Err(), context.Canceled):
        return fmt.Errorf("任务被主动取消: %w", ctx.Err())
    case errors.Is(ctx.Err(), context.DeadlineExceeded):
        return fmt.Errorf("超过截止时间: %w", ctx.Err())
    }
case res := <-work():
    return res, nil
}
```

语义上要分清：Canceled 是不该继续做了，可安静退出；DeadlineExceeded 往往是慢了，值得打慢日志。未取消的 ctx，`Err()` 返回 nil。

### gRPC/HTTP 请求里 ctx 从哪来，Done 的正确写法

HTTP 服务里，`*http.Request` 的 `r.Context()` 就是请求级 ctx：客户端断开连接、请求被取消时它会关闭。handler 内部派生的超时 ctx 都要以它为父：

```go
func handler(w http.ResponseWriter, r *http.Request) {
    ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
    defer cancel()

    result, err := query(ctx, arg)
    if err != nil {
        http.Error(w, err.Error(), http.StatusGatewayTimeout)
        return
    }
    w.Write(result)
}
```

gRPC 服务端从入参 `ctx context.Context` 拿，客户端用 `context.WithTimeout(context.Background(), ...)` 或从上游透传。正确的等待写法一定是 `select` 同时监听 `ctx.Done()` 和工作 channel；只监听工作 channel，ctx 取消后 goroutine 还是会傻等：

```go
select {
case <-ctx.Done():
    return ctx.Err()
case out := <-ch:
    return out, nil
}
```

### 不要把 ctx 存进 struct，以及忘记 cancel 的泄漏

常见反模式是把 ctx 存进结构体字段再被方法取用。ctx 是请求级的，生命周期跟着调用栈走；存进长寿命 struct（连接池、单例 service）后，请求结束仍被持有，既泄漏又可能让后续请求读到上一个请求的取消状态。正确做法是作为首参显式传递：

```go
// 不推荐：ctx 进了 struct
type Repo struct{ ctx context.Context }

// 推荐：ctx 作为方法首参
func (r *Repo) Find(ctx context.Context, id string) (*Row, error)
```

忘记调用 cancel 是另一个高频问题：每派生一个 ctx 就分配了一个节点挂到父树上，不 cancel 节点不会释放。`go vet` 能检出部分"创建了 cancel 却没调用"的情况，对应报错 `lostcancel`：

```
cmd/main.go:28:25: the cancel function returned by context.WithCancel(ctx)
should be called, not discarded, to avoid a context leak
```

`go vet` 只覆盖静态可见路径，闭包和接口传递里的泄漏还要靠 pprof 看 goroutine 数量补。

### context.WithoutCancel（Go 1.21+）什么时候用

Go 1.21 引入 `context.WithoutCancel(parent)`：继承父节点 values 但不继承取消和 deadline。典型场景是请求结束后的收尾动作：写审计日志、flush 缓冲、发通知。用原始 ctx 收尾会被一起取消，用 Background 又丢掉 trace 头、request id 等值。

```go
func (h *Handler) finish(ctx context.Context, rec *Record) {
    // 主流程已返回；收尾用不随请求取消的 ctx，但保留 trace 等值
    bg := context.WithoutCancel(ctx)
    go h.audit.Write(bg, rec)
}
```

`WithoutCancel` 需要 Go 1.21+；更低版本只能手动拷贝需要的 values。

### 选型对照

| 场景 | 用什么 | 注意点 |
| --- | --- | --- |
| 任务做完就退出 | WithCancel + defer cancel | 不调 cancel 会泄漏父节点引用 |
| 给单次调用限时 | WithTimeout | 以请求 ctx 为父，别用 Background 断链 |
| 全链路同一个截止时刻 | WithDeadline | 分布式链路共享时间点 |
| 请求结束后的收尾 | WithoutCancel（1.21+） | 保留 values，不继承取消 |
| 长期运行的后台任务 | context.Background() | 不要挂请求 ctx，避免被提前取消 |

### 本章要点

- context 是一条从请求入口铺到最下游的取消链，任何一环换成 Background，上游取消就传不下去
- 派生 ctx 父子叠加：父取消子跟着取消，子取消不影响父；每层都要 defer cancel
- Err() 只有 Canceled 和 DeadlineExceeded 两种，用 errors.Is 判断，业务语义要分开记日志
- HTTP 用 r.Context()、gRPC 用入参 ctx，等待 goroutine 必须 select 监听 Done()
- ctx 作为首参显式传递，不存进长寿命 struct；1.21+ 收尾动作用 WithoutCancel 保留等值但脱离取消
