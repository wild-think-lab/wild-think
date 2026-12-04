---
title: Go 并发：六个模式与四个必踩的坑
description: 六个并发模式与四个必踩坑：泄漏、变量捕获、循环闭包、select 饿死，附竞态检测与上下文收口。
date: 2025-08-14
tags: [Go,并发,后端]
---

### 起因：并发代码能跑，但泄漏、竞态和饿死说不清

Go 起 goroutine 很方便，线上问题却常在边界：协程不收口导致泄漏，循环闭包捕获同一变量，select 只等一个通道被饿死。先把常用模式结构固定，再对照高频坑排查，配合 -race 与 context 收口，并发代码在压测和故障时才可控。本文覆盖六个模式与四个坑，HTTP 优雅退出在重启专题展开。

### 模式一：worker pool 与 pipeline

worker pool 用固定数量的 worker 从任务通道取活，防止打爆下游；任务通道由发送方关闭，所有 worker range 完后退出，WaitGroup 等待结束再关结果通道。pipeline 把处理拆成多级通道串联：上游输出接到下游输入，每一级只关心自己的入参与出参，级联取消通过同一个 context 向下传递。

```go
func workerPool(jobs <-chan Job, out chan<- Result, n int) {
    var wg sync.WaitGroup
    for i := 0; i < n; i++ {
        wg.Add(1)
        go func() {
            defer wg.Done()
            for j := range jobs {
                out <- process(j)
            }
        }()
    }
    wg.Wait()
    close(out)
}

// pipeline：读取 → 转换 → 输出，逐级用 channel 连接
func pipeline(in <-chan int) <-chan int {
    out := make(chan int)
    go func() {
        defer close(out)
        for v := range in {
            out <- v * 2
        }
    }()
    return out
}
```

### 模式二：fan-out/fan-in 与 errgroup

fan-out 把一个输入扇出给多个并发处理，fan-in 把多个结果通道汇总到一个输出；汇总协程各自 range 输入通道，写入公共输出通道，全部结束后关闭输出。errgroup 用于并发调用多个下游：任一返回错误即通过关联 context 取消其他协程，`SetLimit` 限制同时在跑的数量，Wait 汇总第一个错误。结果写入各自索引可避免加锁，共享可变状态仍要走锁或通道。

fan-in 汇总时每个输入通道对应一个协程，避免单个协程顺序轮询造成阻塞；输出通道的关闭由汇总侧 WaitGroup 结束后统一负责，不要在输入协程里关闭公共输出。errgroup 的错误只保留第一个，需要全量错误时另用通道收集；SetLimit 把并发压在下游可承受范围内，配合超时 context 防止慢调用长期占用槽位。

```go
g, ctx := errgroup.WithContext(context.Background())
g.SetLimit(10)
for _, u := range urls {
    u := u
    g.Go(func() error {
        return fetch(ctx, u)
    })
}
if err := g.Wait(); err != nil {
    return err
}
```

### 模式三：信号量限流与超时合并

限流用信号量控制在飞协程数，或用 `rate.Limiter` 控制请求速率：`Wait(ctx)` 阻塞等待并尊重取消，`Allow()` 立即判断、超限丢弃。超时合并用 context 派生超时，select 同时等待结果通道与 `ctx.Done()`，到点返回超时错误；每个派生的 context 必须 `defer cancel()`，否则定时器与资源无法释放。多个下游调用取最快返回时，每个协程把结果写入各自通道，select 合并第一条有效结果，剩余协程靠 context 取消收口。

信号量可用带缓冲通道实现：进入前取槽位、退出后归还，配合 WaitGroup 等待全部结束；在飞数上限要按下游容量与本机资源一起定，而不是无脑放大。超时合并时注意区分"拿到结果"与"所有协程退出"，返回最快结果后仍要让剩余协程随 context 取消结束，避免它们挂在通道上。

```go
ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
defer cancel()
select {
case res := <-ch:
    return res, nil
case <-ctx.Done():
    return nil, ctx.Err()
}
```

| 模式 | 适用场景 | 关键约束 |
| --- | --- | --- |
| worker pool | 固定并发处理批量任务 | 发送方关任务通道，Wait 后再关结果 |
| pipeline | 多级转换级联 | 每级通道串联，context 逐级传递 |
| fan-out/fan-in | 并行处理再汇总 | 汇总协程全结束再关输出通道 |
| errgroup | 并发调用下游带错误传播 | SetLimit 限并发，错误触发取消 |
| 信号量限流 | 控制在飞数或速率 | Wait 尊重 ctx，超限策略事先定 |
| 超时合并 | 等待结果带兜底 | defer cancel，select 监听 Done |

### 坑一：goroutine 泄漏与 context 收口

泄漏本质是协程永久阻塞在没人接收的发送、没人发送的接收，或一直不取消的等待。常见形态：向无接收者的通道发数据；从永远不发送也不关闭的通道读；派生 context 后忘记 cancel，定时器不释放。排查用 pprof 查看 goroutine 数量与栈，测试层可用 goleak 在 TestMain 自动校验。收口原则：所有可阻塞的协程都挂到同一个可取消的 context 上，超时或上游退出时统一取消，通道关闭方向与发送方约定清楚。

通道缓冲也要配合收口设计：结果通道带与协程数相当的缓冲，可避免发送方在无人接收时阻塞；但缓冲不是越大越好，过大只会掩盖背压问题。判断泄漏时看协程栈停在发送还是接收，再回看通道有没有对应的接收者、发送者或关闭方，问题通常出在通道生命周期约定不清。

### 坑二：range 变量捕获与循环闭包

循环启动协程时，若闭包直接引用循环变量，多个协程会共享同一个变量地址，最终都读到循环结束后的最后一个值。显式在循环内复制一份局部变量再传入协程，可消除捕获问题；Go 1.22 起循环变量每轮独立，但显式复制在旧版本与阅读上仍更稳妥。不仅是启动协程，把循环变量传给回调、注册到延迟执行的函数里，同样存在捕获同一变量的风险。

切片遍历的下标与元素都可能被捕获：需要在协程里写回切片时，把下标也一并复制成局部变量，按各自索引写入，避免多个协程争抢同一索引。回调注册场景要确认函数调用时机，若延迟到循环结束后执行，捕获的仍是最后一轮的值，显式传参比依赖闭包更清楚。

```go
for _, v := range items {
    v := v // 显式复制，避免闭包共享循环变量
    go func() { fmt.Println(v) }()
}
```

### 坑三：select 无 default 饿死与 -race 检测

select 只写一个 `case <-ch` 时，若该通道长期无数据，协程就饿死在这一支上；需要同时监听多个分支时，把每个可能来源都写成 case，配合 `ctx.Done()` 兜底，确有"都不满足就跳过"语义时再加 default。竞态不影响编译，`go test -race` 进 CI 才能在测试阶段发现共享变量并发读写；线上怀疑 race 时先复现路径再开 race 检测，不要只靠代码审查。协程间优先用通道传递数据，简单计数与状态用 mutex，分清各自适用场景。

### 本章要点

- worker pool 固定并发，pipeline 逐级通道串联，fan-out/fan-in 并行后汇总。
- errgroup 带错误传播与取消，SetLimit 限制并发；结果写各自索引可免锁。
- 信号量或 rate 限并发与速率，超时合并靠 context 与 select，必须 defer cancel。
- 泄漏来自永久阻塞的收发与未取消的等待，用 pprof、goleak 检测，context 统一收口。
- 循环启动协程显式复制变量，避免多个闭包捕获同一循环变量。
- select 多分支加 Done 兜底，race 检测进 CI，通道传数据、锁护简单状态。
