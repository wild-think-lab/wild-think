---
title: gRPC 与服务间调用：proto、拦截器与超时重试
module: 进阶篇
summary: proto 字段兼容规则、HTTP/2 多路复用、拦截器链职责与 deadline 传递，讲清服务间调用边界。
minutes: 55
---

## 一、先弄懂它是什么

**gRPC 不是"另一套 HTTP 框架"，而是把方法调用编进 HTTP/2 帧里做远程过程调用。** 客户端像调本地函数一样调服务端方法，底层走单条 HTTP/2 连接上的多路复用流；序列化默认用 protobuf，契约写在 `.proto` 文件里，由代码生成器产出双方接口。

### proto3 的字段号与兼容演进

```
message Greeting {
    string name    = 1;   // 字段号 1
    int32  age     = 2;   // 字段号 2
}
```

- 字段号是线上协议的身份，不是数组下标：**发布后不要改字段号，也不要把号复用给新字段**。
- 新增字段给一个没用过的号，旧版本读到未知字段会忽略，向前兼容。
- 删除字段要"预留"它的号（`reserved`），防止后人误用同一编号造成语义错位。
- 类型尽量只做向后兼容的变化；缩小数值范围、改字符串为数值这类改动会让老数据解读错误。

### HTTP/2 多路复用与四种调用形态

```
单条 TCP / HTTP2 连接
 ├─ stream 1  unary：一次请求一次响应
 ├─ stream 2  server-stream：请求一次，服务端推多条
 ├─ stream 3  client-stream：客户端分多条发，最后一条收响应
 └─ stream 4  bidi：双向轮流发，全双工
```

| 形态 | 流向 | 典型场景 |
| --- | --- | --- |
| unary | 请求 1 条，响应 1 条 | 普通查询、下单 |
| server-stream | 客户端 1 条，服务端多条 | 日志流、进度推送 |
| client-stream | 客户端多条，服务端 1 条 | 批量上传、聚合上报 |
| bidi | 双向同时多条 | 实时会话、长连接协同 |

**判据一**：多路复用共享一条连接，单流阻塞不会卡住别的流，但慢流堆积会吃满连接与服务端 goroutine；不能用"多开 TCP 连接"的老思路评估容量。

### 拦截器链的职责划分

```
请求 → 超时拦截器 → 日志拦截器 → trace 拦截器 → 业务 handler
响应 ←───────────────────────────────────────────────────
```

| 拦截器 | 管什么 | 不该做什么 |
| --- | --- | --- |
| 超时 / deadline | 统一控制上游等待上限 | 自己在里面写业务判断 |
| 日志 | 记录方法、耗时、错误码 | 打全量请求体与敏感字段 |
| trace | 透传 span 上下文，串联调用链 | 重复采样或改业务数据 |
| 鉴权 | 校验凭证与权限 | 吞掉错误码换成普通成功 |

**判据二**：拦截器是包装 `handler` 的函数，链顺序决定日志包住不包得住超时错误；先加超时拦截器，外层才看得到超时导致的中止。

### deadline 必须沿调用链传递

客户端设的 deadline 会写进请求元数据带到服务端；服务端把同一个 `ctx` 继续传给下游数据库、下游 RPC。任意一层超时，整条链按剩余时间中止。**判据三**：服务端不许无视上游 deadline 自己长跑——上游已经断开，服务端再耗资源跑完整段任务是纯浪费。

### 重试的幂等前提与退避

重试只对**幂等**操作安全：读、按条件更新可以重试；扣款、下单这类重复执行会产生副作用的写操作，重试必须带上幂等键，或者只在明确可重放的错误上重试。退避要间隔递增并加随机抖动，避免下游恢复瞬间所有客户端同时打回来。

### 错误表示：status 与 codes

grpc-go 用 `status.Errorf(codes.xxx, "...")` 构造错误，配合 `status.FromError` 取回码；常见码如 `DeadlineExceeded`、`Unavailable`、`AlreadyExists`、`PermissionDenied`。错误要带可定位的消息，业务分支判断用码而不是匹配错误文案。

## 二、动手：带超时与日志拦截器的 helloworld 服务端

示意：以下代码依赖由 `protoc` + `protoc-gen-go` + `protoc-gen-go-grpc` 从 `greeting.proto`（`Greeter.SayHello`，请求 `HelloReq{name}`，响应 `HelloResp{message}`）生成的 `pb` 包；本示例只展示拦截器与调用写法，不含生成步骤，本地跑通需要先生成代码。

```go
// server.go（示意：import 路径替换为你生成的 pb 包）
package main

import (
	"context"
	"log"
	"net"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	pb "lab/greeting"
)

// 日志 + 超时拦截器：先记开始时间，再交给下游
func loggingTimeoutInterceptor(
	ctx context.Context,
	req any,
	info *grpc.UnaryServerInfo,
	handler grpc.UnaryHandler,
) (any, error) {
	start := time.Now()
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()

	resp, err := handler(ctx, req)
	log.Printf("method=%s elapsed=%s err=%v", info.FullMethod, time.Since(start), err)
	return resp, err
}

type greeterServer struct {
	pb.UnimplementedGreeterServer
}

func (s *greeterServer) SayHello(ctx context.Context, req *pb.HelloReq) (*pb.HelloResp, error) {
	select {
	case <-ctx.Done():
		return nil, status.Error(codes.DeadlineExceeded, "context done before reply")
	case <-time.After(500 * time.Millisecond):
		return &pb.HelloResp{Message: "hello " + req.Name}, nil
	}
}

func main() {
	lis, err := net.Listen("tcp", "192.0.2.20:50051")
	if err != nil {
		log.Fatal(err)
	}
	srv := grpc.NewServer(
		grpc.UnaryInterceptor(loggingTimeoutInterceptor),
	)
	pb.RegisterGreeterServer(srv, &greeterServer{})
	log.Println("server listening on 192.0.2.20:50051")
	if err := srv.Serve(lis); err != nil {
		log.Fatal(err)
	}
}
```

```go
// client.go（示意：调用时带一个很短的 deadline，观察 DeadlineExceeded）
package main

import (
	"context"
	"log"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/status"

	pb "lab/greeting"
)

func main() {
	conn, err := grpc.Dial("192.0.2.20:50051",
		grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		log.Fatal(err)
	}
	defer conn.Close()
	cli := pb.NewGreeterClient(conn)

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()

	resp, err := cli.SayHello(ctx, &pb.HelloReq{Name: "lab"})
	if err != nil {
		if status.Code(err) == codes.DeadlineExceeded {
			log.Println("到达 deadline，错误码 DeadlineExceeded")
		}
		log.Fatalf("call failed: %v", err)
	}
	log.Println(resp.Message)
}
```

```bash
# 生成代码（示意，工具版本以官方文档为准）
# protoc --go_out=. --go-grpc_out=. greeting.proto
go mod init lab
go get google.golang.org/grpc
go run server.go
go run client.go
```

**观察点**：客户端只给了 100 毫秒，服务端处理要 500 毫秒；盯返回错误的码是否为 `DeadlineExceeded`，同时看服务端日志里 `elapsed` 是否被截断到接近上游 deadline，而不是跑满 3 秒的服务端上限。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 调用稳定返回 `DeadlineExceeded` | 上游 deadline 太短，或下游确实慢 | 调用链各层剩余时间与下游耗时分布 |
| 改了 `.proto` 后旧客户端解析错乱 | 复用或改了已有字段号 | 字段号是否保留、新增字段是否取新号 |
| 服务端 goroutine 随流量持续上涨 | 长流未结束或 deadline 没传进 handler | ctx 是否透传到流处理与下游调用 |
| 日志里只有方法名，看不到耗时 | 日志拦截器在超时拦截器内层 | 拦截器挂载顺序，外层包得住下游 |
| `Unavailable` 后盲目重试把下游打瘫 | 非幂等写也重试，且无退避抖动 | 操作幂等性、重试码范围与退避策略 |
| 错误文案改了之后判断分支全失效 | 用字符串匹配错误而不是匹配码 | 是否改用 `status.Code` / `errors.Is` |
| 一条连接上偶发流卡住拖慢其他流 | 共享连接被慢流占满，未做流控 | 单流处理耗时、连接数与 goroutine 数 |

## 四、五个坑

1. **proto 演进复用字段号**：新老数据按错误字段解读，静默出错，排查成本极高；删除字段必须 `reserved`。
2. **服务端忽略上游 ctx 长跑**：上游断开后任务还在跑，占连接、占 CPU，却没人收响应。
3. **对非幂等写直接重试**：重复扣款、重复下单；重试前先确认幂等键与可重放错误范围。
4. **拦截器里打敏感请求体**：姓名、凭证、手机号进日志，造成泄露；日志只记方法、耗时、码与必要标识。
5. **把 gRPC 当普通 HTTP 接口限流**：按连接数而非流与 goroutine 数评估容量，多路复用时模型完全不同。

## 五、检查清单

```text
[ ] proto 字段号发布后不变更，删除字段做 reserved，新增字段取未占用编号
[ ] 所有出站调用带明确 deadline，ctx 沿服务端向数据库与下游 RPC 透传
[ ] 拦截器链分层清晰：超时、日志、trace、鉴权各司其职，顺序可解释
[ ] 重试仅限幂等操作，带递增退避与随机抖动，限定可重试的错误码
[ ] 对外错误用 status code 表达，判断分支匹配码而非匹配错误文案
[ ] 服务端不保留全量请求体日志，敏感字段在日志与追踪里脱敏
[ ] 上线前压测观察单流耗时、连接数与 goroutine 数，确认流控余量
```
