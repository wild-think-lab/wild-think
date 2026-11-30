---
title: HTTP 服务与部署：从 handler 到 systemd
module: 熟练篇
summary: 中间件怎么串、超时为什么要分四种、优雅退出为什么必须做，讲清再把它部到一台机器上。
minutes: 50
---

## 一、先弄懂它是什么

**Go 的 `net/http` 是一个"每连接一个 goroutine"的服务器**，简单到不需要框架，但也因此所有治理都要自己写对。

```
Accept → 每连接起 goroutine → 读请求 → 调 handler → 写响应
```

**这解释了"为什么 Go 服务吃内存"**：并发连接数 = goroutine 数，每个初始 2KB 栈，但请求体、缓冲会放大。

### 四个超时必须分别设置

```
ReadHeaderTimeout  读请求头的最长时间（防慢速攻击，最该设）
ReadTimeout        读整个请求（含 body）的时间
WriteTimeout       写响应的时间
IdleTimeout        空闲连接保持时间
```

**只设一个是不够的**：只设 `ReadTimeout` 不设 `ReadHeaderTimeout`，慢速头发攻击依然有效；只设 `WriteTimeout`，长连接上传依然能占满。

### 中间件的本质：handler 包 handler

```go
type Middleware func(http.Handler) http.Handler
```

```
顺序：注册时的包装顺序 = 请求进入的顺序；响应回来是反序
```

**这解释了"日志里看不到 panic"**：recover 中间件必须包在最外层。

### 优雅退出的三个动作

```
① 停止接受新连接（srv.Shutdown）
② 等待在途请求完成（带超时的 context）
③ 关闭数据库连接、flush 缓冲、上报
```

```go
ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
defer cancel()
if err := srv.Shutdown(ctx); err != nil { log.Printf("shutdown: %v", err) }
```

**为什么必须做**：滚动发布时直接 `kill`，正在处理的请求被腰斩，用户看到 502/连接重置。

## 二、动手：一个能上线的服务骨架

```go
// server.go
package main

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func recoverMW(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if v := recover(); v != nil {
				log.Printf("panic: %v path=%s", v, r.URL.Path)
				http.Error(w, `{"error":"internal"}`, http.StatusInternalServerError)
			}
		}()
		next.ServeHTTP(w, r)
	})
}

func accessLog(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		next.ServeHTTP(w, r)
		log.Printf("%s %s %s", r.Method, r.URL.Path, time.Since(start))
	})
}

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
	})

	srv := &http.Server{
		Addr:              ":8080",
		Handler:           recoverMW(accessLog(mux)),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	go func() {
		log.Println("listen :8080")
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("listen: %v", err)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM, syscall.SIGINT)
	<-stop
	log.Println("shutting down")

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(ctx); err != nil {
		log.Printf("shutdown error: %v", err)
	}
	log.Println("bye")
}
```

构建与部署：

```bash
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "-s -w" -o app
./app &          # 或 systemd
curl -s localhost:8080/healthz
kill -TERM %1    # 观察 "shutting down" 与 "bye"
```

systemd 单元（关键三项）：

```ini
[Service]
ExecStart=/opt/app/app
Restart=always
KillSignal=SIGTERM
TimeoutStopSec=20
Environment=GOMAXPROCS=4
```

**观察点**：`kill -TERM` 后日志出现 shutdown → bye，且没有连接被强行切断。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 发布瞬间出现 502 | 没有优雅退出 | `Shutdown` 是否被调用 |
| 服务被 OOM 杀掉 | 并发连接/请求体过大 | 内存曲线、`MaxBytesReader` |
| 慢速攻击打满连接 | 未设 `ReadHeaderTimeout` | 超时配置 |
| panic 后整个进程退出 | 缺 recover 中间件 | 中间件顺序 |
| 本地跑 CI 不跑 | CGO / 架构不一致 | `CGO_ENABLED=0`、`GOOS` |
| 日志里请求耗时为 0 | 中间件顺序/未包全 | 包装顺序 |

## 四、五个坑

1. **`http.ListenAndServe` 直接用默认 server**：没有任何超时保护。
2. **`recover` 写在 handler 里**：只能救自己，救不了嵌套调用。
3. **`Shutdown` 之后立刻 `os.Exit`**：在途请求仍被切断。
4. **请求体不限制大小**：一个 2GB 上传直接打满内存。
5. **日志没有 request id**：并发下无法串起一次请求。

## 五、检查清单

```
[ ] 四个超时全部设置，且 `ReadHeaderTimeout` 最小
[ ] 最外层有 recover 中间件
[ ] 请求体用 `http.MaxBytesReader` 限制
[ ] 收到 SIGTERM 走 `Shutdown` 再退出
[ ] 编译 `CGO_ENABLED=0`，产物单文件
[ ] 日志带 request id / trace id
```
