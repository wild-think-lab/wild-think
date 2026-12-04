---
title: gRPC 速查
summary: grpcurl 调试与代码生成，错误码对照与重试判据，消息大小超时与保活参数，反代配置与连接复用五个坑。
group: 中间件与服务
order: 1
tags: [gRPC, 服务, 调试]
---

### 生成代码

proto 是服务契约，`protoc` 配合 Go 插件生成桩代码；需要 HTTP 网关时再生成 grpc-gateway 代码。

```bash
protoc --go_out=. --go_opt=paths=source_relative \
       --go-grpc_out=. --go-grpc_opt=paths=source_relative \
       order.proto

# 带 grpc-gateway
protoc --grpc-gateway_out=. --grpc-gateway_opt=paths=source_relative order.proto
```

`--go_out` 生成消息结构，`--go-grpc_out` 生成服务端与客户端桩；`paths=source_relative` 让输出路径与 proto 相对对应。改 proto 后重新生成，保持契约与代码一致。插件版本要与 protoc、Go 版本匹配，生成报错先核对工具链版本。

### grpcurl 调试

不写客户端就能用 grpcurl 列服务、看结构、调接口，是联调首选工具。明文服务加 `-plaintext`，TLS 服务给证书与域名。

```bash
grpcurl -plaintext localhost:9090 list
grpcurl -plaintext localhost:9090 list order.v1.OrderService
grpcurl -plaintext localhost:9090 describe order.v1.CreateOrderRequest
grpcurl -plaintext -d '{"user_id":"u1"}' localhost:9090 order.v1.OrderService/CreateOrder

# 带 metadata（认证）
grpcurl -H 'authorization: Bearer xxx' -d @ localhost:9090 order.v1.OrderService/GetOrder <<'JSON'
{"order_id":"o1"}
JSON

# TLS
grpcurl -cacert ca.pem -servername example.com example.com:443 list
```

`list` 看服务名，`describe` 看请求消息字段，`-d` 传 JSON 请求体。服务反射（reflection）开启后 grpcurl 才能列出方法；没开反射需用 proto 文件描述符。metadata 用 `-H` 逐头传，认证、租户信息都走这里。

### 错误码对照

gRPC 状态码区分客户端错误、服务端错误与可重试错误，排障先按码归类，再决定是否重试。

| 错误码 | 含义 | 重试判据 |
| --- | --- | --- |
| `OK` | 成功 | 不适用 |
| `InvalidArgument` | 参数错 | 客户端问题，不要重试 |
| `NotFound` | 资源不存在 | 不重试，核对 ID |
| `PermissionDenied` | 无权限/未认证 | 不重试，查鉴权凭证 |
| `ResourceExhausted` | 限流/配额/消息过大 | 退避后可有限重试 |
| `Unavailable` | 依赖不可用 | 可重试，注意幂等 |
| `DeadlineExceeded` | 超时 | 可重试，先查慢在哪 |
| `Internal` | 服务端 bug | 不盲目重试，查服务端日志 |

重试只对 `Unavailable`、`DeadlineExceeded`、限流类有限度进行；参数、权限、不存在类错误重试无意义。重试接口必须幂等，否则重试会产生重复写入。错误码到 HTTP 状态码的映射由网关完成，排查时两边对照看。

### 服务端关键参数

服务端配置消息上限与保活策略，避免大包撑爆、空闲连接被中间设备清掉。

```go
grpc.NewServer(
  grpc.MaxRecvMsgSize(16<<20),
  grpc.KeepaliveParams(keepalive.ServerParameters{
    MaxConnectionIdle: 5*time.Minute,
    Time: 30*time.Second,
    Timeout: 10*time.Second,
  }),
)
```

`MaxRecvMsgSize` 限制单条接收消息大小，默认较小；超出报 `ResourceExhausted`。保活参数：`Time` 是探活间隔，`Timeout` 是探活等待超时，`MaxConnectionIdle` 空闲连接回收时间。服务端还要配连接数与流控上限，具体可选项以所用 gRPC 版本文档为准。

### 客户端关键参数

客户端设消息上限与保活，复用连接，避免每次请求新建连接。

```go
grpc.WithDefaultCallOptions(grpc.MaxCallRecvMsgSize(16<<20))
grpc.WithKeepaliveParams(keepalive.ClientParameters{
  Time: 30*time.Second, Timeout: 10*time.Second, PermitWithoutStream: true,
})
```

`PermitWithoutStream` 允许无活动流时也发保活心跳；是否开启要看服务端与中间设备策略。客户端连接应长驻复用，不要每请求 Dial。超时在每次调用上设置，不能只靠服务端默认值。保活参数要与服务端、负载均衡器、网关的超时对齐，一端比另一端短会出现空闲断连。

### Nginx 反代 gRPC

gRPC 走 HTTP/2 流式，反代要用 `grpc_pass` 而不是普通 `proxy_pass`，并配读写超时。

```nginx
location / {
  grpc_pass grpc://backend:9090;
  grpc_read_timeout 60s;
  grpc_send_timeout 60s;
}
```

用 `proxy_pass` 转发 gRPC 会因 HTTP/2 与协议处理不对报 h2 错误。网关要支持 HTTP/2 透传；长连接被 LB 空闲回收时，客户端保活要比 LB 超时更短。流式接口的超时按流生命周期设置，不能按普通请求短超时截断。

### 常用组合与判据

```bash
# ① 联调新接口：先列服务、看请求结构，再发请求
grpcurl -plaintext localhost:9090 list
grpcurl -plaintext localhost:9090 describe order.v1.CreateOrderRequest

# ② 认证接口：带 metadata 调用
grpcurl -H 'authorization: Bearer xxx' -d '{"order_id":"o1"}' localhost:9090 order.v1.OrderService/GetOrder

# ③ 排查消息过大：核对消息上限与实际报文大小
# ④ 排查空闲断连：对齐客户端、服务端、网关保活与超时
```

| 现象 | 首查 | 结论方向 |
| --- | --- | --- |
| `ResourceExhausted` | 消息大小上限 | 默认 4MB，调大接收上限或拆分报文 |
| `Unavailable` 且单 Pod 有流量 | 负载均衡与长连接 | gRPC 长连接不随请求散开，需连接池/负载策略 |
| `DeadlineExceeded` | 客户端超时与服务端耗时 | 超时太短或服务端慢，两头都看 |
| 503 且 nginx 报 h2 错 | 反代指令 | 用了 proxy_pass，应改 grpc_pass |
| 空闲断开 | keepalive 与中间设备超时 | 保活间隔对齐 LB 空闲回收时间 |

### 五个坑

1. **每次请求都 Dial**：反复新建连接造成连接风暴与握手开销；应复用长连接，连接池按下游规模配置。
2. **不设调用超时**：下游慢会让调用方 goroutine 堆积；每次调用带 deadline，配合服务端超时兜底。
3. **缺 recovery 拦截器**：服务端 handler panic 未被拦截会拖垮进程；服务端注册 panic recovery 拦截器。
4. **明文凭证上生产**：token、密钥走 metadata 时不要打印到日志；生产必须 TLS，证书与密钥按秘钥管理。
5. **大响应不分页**：一次性返回全量列表撑爆消息上限与内存；列表接口分页或流式返回，消息大小按实际报文评估上限。
