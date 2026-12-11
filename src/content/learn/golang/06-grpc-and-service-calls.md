---
title: gRPC 与服务间调用：proto、拦截器与超时重试
module: 进阶篇
summary: proto 字段兼容规则、HTTP/2 多路复用、拦截器链职责与 deadline 传递，讲清服务间调用边界。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「golang」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

把 gRPC 想成跨部门的标准化传令：先定一份协议（proto）写清每份工单的字段与编号，双方按同一份契约生成各自的代码；传令走 HTTP/2 一条连接上的多路复用通道，比传统 JSON 接口更紧凑、类型更严格。调用方与被调用方都不直接面对对方的内部对象，只对契约上的消息结构负责。

一句话定义：gRPC 基于 protobuf IDL 与 HTTP/2，用代码生成替代手写序列化，支持一元与流式调用；本章讲字段兼容、生成工具、拦截器职责、deadline 传递与重试边界。边界：不讲服务网格治理、多语言序列化细节与压测调优。

### HTTP/2 与 IDL 的分工

HTTP/2 负责传输：一条 TCP 连接上并发多个流，二进制分帧，服务端可主动推送。IDL（.proto）负责契约：定义服务方法、请求与响应消息，字段编号是消息在二进制里的位置标识。序列化格式由 protobuf 编解码完成，和传输层解耦。换用 HTTP/1.1 也能跑 protobuf，但会失去多路复用与流能力；反过来，HTTP/2 本身不规定消息结构，结构仍由 proto 约束。

### proto3 字段编号与兼容规则

字段编号是字段的永久标识，不能复用、不能重排语义。新增字段给新编号，老版本读到不认识的字段会跳过；删除字段要把编号保留为 `reserved`，防止复用导致解析错位。proto3 数值默认 0、字符串默认空串，区分不出"没传"与"传了零"，需要可空语义时用 wrapper 类型。1–15 编号编码占一个字节，频繁出现的字段优先用小编号。

### 代码生成与 buf 简述

`protoc` 是 protobuf 编译器，配合 Go 插件生成 `_pb.go` 消息结构与 gRPC 服务/客户端桩代码。生成产物纳入版本管理或在构建阶段产出，服务端与客户端用同一份 proto 生成，避免手写结构漂移。`buf` 是新一代工具链，用模块管理 proto 依赖，做 lint 与兼容检查（breaking change 检测），替代手工维护 include 路径；小型项目 protoc 直接可用，多团队多仓库时 buf 的依赖与校验更可控。

### 一元与流式调用区别

一元调用是请求-响应一次往返，最常见；服务端流式是一次请求、服务端回推多条消息；客户端流式是客户端分段发送、服务端一次汇总响应；双向流式是双方各自独立地持续发送。流式适合日志推送、消息订阅、大批量分块传输；普通查询用一元即可，不要为了"先进"给简单接口套流。流的生命周期由 context 控制，断开连接后两侧流都要能收尾。

### 拦截器链：日志与鉴权

拦截器在方法执行前后插入横切逻辑，类似 Web 中间件。服务端可做鉴权、日志、panic 恢复；客户端可加身份凭证与跟踪标识。拦截器按链顺序执行，先进入的后退出。鉴权失败直接返回未认证错误，不进业务方法；日志只记方法名、耗时与错误码。

### context 超时、重试与幂等边界

每个调用都应带 context 与 deadline：超时从调用方一路传递到服务端，服务端据此中止长任务，避免连接堆积。`context.WithTimeout` 设定相对时长，`context.WithDeadline` 设定绝对时间点；下游超时后不要再依赖已取消的 context 发二次请求。重试只对幂等操作安全：查询、按主键更新可重试，创建订单、扣款这类非幂等操作盲目重试会产生重复副作用。重试要配退避（指数退避加抖动），限制最大次数，区分可重试错误与永久性错误。

## 二、动手：带超时与日志拦截器的 helloworld 服务端

1. 写 proto 并生成 Go 桩代码：

先定义服务与消息，字段编号稳定后再生成；新增字段用新编号，不改动已有编号语义。

```protobuf
// helloworld.proto
syntax = "proto3";
package helloworld;

service Greeter {
  rpc SayHello (HelloRequest) returns (HelloReply) {}
}
message HelloRequest {
  string name = 1;
}
message HelloReply {
  string message = 1;
}
```

```bash
protoc --go_out=. --go_opt=paths=source_relative \
  --go-grpc_out=. --go-grpc_opt=paths=source_relative \
  helloworld.proto
```

proto 改动要重新生成，避免桩代码与契约脱节。

2. 实现服务端一元方法：

业务方法接收 context 与请求消息，返回响应与错误；先做参数校验再处理逻辑。

```go
type server struct {
  pb.UnimplementedGreeterServer
}

func (s *server) SayHello(ctx context.Context, req *pb.HelloRequest) (*pb.HelloReply, error) {
  if req.GetName() == "" {
    return nil, status.Error(codes.InvalidArgument, "name required")
  }
  return &pb.HelloReply{Message: "hello " + req.GetName()}, nil
}
```

```bash
go run ./server
# 预期：监听 50051；非法参数返回 InvalidArgument
```

长任务定期检查 `ctx.Done()`，连接断开后及时退出释放资源。

3. 接入日志与鉴权拦截器：

拦截器先做鉴权，再记录方法名与耗时；鉴权失败直接返回未认证，不进业务方法。

```go
func authInterceptor(ctx context.Context, method string,
  req, reply interface{}, cc *grpc.ClientConn,
  invoker grpc.UnaryInvoker, opts ...grpc.CallOption) error {
  md, ok := metadata.FromIncomingContext(ctx)
  if !ok || len(md.Get("authorization")) == 0 {
    return status.Error(codes.Unauthenticated, "token missing")
  }
  start := time.Now()
  err := invoker(ctx, method, req, reply, cc, opts...)
  log.Printf("method=%s cost=%s err=%v", method, time.Since(start), err)
  return err
}
```

```bash
grpc.NewServer(grpc.UnaryInterceptor(authInterceptor))
# 预期：无 token 被拒；带 token 记录方法与耗时
```

拦截器链按注册顺序执行；日志只记方法、耗时与错误码。

4. 客户端带 deadline 调用：

客户端用 `context.WithTimeout` 包一层，超时控制覆盖整次往返；下游慢时连接不会一直挂着。

```go
ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
defer cancel()

resp, err := client.SayHello(ctx, &pb.HelloRequest{Name: "wei"})
# 预期：2 秒内返回；超时返回 DeadlineExceeded，服务端任务随之中止
```

```bash
go run ./client
# 预期：正常返回问候；超时看到 DeadlineExceeded
```

超时按下游 P99 留余量；取消的 context 不能再复用。

5. 为幂等查询加退避重试：

只对查询类接口重试，指数退避加抖动，达到最大次数停止；非幂等写操作不进重试循环。

```go
var backoff = time.Second
for attempt := 0; attempt < 3; attempt++ {
  resp, err := client.GetOrder(ctx, &pb.OrderRequest{Id: id})
  if err == nil { return resp, nil }
  if !retriable(err) { return nil, err }
  time.Sleep(backoff + jitter(backoff))
  backoff *= 2
}
```

可重试错误限于连接失败、限流与临时不可用；参数错误、未认证这类永久错误直接返回，不重试。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 新旧版本解析错位或字段串行 | 删除字段编号被复用，或编号语义被改动 | proto 保留 `reserved`，核对字段编号与历史版本 |
| 编译报找不到生成桩 | protoc 未生成，或 Go 包路径不符 | 重跑生成命令，核对 `--go_opt` 与目录结构 |
| 调用长时间挂起不返回 | 未传 deadline，服务端长任务不退出 | 客户端 context 超时，服务端检查 `ctx.Done()` |
| 无 token 请求进到业务方法 | 鉴权拦截器未注册或顺序靠后 | 检查 `UnaryInterceptor` 注册，拦截器先鉴权再 invoker |
| 限流/断连被反复重试打成雪崩 | 非幂等接口重试，或无退避无次数上限 | 区分可重试错误，加指数退避、抖动与最大次数 |
| 流式接口收不到后续消息 | 流未正确收尾，或 context 被提前取消 | 两侧流处理与 ctx 生命周期，断开后是否释放资源 |
| 字段区分不出空值与默认零 | 用了标量类型表达可空语义 | 需要可空时换 wrapper 类型，核对 proto3 默认值规则 |

## 四、五个坑

1. **复用已删除字段的编号**
   现象：老版本读出错位数据，消息内容对不上。
   原因：删字段后编号被新字段占用，二进制位置语义改变。
   怎么避免：删除字段用 `reserved` 保留编号，新字段一律取新编号。

2. **给非幂等写操作配自动重试**
   现象：超时后重试导致订单重复、扣款重复。
   原因：把所有错误都当作可重试，没有区分操作是否幂等。
   怎么避免：只有查询与按主键更新进重试，写操作靠业务幂等键保护。

3. **不传 deadline，靠连接自然断开**
   现象：下游变慢，上游连接与 goroutine 堆积，逐步拖垮自己。
   原因：调用没有超时边界，服务端长任务不感知取消。
   怎么避免：每次调用带 context 与超时，服务端定期检查 `ctx.Done()`。

4. **在拦截器里打印完整请求体**
   现象：日志被敏感信息撑大，排查时反而看不清关键错误。
   原因：横切逻辑混入业务内容，且没有做字段裁剪。
   怎么避免：拦截器只记方法名、耗时与错误码，敏感字段不落地。

5. **简单查询套流式调用**
   现象：接口复杂度上升，流生命周期管理出问题，收益有限。
   原因：为了技术偏好给一元场景硬套流。
   怎么避免：按推送、订阅、分块传输等真实需要选流模式，普通查询用一元。

## 五、检查清单

```text
[ ] proto 字段编号稳定，新增用新编号，删除字段保留 reserved
[ ] protoc 或 buf 生成桩代码纳入构建，服务端客户端共用同一份契约
[ ] 说清单一元、服务端流、客户端流、双向流的适用场景
[ ] 服务端/客户端拦截器职责清晰，鉴权失败不进业务方法
[ ] 拦截器日志只记方法、耗时与错误码，不打印完整请求体
[ ] 每次调用都带 context 与 deadline，超时按下游 P99 留余量
[ ] 服务端长任务检查 ctx.Done()，连接断开后及时释放资源
[ ] 重试只覆盖幂等操作，区分可重试与永久性错误
[ ] 重试配指数退避、抖动与最大次数，避免限流打成雪崩
[ ] 可空语义用 wrapper 类型，清楚 proto3 标量默认值规则
```
