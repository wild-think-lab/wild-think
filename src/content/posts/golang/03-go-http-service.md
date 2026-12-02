---
title: Go HTTP 客户端：超时、连接复用与什么该重试
description: 三个超时、连接复用、context 取消与重试边界：HTTP 客户端调外部接口时最容易踩的几块。
date: 2022-08-30
tags: [Go, HTTP, 客户端, 工程实践]
---

### 起因：一个没设超时的请求挂住，goroutine 跟着漏了一批

线上一批后台任务在调下游库存接口，某段时间下游响应变慢，最慢一次拖了将近三分钟。代码里用的是 `http.DefaultClient`，没有任何超时配置；任务并发度又被写成无上限，挂住的请求不返回，goroutine 就一直占着，内存和文件描述符一起涨，最后任务进程被 OOM 杀掉。事后复盘发现：服务端那一侧的超时、连接池、优雅关闭已经在生产 HTTP 服务那篇里讲过，这一篇只看反过来的角色——我们作为客户端去调别人时，超时、连接复用和重试分别怎么定。

### 三个超时分别管什么，别只配一个

`http.Client` 的超时不是一个笼统的「不许超过 X 秒」，而是分三层理解。最常用的是 `Client.Timeout`，覆盖从发起请求到读完响应体的整个周期，包括拨号、等待响应头、读取 body，适合作为兜底总闸。第二层在 `Transport.DialContext` 上，可以单独限制建连时间，避免卡在 TCP 三次握手或 TLS 握手阶段。第三层是 `ResponseHeaderTimeout`，只等响应头；响应头已经回来、body 慢慢流式下载的场景，用它和总超时分开控制。

```go
client := &http.Client{
    Timeout: 5 * time.Second, // 整个请求的兜底总超时
    Transport: &http.Transport{
        DialContext: (&net.Dialer{
            Timeout:   1 * time.Second, // 建连阶段单独限时间
            KeepAlive: 30 * time.Second,
        }).Dial,
        ResponseHeaderTimeout: 2 * time.Second, // 等到响应头返回为止
        MaxIdleConns:        100,
        MaxIdleConnsPerHost: 20, // 每个主机保留的空闲连接数
        IdleConnTimeout:     90 * time.Second,
    },
}
```

总超时必须设。`http.DefaultClient` 的 `Timeout` 是零值，也就是永远不超时，直接拿它调外部接口等于把可用性交给对端。怎么验证生效：对一个故意挂住的测试服务发请求，确认在总超时处返回 `context deadline exceeded`，而不是无限等待。

### 连接复用：空闲连接数为什么会被默认值坑掉

HTTP/1.1 的 keep-alive 能省掉反复握手的开销，前提是连接放回到空闲池里还能被下次复用。`Transport` 默认的 `MaxIdleConnsPerHost` 只有两个，并发稍高时连接用不完就被关掉，下一个请求又重新建连，表现为下游接口并不慢，但本地 CPU 和握手成本偏高。调大到与单主机并发度匹配的值，空闲连接才留得住。

几个配套点：`IdleConnTimeout` 决定空闲连接留多久，过长会拿到对端已经关闭的死连接，下一次写入时报「connection reset」；`MaxConnsPerHost` 给并发设上限，避免单一下游把本机连接吃光。复用是否生效，可以在测试环境抓 `transport` 的 `Stats`，看 `IdleConnCount` 和连接复用计数；若复用率低，先查每主机空闲数是不是被默认值卡住。

### context 取消与 Body：两个容易漏的收尾动作

超时除了在 client 上配，还要靠 `context` 往上传。请求带 `ctx`，上游取消、页面断开、任务被停止时，下游请求跟着中止，不会再白等。`http.NewRequestWithContext(ctx, method, url, body)` 是标准写法。

响应体必须关闭，而且读完再关：

```go
resp, err := client.Do(req)
if err != nil {
    return err
}
defer resp.Body.Close()

data, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
if err != nil {
    return err
}
```

`resp.Body` 不 Close，底层连接无法归还空闲池，轻则复用失效，重则文件描述符泄漏。读到一半就返回错误的路径，body 也必须被排空或关闭；用 `io.LimitReader` 限制读取上限，防止对端返回超大响应把内存撑爆。怎么验证生效：压测一轮后看进程打开的连接数和空闲池计数，应在请求结束后回落，而不是只涨不跌。

### 重试边界：什么错能重试，什么错一次都别再来

重试是把短暂失败换成短暂等待，前提是失败是临时性的，且请求重复执行不会产生副作用。可重试的情形集中在网络层：建连被拒、`connection reset`、`EOF`、`502/503/504` 这类网关层错误，以及 `context deadline exceeded` 之前的短暂超时。不可重试的情形包括：请求已经被对方受理并产生了写入、`400/401/403/404/422` 这类明确的业务或鉴权错误、响应体读到一半出错导致状态不确定。

写接口重试必须带幂等键：服务端用 `Idempotency-Key` 去重，重复请求不会重复扣款、重复下单。重试间隔用退避策略，第一次短、后面拉开，配一个最大次数；不要写死固定间隔立刻重试，下游正在拥塞时立刻打回去只会加重雪崩。

### 判断表：这个请求失败要不要重试

| 失败情形 | 能不能重试 | 配套前提 |
| --- | --- | --- |
| 建连拒绝、连接重置、读 EOF | 可以重试，退避几次 | 确认请求是只读或带幂等键 |
| 502、503、504 网关错误 | 可以重试，限次数 | 间隔递增，避开正在抖动的节点 |
| 短时间超时、对端响应慢 | 谨慎重试，先看超时配置是否合理 | 总超时不能一上来就设得过长 |
| 400、401、403、404、422 | 绝不重试 | 错误在请求自身，重试结果相同 |
| POST/PUT 等写入且无幂等键 | 绝不自动重试 | 先补幂等设计再谈重试 |
| 响应体读到一半才报错 | 不重试，按不确定状态处理 | 落库前先确认服务端是否已受理 |

### 本章要点

- `Client.Timeout` 是兜底总闸，`DialContext` 和 `ResponseHeaderTimeout` 分管建连与等头阶段，默认 client 零超时不能直接用
- `MaxIdleConnsPerHost` 默认值偏小，并发一高复用就失效；配合空闲超时和每主机并发上限调
- 响应体必须 Close 并读完或排空，否则连接回不了池；读取加 `LimitReader` 防超大响应
- 重试只给临时性网络错误和网关错误，业务与鉴权错误、无幂等键的写入一律不重试
- 退避要递增、次数要有上限，重试前先确认失败是临时的，而不是把同一个坏请求再打一遍
