---
title: Go 的 context：取消怎么一层层传下去
description: 讲三种派生取消与 defer 必要性，上下文只向下传，Done 与选择写法，入值边界，三处透传与协程泄漏检测。
date: 2024-05-20
tags: [Go,并发,后端]
---

### 起因：一个超时接口挂住，下游三个 goroutine 都没退下来

接口超时返回了，启动的下游 goroutine 却还在跑，连接和协程一直挂着，久了资源被占满。根因多是取消信号没沿调用链传下去：上层取消，下游还在等。本篇讲 context 如何承担取消、超时与请求域元数据传递：三种派生区别、defer cancel 的必要、只向下传的方向、Done 与 select 写法、入值边界，以及三处透传和泄漏检测。

### WithCancel、WithTimeout、WithDeadline 与 defer cancel

三种派生都从父 context 生成子 context。`WithCancel` 手动调用 cancel 取消；`WithTimeout` 到时长自动取消；`WithDeadline` 到指定时间点自动取消。后两者内部也是基于 cancel，到点触发取消。父 context 取消会连带所有子 context 一起取消，形成一棵树。

```go
ctx, cancel := context.WithTimeout(parent, 3*time.Second)
defer cancel()
```

| 派生方式 | 取消触发 | 适用场景 |
| --- | --- | --- |
| WithCancel | 手动调用 cancel | 需要主动撤销一组子任务 |
| WithTimeout | 按时长到期自动取消 | 给调用设超时上限 |
| WithDeadline | 按指定时间点到期 | 对齐业务截止时刻 |
| 父 context | 父取消连带所有子 | 整条链路统一撤销 |

`defer cancel()` 必须写：即使任务提前结束、没走到超时，也要释放 context 关联的资源，否则订阅取消的内部通道和监听会泄漏。WithTimeout/WithDeadline 的 cancel 即使超时已触发，调用一次也是安全且必要的。派生层级不要把 context 存进结构体长期持有，一般作为函数首参沿调用链传递。多个子任务共享同一个父 context，父取消时全部收到信号。

### context 只能向下传

context 的传播方向是父到子：上层创建，逐层往下传给被调用方。不能让下层反向把自己的 context 传回上层，也不该用 context 回传返回值。请求域的取消和元数据随调用向下流动，子 context 继承父的取消信号和截止时间。结构体方法接收 context 参数，而不是把 context 当字段保存，除非该类型本身就代表一次请求生命周期。

```go
// 标准签名：ctx 作为第一个参数
func DoSomething(ctx context.Context, req Request) error
```

反向传递常见反模式：在下游 goroutine 里新建 context 再回传，导致上层取消传不到下游。跨goroutine 时把父 context 传进新协程，而不是传一个空的背景 context。`context.Background()` 只用于顶层入口或测试，业务链路里不要随手 new 一个绕开取消。context 不用于传可选参数或配置，那些应走显式参数。

父 context 的截止时间会被子 context 继承，子 context 只能在父的时间范围内再收紧，不能把父已经到期的时间点放宽。这条单向约束保证取消和超时沿调用链逐层生效，不会出现子任务比父任务活得更久。理解了树状结构，排查时就能判断一个子任务没退出是因为它拿到了独立 context，还是父取消信号根本没传到它所在的层级。

### Done 与 select 的标准写法

下游任务通过 `ctx.Done()` 接收取消信号，配合 `select` 在干活和退出之间选择。`Done()` 返回一个通道，关闭时表示 context 已取消；`ctx.Err()` 返回取消原因，便于区分是主动取消、超时还是截止到期。长循环里每一轮都要监听 Done，不能只在入口判断一次。

```go
select {
case <-ctx.Done():
    return ctx.Err()
case result := <-workCh:
    return result
}
```

循环执行的任务每轮 select 一次，收到取消就清理并返回，不要继续排队等结果。阻塞在外部调用时，把 ctx 传给支持取消的客户端，让底层 IO 能随 ctx 中断。不要忽略 Done：启动了 goroutine 却不监听取消，就是开头说的退不下来。返回错误时优先透传 `ctx.Err()`，保留取消原因给上层判断。

### 把值塞进 context 的边界

context 也能带值，但只放请求域的元数据，例如请求 ID、鉴权身份、跟踪标识。不放业务参数、配置对象或可选返回值；这些用显式函数参数更清晰、可编译检查。取值用类型断言，取不到时给出默认或报错，不要把 context 当万能字典。

```go
type ctxKey struct{}
// 存入请求域标识
ctx = context.WithValue(ctx, ctxKey{}, requestID)
// 取出并断言
v, ok := ctx.Value(ctxKey{}).(string)
```

用自定义未导出类型作 key，避免不同包的 key 冲突。值沿 context 向下传，适合贯穿全链路的标识；会变的状态、大对象不要塞进去。团队约定哪些字段允许进 context，评审时检查是否有人把业务对象往里堆。上下文值在日志和链路追踪里很有用，但替代不了接口参数的明确性。

### HTTP、gRPC、SQL 三处透传与泄漏检测

三处常见调用都支持把 context 传下去：HTTP 用 `req.WithContext(ctx)`，gRPC 在调用上下文里带 ctx，SQL 查询把 ctx 传给查询方法。这样上层超时或取消时，下游请求和数据库查询能一同中断，而不是挂到自己超时。透传一致后，整条链路的取消才能对齐。

```go
// HTTP 携带 context（示例）
req, _ := http.NewRequest("GET", url, nil)
req = req.WithContext(ctx)
// SQL 携带 context（示例）
db.QueryContext(ctx, "SELECT ...")
```

泄漏检测看 goroutine 数量是否随请求只增不减：压测或长期运行后，阻塞等待的协程、未释放的 context 订阅会堆积。用 pprof 看 goroutine 栈，定位卡在哪个下游调用。常见泄漏源是忘记 `defer cancel()`、下游不监听 Done、启动协程却没传入可取消的 ctx。排查时从顶层入口沿调用链核对 ctx 是否一路传到最底层阻塞点。连接池、客户端超时也要和 context 超时配合，避免两层超时不一致。

检测泄漏时先看 goroutine 总量曲线：正常服务的协程数在请求结束后应回落到基线，若台阶式上涨不回落，基本存在未退出的协程。pprof 抓取 goroutine 列表后按阻塞栈聚合，大量协程停在同一个调用上，就是该取消链路没打通。定位后回到代码检查：协程是否拿到了父 ctx、循环里有没有 select Done、派生处 defer cancel 是否齐全。修复后再压测确认协程数能回落，避免只凭感觉判断泄漏已消除。

### 本章要点

- WithCancel 手动取消，WithTimeout 按时长、WithDeadline 按时间点自动取消，父取消连带所有子 context
- 派生后必须 `defer cancel()` 释放关联资源，超时触发后再调用一次仍安全
- context 只自上而下传递，作函数首参不存结构体字段，底层不要新建 Background 绕开取消
- 下游用 `select` 监听 `ctx.Done()`，每轮循环都检查，返回时透传 `ctx.Err()` 保留原因
- context 只放请求域元数据，用自定义类型 key，业务参数与配置走显式参数
- HTTP、gRPC、SQL 三处都透传 ctx，用 pprof 看 goroutine 堆积排查泄漏，核对 ctx 是否传到最底层阻塞点
