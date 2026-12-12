---
title: gRPC 与服务间调用：proto、拦截器与超时重试（手把手）
module: 核心篇
summary: 从"HTTP+JSON 够了为什么还要 gRPC"讲起，先讲清 proto 与四种调用模式，再动手写 proto、生成代码、起服务端与客户端跑通一元与流式调用，然后加拦截器（日志、请求 ID、鉴权）、超时与重试、错误码映射，最后用 grpcurl 与压测验证。
minutes: 135
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`（Go 与 protoc 都要手动装），Rocky 用 `dnf install golang protobuf-compiler`，Ubuntu 用 `apt install golang-go protobuf-compiler`；**`protoc` 版本低于 3.20 时 `protoc-gen-go` 行为不同**，建议直接下官方 release。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| Go | 1.21+ | |
| `protoc` | 3.20+ | 生成代码 |
| `protoc-gen-go` / `protoc-gen-go-grpc` | 最新 | 插件 |
| `grpcurl` | 可选 | 命令行调试 |
| 端口 | 50051 | 默认 |

```bash
go version
protoc --version 2>/dev/null || echo "未装 protoc"
# 预期：go1.21+；protoc 版本或提示
```

### 第 0 步：装工具

```bash
# protoc（官方二进制，最稳）
PB_VER=25.1
curl -fLO https://github.com/protocolbuffers/protobuf/releases/download/v${PB_VER}/protoc-${PB_VER}-linux-x86_64.zip
sudo apt install -y unzip 2>/dev/null || sudo dnf install -y unzip
sudo unzip -o protoc-${PB_VER}-linux-x86_64.zip -d /usr/local
protoc --version
# 预期：libprotoc 25.1

# Go 插件
go install google.golang.org/protobuf/cmd/protoc-gen-go@latest
go install google.golang.org/grpc/cmd/protoc-gen-go-grpc@latest
export PATH="$PATH:$(go env GOPATH)/bin"
which protoc-gen-go protoc-gen-go-grpc
# 预期：两个路径
```

**`protoc-gen-go: program not found`**：`$(go env GOPATH)/bin` 不在 PATH，或 `go install` 拉不到（配 GOPROXY）。

## 一、先弄懂：gRPC 的三层与四种模式

### gRPC 与 REST 的差别

| 维度 | REST/JSON | gRPC |
| --- | --- | --- |
| 协议 | HTTP/1.1 或 2 | 必须 HTTP/2 |
| 载荷 | JSON 文本 | Protobuf 二进制 |
| 契约 | OpenAPI（可选） | `.proto`（强约束） |
| 代码生成 | 可选 | 必选 |
| 流式 | 需 SSE/WebSocket | 原生四种模式 |
| 浏览器 | 直接支持 | 需要 grpc-web 代理 |

### 四种调用模式

| 模式 | 形状 | 场景 |
| --- | --- | --- |
| Unary | 1 请求 → 1 响应 | 大多数接口 |
| Server streaming | 1 请求 → N 响应 | 拉列表、日志流 |
| Client streaming | N 请求 → 1 响应 | 上传、聚合 |
| Bidirectional | N ↔ N | 实时双向 |

### proto 的三类字段编号规则

| 区间 | 用途 |
| --- | --- |
| 1–15 | 高频字段（编码只占 1 字节） |
| 16–2047 | 一般字段 |
| 19000–19999 | 保留，不能用 |

**编号一旦发布就不能改**（改了就破坏兼容），删除字段要用 `reserved`。

## 二、动手 A：从 proto 到能跑的服务

### 第 1 步：写 proto

```bash
mkdir -p ~/go-lab/grpc/proto ~/go-lab/grpc/server ~/go-lab/grpc/client
cd ~/go-lab/grpc && go mod init example.com/grpcdemo

cat > proto/user.proto <<'EOF'
syntax = "proto3";

package user.v1;

option go_package = "example.com/grpcdemo/gen/userv1;userv1";

message GetUserRequest {
  int64 id = 1;
}

message User {
  int64 id = 1;
  string name = 2;
  int32 age = 3;
}

message GetUserResponse {
  User user = 1;
}

message ListUsersRequest {
  int32 page_size = 1;
}

service UserService {
  rpc GetUser(GetUserRequest) returns (GetUserResponse);
  rpc ListUsers(ListUsersRequest) returns (stream User);
}
EOF
```

### 第 2 步：生成代码

```bash
mkdir -p gen
protoc --proto_path=proto \
  --go_out=gen --go_opt=paths=source_relative \
  --go-grpc_out=gen --go-grpc_opt=paths=source_relative \
  proto/user.proto

find gen -name "*.go" | sort
# 预期：gen/user.pb.go 与 gen/user_grpc.pb.go

# 让 import 路径匹配 go_package
sed -i 's|example.com/grpcdemo/gen/userv1;userv1|example.com/grpcdemo/gen|' proto/user.proto
grep go_package proto/user.proto
```

**生成的包路径要和 `go.mod` 模块名对得上**：否则 `import` 报错。

### 第 3 步：服务端

```bash
cat > server/main.go <<'EOF'
package main

import (
	"context"
	"fmt"
	"log"
	"net"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	pb "example.com/grpcdemo/gen"
)

type server struct {
	pb.UnimplementedUserServiceServer
	users map[int64]*pb.User
}

func newServer() *server {
	return &server{users: map[int64]*pb.User{
		1: {Id: 1, Name: "水冰月", Age: 20},
		2: {Id: 2, Name: "水野亚美", Age: 21},
		3: {Id: 3, Name: "火野丽", Age: 19},
	}}
}

func (s *server) GetUser(ctx context.Context, req *pb.GetUserRequest) (*pb.GetUserResponse, error) {
	if req.GetId() <= 0 {
		return nil, status.Error(codes.InvalidArgument, "id 必须为正")
	}
	u, ok := s.users[req.GetId()]
	if !ok {
		return nil, status.Errorf(codes.NotFound, "user %d 不存在", req.GetId())
	}
	return &pb.GetUserResponse{User: u}, nil
}

func (s *server) ListUsers(req *pb.ListUsersRequest, stream pb.UserService_ListUsersServer) error {
	n := req.GetPageSize()
	if n <= 0 || n > 10 {
		n = 10
	}
	var sent int32
	for _, u := range s.users {
		if sent >= n {
			break
		}
		if err := stream.Send(u); err != nil {
			return err
		}
		sent++
	}
	return nil
}

func main() {
	lis, err := net.Listen("tcp", ":50051")
	if err != nil {
		log.Fatalf("listen: %v", err)
	}
	gs := grpc.NewServer()
	pb.RegisterUserServiceServer(gs, newServer())
	fmt.Println("grpc server on :50051")
	log.Fatal(gs.Serve(lis))
}
EOF

go mod tidy 2>&1 | tail -3
go run ./server &
sleep 3
# 预期：grpc server on :50051
```

### 第 4 步：客户端（一元 + 流式）

```bash
cat > client/main.go <<'EOF'
package main

import (
	"context"
	"fmt"
	"io"
	"log"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/status"

	pb "example.com/grpcdemo/gen"
)

func main() {
	conn, err := grpc.NewClient("127.0.0.1:50051",
		grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		log.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	c := pb.NewUserServiceClient(conn)

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	resp, err := c.GetUser(ctx, &pb.GetUserRequest{Id: 1})
	if err != nil {
		st, _ := status.FromError(err)
		fmt.Printf("GetUser 失败: code=%v msg=%v\n", st.Code(), st.Message())
	} else {
		fmt.Printf("GetUser: %s %d\n", resp.User.Name, resp.User.Age)
	}

	_, err = c.GetUser(ctx, &pb.GetUserRequest{Id: 99})
	if err != nil {
		st, _ := status.FromError(err)
		fmt.Printf("缺省用户: code=%v msg=%v\n", st.Code(), st.Message())
	}

	stream, err := c.ListUsers(ctx, &pb.ListUsersRequest{PageSize: 5})
	if err != nil {
		log.Fatal(err)
	}
	for {
		u, err := stream.Recv()
		if err == io.EOF {
			break
		}
		if err != nil {
			log.Fatalf("recv: %v", err)
		}
		fmt.Printf("stream: %d %s %d\n", u.Id, u.Name, u.Age)
	}
}
EOF

go run ./client
# 预期：GetUser: 水冰月 20 / 缺省用户: code=NotFound msg=user 99 不存在 / 若干 stream 行
```

**注意 `grpc.NewClient`**（1.63+ 推荐）；老版本用 `grpc.DialContext`。

## 三、动手 B：拦截器、请求 ID、鉴权

### 第 1 步：服务端拦截器（日志 + 请求 ID + 恢复）

```bash
cat > server/interceptor.go <<'EOF'
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"log"
	"runtime/debug"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

type ctxKey string

const ridKey ctxKey = "rid"

func ridFrom(ctx context.Context) string {
	if v, ok := ctx.Value(ridKey).(string); ok {
		return v
	}
	return ""
}

func unaryLog() grpc.UnaryServerInterceptor {
	return func(ctx context.Context, req any, info *grpc.UnaryServerInfo, h grpc.UnaryHandler) (any, error) {
		start := time.Now()
		resp, err := h(ctx, req)
		code := status.Code(err)
		log.Printf("rid=%s method=%s code=%v cost=%v",
			ridFrom(ctx), info.FullMethod, code, time.Since(start).Round(time.Microsecond))
		return resp, err
	}
}

func unaryRID() grpc.UnaryServerInterceptor {
	return func(ctx context.Context, req any, info *grpc.UnaryServerInfo, h grpc.UnaryHandler) (any, error) {
		rid := ""
		if md, ok := metadata.FromIncomingContext(ctx); ok {
			if v := md.Get("x-request-id"); len(v) > 0 {
				rid = v[0]
			}
		}
		if rid == "" {
			b := make([]byte, 6)
			_, _ = rand.Read(b)
			rid = hex.EncodeToString(b)
		}
		return h(context.WithValue(ctx, ridKey, rid), req)
	}
}

func unaryRecover() grpc.UnaryServerInterceptor {
	return func(ctx context.Context, req any, info *grpc.UnaryServerInfo, h grpc.UnaryHandler) (resp any, err error) {
		defer func() {
			if r := recover(); r != nil {
				log.Printf("panic in %s: %v\n%s", info.FullMethod, r, debug.Stack())
				err = status.Error(codes.Internal, "服务内部错误")
			}
		}()
		return h(ctx, req)
	}
}

func unaryAuth() grpc.UnaryServerInterceptor {
	return func(ctx context.Context, req any, info *grpc.UnaryServerInfo, h grpc.UnaryHandler) (any, error) {
		md, ok := metadata.FromIncomingContext(ctx)
		if !ok {
			return nil, status.Error(codes.Unauthenticated, "缺少 metadata")
		}
		token := ""
		if v := md.Get("authorization"); len(v) > 0 {
			token = v[0]
		}
		if token != "Bearer demo-token" {
			return nil, status.Error(codes.Unauthenticated, "token 无效")
		}
		return h(ctx, req)
	}
}
EOF

# 在 server/main.go 的 grpc.NewServer() 处接入拦截器
sed -i 's|gs := grpc.NewServer()|gs := grpc.NewServer(grpc.ChainUnaryInterceptor(unaryRecover(), unaryRID(), unaryLog()))|' server/main.go
grep -n "NewServer" server/main.go
go build ./... && echo "编译通过"
```

**先不加 auth**：让客户端先跑通，再加鉴权，避免"两个变量一起变"。

### 第 2 步：客户端带上 metadata

```bash
cat > client/meta.go <<'EOF'
package main

import (
	"context"

	"google.golang.org/grpc/metadata"
)

func withToken(ctx context.Context, token string) context.Context {
	return metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+token)
}

func withRID(ctx context.Context, rid string) context.Context {
	return metadata.AppendToOutgoingContext(ctx, "x-request-id", rid)
}
EOF

# 修改 client/main.go 的 ctx 使用
sed -i 's|ctx, cancel := context.WithTimeout(context.Background(), 2\*time.Second)|ctx, cancel := context.WithTimeout(withRID(context.Background(), "req-demo-1"), 2*time.Second)|' client/main.go
grep -n "withRID" client/main.go
# 预期：能看到修改后的行
```

### 第 3 步：打开鉴权并验证拒绝

```bash
# 打开 auth（把 auth 加进链）
sed -i 's|grpc.ChainUnaryInterceptor(unaryRecover(), unaryRID(), unaryLog())|grpc.ChainUnaryInterceptor(unaryRecover(), unaryRID(), unaryLog(), unaryAuth())|' server/main.go
pkill -f "go-build.*server" 2>/dev/null; pkill -f "/server$" 2>/dev/null
go run ./server &
sleep 3

go run ./client 2>&1 | head -4
# 预期：GetUser 失败: code=Unauthenticated msg=token 无效
```

```bash
# 客户端加 token 后再跑
sed -i 's|ctx, cancel := context.WithTimeout(withRID(context.Background(), "req-demo-1"), 2\*time.Second)|ctx, cancel := context.WithTimeout(withToken(withRID(context.Background(), "req-demo-1"), "demo-token"), 2*time.Second)|' client/main.go
go run ./client 2>&1 | head -4
# 预期：GetUser: 水冰月 20
```

**拦截器顺序**：`ChainUnaryInterceptor` 按书写顺序，外层先执行；recover 必须最外。

## 四、动手 C：超时、重试、错误码与调试

### 第 1 步：客户端超时与重试

```bash
cat > client/retry.go <<'EOF'
package main

import (
	"context"
	"time"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func retryable(err error) bool {
	switch status.Code(err) {
	case codes.Unavailable, codes.ResourceExhausted, codes.Aborted, codes.DeadlineExceeded:
		return true
	}
	return false
}

func withRetry(ctx context.Context, attempts int, fn func(context.Context) error) error {
	var last error
	for i := 0; i < attempts; i++ {
		if err := fn(ctx); err != nil {
			last = err
			if !retryable(err) {
				return err
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(1<<i) * 100 * time.Millisecond):
			}
			continue
		}
		return nil
	}
	return last
}
EOF
go build ./... && echo "编译通过"
# 预期：编译通过
```

**gRPC 官方也支持声明式重试**（service config），但手写更可控、更好观测。

### 第 2 步：错误码映射到 HTTP

```bash
cat > client/codemap.go <<'EOF'
package main

import (
	"net/http"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func grpcToHTTP(err error) int {
	switch status.Code(err) {
	case codes.OK:
		return http.StatusOK
	case codes.InvalidArgument, codes.FailedPrecondition:
		return http.StatusBadRequest
	case codes.Unauthenticated:
		return http.StatusUnauthorized
	case codes.PermissionDenied:
		return http.StatusForbidden
	case codes.NotFound:
		return http.StatusNotFound
	case codes.AlreadyExists, codes.Aborted:
		return http.StatusConflict
	case codes.ResourceExhausted:
		return http.StatusTooManyRequests
	case codes.Unavailable:
		return http.StatusServiceUnavailable
	case codes.DeadlineExceeded:
		return http.StatusGatewayTimeout
	default:
		return http.StatusInternalServerError
	}
}
EOF
go build ./... && echo ok
# 预期：ok
```

**网关层一定要做这个映射**：否则前端只看到 500。

### 第 3 步：用 grpcurl 手工调

```bash
# 装 grpcurl
go install github.com/fullstorydev/grpcurl/cmd/grpcurl@latest 2>/dev/null
export PATH="$PATH:$(go env GOPATH)/bin"

# 有反射才能用 grpcurl 不带 proto（本章未开反射，直接给 proto）
grpcurl -plaintext \
  -H 'authorization: Bearer demo-token' \
  -import-path proto -proto user.proto \
  -d '{"id":1}' \
  127.0.0.1:50051 user.v1.UserService/GetUser
# 预期：{"user": {"id": "1", "name": "水冰月", "age": 20}}
```

**报 `server does not support the reflection API`**：需在 server 加 `reflection.Register(gs)`；或者像上面一样显式给 proto。

### 第 4 步：压测与指标

```bash
cat > client/bench.go <<'EOF'
package main

import (
	"context"
	"fmt"
	"sync"
	"time"

	pb "example.com/grpcdemo/gen"
)

func bench(c pb.UserServiceClient, n, conc int) {
	var wg sync.WaitGroup
	sem := make(chan struct{}, conc)
	start := time.Now()
	errs := 0
	var mu sync.Mutex

	for i := 0; i < n; i++ {
		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			if _, err := c.GetUser(ctx, &pb.GetUserRequest{Id: 1}); err != nil {
				mu.Lock()
				errs++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	el := time.Since(start)
	fmt.Printf("请求=%d 并发=%d 耗时=%v QPS=%.0f 错误=%d\n",
		n, conc, el.Round(time.Millisecond), float64(n)/el.Seconds(), errs)
}
EOF
# 在 client/main.go 末尾按需调用 bench(c, 500, 20)
go vet ./... && echo "静态检查通过"
# 预期：静态检查通过
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `protoc-gen-go: program not found` | PATH/GOPROXY | `which`、`go env GOPATH` |
| `import ... gen` 找不到 | go_package 与模块名不符 | `grep go_package` |
| `connection refused` | 服务端没起/端口错 | `ss -lntp \| grep 50051` |
| `Unimplemented` | 没注册或 proto 不匹配 | `Register...Server` |
| `Unauthenticated` | metadata 缺/错 | 客户端 `AppendToOutgoingContext` |
| `DeadlineExceeded` | 超时太短/服务慢 | 提高超时 + 看服务端耗时 |
| 流式卡住 | 忘记 `Recv` 到 EOF | 循环直到 `io.EOF` |
| grpcurl 报无反射 | 没注册 reflection | `reflection.Register(gs)` |

## 六、五个坑

1. **改 proto 字段编号**
   现象：老客户端解析错乱。
   怎么避免：只加不改，删字段用 `reserved`。

2. **不加 recover 拦截器**
   现象：一个 panic 让整个服务端退出。
   怎么避免：最外层 recover。

3. **客户端不设超时**
   现象：慢调用堆积、连接耗尽。
   怎么避免：每个调用都有 `WithTimeout`。

4. **把业务错误都返回 Unknown**
   现象：上层无法区分。
   怎么避免：用 `codes.*` 语义化 + 网关映射。

5. **误以为浏览器能直连 gRPC**
   现象：前端调不通。
   怎么避免：用 grpc-web + 代理，或加 REST 网关。

## 七、本章要点与练习

**要点**

- `.proto` 是契约，字段编号不可改；
- 四种模式按需选，流式要循环 `Recv` 到 `io.EOF`；
- 拦截器链：recover → RID → log → auth；
- 超时必设，重试只针对可重试码；
- 错误码要语义化并映射到 HTTP。

**练习**

1. 写 proto 并生成代码，跑通 `GetUser`。
2. 实现 `ListUsers` 服务端流，客户端收到 3 条后退出。
3. 加日志拦截器，确认服务端打印 rid 与耗时。
4. 打开 auth 拦截器，验证无 token 返回 `Unauthenticated`。
5. 用 grpcurl 调一次 `GetUser`，再用 bench 打 500 次记录 QPS。
