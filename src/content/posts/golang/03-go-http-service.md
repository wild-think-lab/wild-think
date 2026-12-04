---
title: Go HTTP 客户端：超时、连接复用与什么该重试
description: Go HTTP 客户端：四层超时，连接复用上限，响应体读完关闭，幂等重试与退避，context 取消贯穿调用链。
date: 2022-08-30
tags: [Go,HTTP,前端,工程化]
---

### 起因：调用下游偶尔卡住，超时和重试都写得含糊

服务里调 HTTP 下游，常见问题是请求挂住不返回、连接池复用错乱、响应体没关导致泄漏，或对非幂等接口盲目重试发了两遍。Go 的客户端与 Transport 提供超时分层、连接复用与上下文控制，但默认值不一定符合生产要求。本篇讲清四类超时、连接池参数、响应体为何必须读完关闭、什么接口该重试，以及 context 取消如何贯穿调用。

### http.Client 四层超时

`http.Client.Timeout` 覆盖一次请求从发到响应读完的全流程，是总闸门；`Transport` 内部分解为拨号超时、TLS 握手超时、响应头等待超时，连接保持的空闲超时另设。总超时兜住整段，分段超时定位卡在哪一环。只设总超时时，慢连接与慢响应混在一起，排障看不出瓶颈。

```go
client := &http.Client{
    Timeout: 5 * time.Second, // 含读写的整体超时
    Transport: &http.Transport{
        DialContext:           (&net.Dialer{Timeout: 2 * time.Second}).DialContext,
        TLSHandshakeTimeout:   2 * time.Second,
        ResponseHeaderTimeout: 3 * time.Second,
        IdleConnTimeout:       90 * time.Second,
    },
}
```

`ResponseHeaderTimeout` 等不到响应头就中止，避免服务连上但迟迟不回包；拨号超时只覆盖建连阶段。各段超时之和应小于或等于总超时，否则总闸门先触发，分段配置失去意义。下游 SLA 变化时回看这些值，不要全部套同一个默认数。

四个超时对应请求生命周期的不同阶段：连接建立卡住、握手卡住、等响应头卡住、整段传输超时，单独设置才能定位真正慢点。只设一个总超时会掩盖是建连慢还是业务慢，排查时拿不到分层依据。超时值按下游响应分布设定，过短导致重试放大，过长让故障连接长期悬挂。每个下游分别配置客户端实例，避免全局默认值一刀切。

### 连接复用：MaxIdleConnsPerHost 与空闲连接

`Transport` 维护空闲连接池，复用上一次的 TCP 与 TLS 握手，降低延迟。`MaxIdleConnsPerHost` 控制每个主机保留的空闲连接数，默认值偏小，高并发下连接频繁新建关闭；`MaxIdleConns` 是全局上限。空闲连接受 `IdleConnTimeout` 回收，服务端主动断开后客户端下次使用要处理重连。

```go
transport := &http.Transport{
    MaxIdleConns:        100,
    MaxIdleConnsPerHost: 20,
    IdleConnTimeout:     90 * time.Second,
    DisableKeepAlives:   false,
}
```

每主机空闲连接数按并发请求峰值设，过小导致复用率低，过大占用连接资源。连接复用依赖响应体被正确关闭，否则连接无法归还池中。观察 `Transport` 的连接统计判断复用是否生效，频繁新建说明池容量或关闭环节有问题。代理与长连接场景核对 keep-alives 配置一致。

响应体读取完成后关闭是连接归还池的前提：提前丢弃 body 或忘记关闭，空闲连接无法复用，短时间大量新建连接会耗尽端口与资源。读取过程中遇到错误也要确保 body 被关闭，用固定写法处理每个响应。复用参数按并发量调整，空闲上限过小则复用不足，过大则堆积无效连接。观察下游连接数与 TIME_WAIT 状态判断池配置是否合理。

### 响应体必须读完并关闭

拿到 `resp` 后，`resp.Body` 必须 `Close`，且最好在读完全部内容后关闭；未关闭会导致连接不能归还池，泄漏文件描述符与连接。`defer resp.Body.Close()` 是常规写法，但要注意 defer 执行时机与循环内复用。body 读完时连接才能干净复用，提前丢弃不读内容同样影响复用。

```go
resp, err := client.Do(req)
if err != nil {
    return err
}
defer resp.Body.Close()
// 读完全部 body（如 io.ReadAll）后连接方可复用
body, err := io.ReadAll(resp.Body)
```

循环发起多个请求时，defer 不会在每次迭代后立即执行，需要在循环内显式关闭或提取函数。读 body 也要限制大小，防止下游返回超大响应撑爆内存。关闭错误通常忽略，但 body 读取与关闭顺序写清。复用 client 而非每次新建，连接池才有意义。

### 什么该重试：幂等与 Retry-After

重试只用于幂等操作（GET、PUT、DELETE 等可安全重复执行的方法），POST 写请求不能盲目重试，否则可能重复下单、重复扣款。可重试的失败类型是连接错误、超时、502/503/504 这类临时性故障；4xx 请求错误重试无意义。服务端返回 `Retry-After` 时按给定间隔退避，不要立刻重试。

| 场景 | 是否重试 | 说明 |
| --- | --- | --- |
| GET 读请求 | 可重试 | 幂等，临时故障退避重试 |
| PUT/DELETE | 谨慎重试 | 确认服务端幂等后重试 |
| POST 写请求 | 默认不重试 | 非幂等，重复副作用风险 |
| 4xx 客户端错误 | 不重试 | 参数或鉴权问题，重试无效 |
| 503 带 Retry-After | 按间隔重试 | 遵从服务端退避时间 |
| 连接重置/超时 | 有限次重试 | 指数退避加次数上限 |

重试要有次数上限与退避策略，避免故障时放大流量。区分可重试与不可重试错误，结合响应状态码与错误类型判断。写接口若要重试，必须先在服务端保证幂等键去重，客户端侧不假设天然安全。重试结果与最终失败都要记录日志，便于判断下游稳定性。

### context 取消贯穿调用链

`context.Context` 携带超时与取消信号，请求通过 `req = req.WithContext(ctx)` 绑定；上游取消或超时，下游请求随之中止，不再继续占用连接。context 派生超时控制单次调用，上游传下来的取消信号能贯通到 HTTP 层。不要把 request 里的 context 丢失，也不要用后台 context 覆盖上游取消。

```go
ctx, cancel := context.WithTimeout(req.Context(), 3*time.Second)
defer cancel()
req = req.WithContext(ctx)
resp, err := client.Do(req)
```

超时既可以放在 client 上，也可以由 context 控制，两者配合：context 响应上游取消，client 超时兜底单次调用。下游慢导致上游整体超时时，context 及时释放连接与 goroutine。链路各层超时按预算分配，HTTP 调用只是其中一跳，取消信号沿调用链向下传递。

context 从上游请求一路传到客户端调用，上游取消或超时后下游请求同步中断，避免脱离上下文继续占用资源。超时与取消分工不同：超时是客户端主动限制单次调用时长，context 取消是调用链主动收尾。下游返回重试时注意 context 有效期，已取消的上下文不能再发起新请求。贯穿取消链路后，故障场景下资源释放才能及时，而不是连接挂在后台等待。

### 本章要点

- 总超时兜全流程，拨号、TLS 握手、响应头等待分段配置，分段之和不超过总超时。
- 连接池按并发设每主机空闲连接数，复用依赖响应体正确关闭，观察连接统计判断复用率。
- `resp.Body` 必须关闭并读完，循环内注意 defer 时机，读取限制大小防内存打爆。
- 只对幂等操作与临时性故障有限重试，POST 默认不重试，遵从 Retry-After 退避，设次数上限。
- context 绑定请求贯通取消信号，与 client 超时配合，上游取消及时释放下游资源。
