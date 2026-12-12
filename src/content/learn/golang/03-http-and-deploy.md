---
title: HTTP 服务与部署：从 handler 到 systemd（手把手）
module: 核心篇
summary: 从"本地能跑，服务器上怎么长期跑"讲起，按 handler 写法 → 中间件 → 请求校验与错误码 → 打包成静态二进制 → systemd 托管 → nginx 反代 的顺序走一遍，每步都给 curl 验证与日志查看，最后给出上线检查清单。
minutes: 125
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`（自带源无 Go，用官方 tar.gz），Rocky 用 `dnf install golang`，Ubuntu 用 `apt install golang-go`；**systemd 版本不同**（CentOS 7 是 219，**没有 `MemoryMax`**，用 `MemoryLimit`）。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 |
| --- | --- |
| Go | 1.21+ |
| 本地端口 | 8080 |
| 线上端口 | 8080 + nginx 80 |
| 权限 | 部署时 sudo |

```bash
go version
mkdir -p ~/go-lab/http && cd ~/go-lab/http && go mod init example.com/httpdemo
# 预期：go1.21+，模块创建成功
```

## 一、先弄懂：Go 的 HTTP 三件套

| 组件 | 类型 | 作用 |
| --- | --- | --- |
| `http.ServeMux` | 路由器 | 路径 → handler（1.22 起支持 `GET /path/{id}`） |
| `http.Handler` | 接口 | `ServeHTTP(w, r)` |
| `http.HandlerFunc` | 适配器 | 把普通函数变成 Handler |
| 中间件 | func(Handler) Handler | 日志、鉴权、限流、恢复 |

### 请求生命周期

```
TCP 连接 → 解析请求 → ServeMux 匹配 → 中间件链 → handler → 写响应 → 连接复用
```

**中间件是"包一层"**：`mux` 前面套日志，日志前面套恢复，顺序决定执行顺序（外层先执行）。

### 生产必须加的四个中间件

| 中间件 | 解决什么 |
| --- | --- |
| Recovery | panic 不拖垮整个进程 |
| 请求日志 | 出问题能查（含耗时、状态码、request-id） |
| 超时 | 慢请求不占满连接 |
| 请求 ID | 跨日志串联 |

## 二、动手 A：handler 与中间件

### 第 1 步：写基础 handler

```bash
cat > main.go <<'EOF'
package main

import (
	"encoding/json"
	"log"
	"net/http"
	"os"
	"time"
)

type apiResp struct {
	Code int         `json:"code"`
	Msg  string      `json:"msg"`
	Data interface{} `json:"data,omitempty"`
}

func writeJSON(w http.ResponseWriter, status int, v interface{}) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func health(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, apiResp{Code: 0, Msg: "ok"})
}

func echo(w http.ResponseWriter, r *http.Request) {
	name := r.URL.Query().Get("name")
	if name == "" {
		writeJSON(w, http.StatusBadRequest, apiResp{Code: 40001, Msg: "name 不能为空"})
		return
	}
	writeJSON(w, http.StatusOK, apiResp{Code: 0, Msg: "ok", Data: map[string]string{"name": name}})
}

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", health)
	mux.HandleFunc("/echo", echo)

	addr := ":8080"
	if v := os.Getenv("ADDR"); v != "" {
		addr = v
	}
	srv := &http.Server{
		Addr:              addr,
		Handler:           mux,
		ReadHeaderTimeout: 3 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	log.Printf("listen %s", addr)
	log.Fatal(srv.ListenAndServe())
}
EOF

go run . &
sleep 2
curl -s http://127.0.0.1:8080/healthz; echo
curl -s "http://127.0.0.1:8080/echo?name=abc"; echo
curl -s -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:8080/echo"
# 预期：{"code":0,"msg":"ok"} / 带 name 的 json / 400
```

### 第 2 步：加中间件（日志 + 恢复 + 请求 ID）

```bash
cat > middleware.go <<'EOF'
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"log"
	"net/http"
	"runtime/debug"
	"time"
)

type ctxKey string

const reqIDKey ctxKey = "reqid"

func newID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func withRequestID(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := r.Header.Get("X-Request-Id")
		if id == "" {
			id = newID()
		}
		w.Header().Set("X-Request-Id", id)
		ctx := context.WithValue(r.Context(), reqIDKey, id)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

type statusWriter struct {
	http.ResponseWriter
	status int
	bytes  int
}

func (s *statusWriter) WriteHeader(code int) {
	s.status = code
	s.ResponseWriter.WriteHeader(code)
}

func (s *statusWriter) Write(b []byte) (int, error) {
	if s.status == 0 {
		s.status = http.StatusOK
	}
	n, err := s.ResponseWriter.Write(b)
	s.bytes += n
	return n, err
}

func withLogging(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		sw := &statusWriter{ResponseWriter: w}
		next.ServeHTTP(sw, r)
		id, _ := r.Context().Value(reqIDKey).(string)
		log.Printf("rid=%s %s %s status=%d bytes=%d cost=%v",
			id, r.Method, r.URL.Path, sw.status, sw.bytes, time.Since(start).Round(time.Millisecond))
	})
}

func withRecovery(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if err := recover(); err != nil {
				log.Printf("panic: %v\n%s", err, debug.Stack())
				writeJSON(w, http.StatusInternalServerError, apiResp{Code: 500, Msg: "服务内部错误"})
			}
		}()
		next.ServeHTTP(w, r)
	})
}

func chain(h http.Handler, ms ...func(http.Handler) http.Handler) http.Handler {
	for i := len(ms) - 1; i >= 0; i-- {
		h = ms[i](h)
	}
	return h
}
EOF

# 把 main 里的 Handler 换成中间件链
sed -i 's|Handler:           mux,|Handler:           chain(mux, withRecovery, withLogging, withRequestID),|' main.go
grep -n "chain(mux" main.go
# 预期：能看到替换后的行

go build -o app . && ./app &
sleep 2
curl -s -i http://127.0.0.1:8080/healthz | grep -i x-request-id
# 预期：X-Request-Id: 一串十六进制
```

**`chain` 从后往前包**：`withRecovery` 最外层，才能兜住日志中间件与 handler 的 panic。

### 第 3 步：加 panic 路由验证恢复

```bash
cat >> main.go <<'EOF'

func boom(w http.ResponseWriter, r *http.Request) {
	var m map[string]int
	m["x"] = 1 // nil map 写入 panic
}
EOF

sed -i 's|mux.HandleFunc("/echo", echo)|mux.HandleFunc("/echo", echo)\n\tmux.HandleFunc("/boom", boom)|' main.go
go build -o app . && pkill -f './app' 2>/dev/null; sleep 0.3; ./app &
sleep 2
curl -s -o /dev/null -w 'status=%{http_code}\n' http://127.0.0.1:8080/boom
curl -s http://127.0.0.1:8080/healthz; echo
# 预期：status=500，随后 healthz 仍 200（进程没死）
```

## 三、动手 B：请求处理要点

### 第 1 步：JSON 入参与校验

```bash
cat >> main.go <<'EOF'

type createReq struct {
	Name string `json:"name"`
	Age  int    `json:"age"`
}

func createUser(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, apiResp{Code: 405, Msg: "只支持 POST"})
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20) // 限制 1MB
	var req createReq
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, apiResp{Code: 40002, Msg: "JSON 解析失败: " + err.Error()})
		return
	}
	if req.Name == "" || req.Age <= 0 {
		writeJSON(w, http.StatusUnprocessableEntity, apiResp{Code: 42201, Msg: "name 必填且 age 需 > 0"})
		return
	}
	writeJSON(w, http.StatusCreated, apiResp{Code: 0, Msg: "ok", Data: req})
}
EOF

sed -i 's|mux.HandleFunc("/boom", boom)|mux.HandleFunc("/boom", boom)\n\tmux.HandleFunc("/users", createUser)|' main.go
go build -o app . && pkill -f './app' 2>/dev/null; sleep 0.3; ./app &
sleep 2
curl -s -X POST http://127.0.0.1:8080/users -d '{"name":"水冰月","age":20}'; echo
curl -s -o /dev/null -w 'bad=%{http_code}\n' -X POST http://127.0.0.1:8080/users -d '{"name":"","age":0}'
curl -s -o /dev/null -w 'method=%{http_code}\n' http://127.0.0.1:8080/users
# 预期：201 + json / bad=422 / method=405
```

**`MaxBytesReader` 必加**：否则大 body 能直接把内存吃满。

### 第 2 步：超时与优雅退出（复查上一章）

```bash
cat > graceful.go <<'EOF'
package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os/signal"
	"syscall"
	"time"
)

func serveWithGraceful(srv *http.Server) {
	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("listen: %v", err)
		}
	}()
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	<-ctx.Done()
	log.Println("收到退出信号")
	shutCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutCtx)
	log.Println("已退出")
}
EOF
# 说明：把 main 里 log.Fatal(srv.ListenAndServe()) 换成 serveWithGraceful(srv)
grep -n "ListenAndServe" main.go
# 预期：能看到待替换的两行
```

**不要照抄就上线**：`serveWithGraceful` 需要与 `main` 里的 `srv` 变量同名同包，替换后再 `go build`。

## 四、动手 C：打包与部署

### 第 1 步：构建静态二进制

```bash
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o app-linux .
ls -lh app-linux
file app-linux
# 预期：几 MB；statically linked
```

### 第 2 步：装到服务器

```bash
sudo install -m 0755 app-linux /usr/local/bin/httpdemo
sudo useradd -r -s /sbin/nologin httpdemo 2>/dev/null || true
sudo mkdir -p /var/lib/httpdemo && sudo chown httpdemo /var/lib/httpdemo

sudo tee /etc/systemd/system/httpdemo.service >/dev/null <<'EOF'
[Unit]
Description=Go HTTP demo
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=httpdemo
Group=httpdemo
WorkingDirectory=/var/lib/httpdemo
Environment=ADDR=:8080
ExecStart=/usr/local/bin/httpdemo
Restart=on-failure
RestartSec=3
LimitNOFILE=65536
# systemd 231+ 用 MemoryMax；CentOS 7（219）改 MemoryLimit=128M
MemoryMax=256M
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/httpdemo

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now httpdemo
systemctl is-active httpdemo
curl -s http://127.0.0.1:8080/healthz; echo
# 预期：active；{"code":0,"msg":"ok"}
```

**`Group=httpdemo` 在 Ubuntu 报错**：Ubuntu 常无同名组，改 `Group=nogroup` 或先 `groupadd httpdemo`。

### 第 3 步：nginx 反代 + 真实 IP

```bash
sudo dnf install -y nginx 2>/dev/null || sudo apt install -y nginx
sudo tee /etc/nginx/conf.d/httpdemo.conf >/dev/null <<'EOF'
server {
    listen 80;
    server_name api.demo.local;
    client_max_body_size 2m;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_connect_timeout 2s;
        proxy_read_timeout 15s;
    }
}
EOF
sudo nginx -t && sudo systemctl reload nginx
curl -s -H 'Host: api.demo.local' http://127.0.0.1/healthz; echo
# 预期：{"code":0,"msg":"ok"}
```

### 第 4 步：看日志与压测

```bash
sudo journalctl -u httpdemo -n 10 --no-pager | tail -6
# 预期：能看到 rid=... GET /healthz status=200 cost=...

command -v ab >/dev/null || sudo dnf install -y httpd-tools 2>/dev/null || sudo apt install -y apache2-utils
ab -n 2000 -c 50 http://127.0.0.1:8080/healthz 2>/dev/null | grep -E "Requests per second|Failed requests|Time per request" | head -3
# 预期：RPS 数字；Failed requests: 0
```

### 第 5 步：上线检查清单

| # | 项 | 命令 |
| --- | --- | --- |
| 1 | 静态二进制 | `file app-linux` |
| 2 | 非 root 运行 | `ps -o user= -p $(pgrep -f httpdemo)` |
| 3 | 有资源限制 | `systemctl show httpdemo -p MemoryMax` |
| 4 | 自动重启 | `Restart=on-failure` |
| 5 | 优雅退出 | `kill -TERM` 看日志 |
| 6 | 健康端点 | `curl /healthz` |
| 7 | 请求日志含 rid | `journalctl` |
| 8 | 限流/超时 | nginx 与 server 双设 |
| 9 | 反代传真实 IP | 看 `X-Forwarded-For` |
| 10 | 压测无 Failed | `ab` 结果 |

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `address already in use` | 端口被占 | `ss -lntp \| grep 8080` |
| 上线后 502 | 服务没起/端口不对 | `systemctl status`、`journalctl` |
| 请求大 body 报 413 | nginx `client_max_body_size` | 调大 |
| 真实 IP 全是 127.0.0.1 | 没传 XFF/没读 header | 中间件读 `X-Forwarded-For` |
| panic 后整站 502 | 没 Recovery 中间件 | 加 `withRecovery` |
| 日志没有 request id | 没 `withRequestID` | 检查中间件链顺序 |
| `Permission denied` 写文件 | `ProtectSystem=strict` | 加 `ReadWritePaths` |
| 重启时有请求失败 | 无优雅退出 | `Shutdown` + grace |

## 六、五个坑

1. **不加 Recovery**
   现象：一个 panic 让进程退出，全站不可用。
   怎么避免：最外层套 recovery。

2. **`http.ListenAndServe` 直接上生产**
   现象：无法优雅退出/无超时。
   怎么避免：用 `http.Server` 显式设四个超时。

3. **不限制 body 大小**
   现象：被大请求打爆内存。
   怎么避免：`http.MaxBytesReader`。

4. **用 root 跑服务**
   现象：漏洞即提权。
   怎么避免：独立用户 + `NoNewPrivileges`。

5. **只 nginx 设超时**
   现象：反代等着，Go 侧连接堆积。
   怎么避免：两层都设，且 Go 侧略短。

## 七、本章要点与练习

**要点**

- handler + 中间件链是 Go 服务的骨架；
- 四个必备中间件：Recovery、日志、请求 ID、超时；
- JSON 入参要限大小、禁未知字段、明确错误码；
- 交付静态二进制 + systemd + nginx，三层都要设超时；
- 上线按检查清单逐条验证。

**练习**

1. 给 `/echo` 加参数校验与 400 响应，用 curl 验证三种情况。
2. 加 `withRequestID`，确认响应头带 `X-Request-Id`。
3. 造一个 panic 路由，验证进程不退出且返回 500。
4. 打包成静态二进制，用 systemd 托管并 `kill -TERM` 观察优雅退出。
5. 用 `ab` 压 2000 请求，记录 RPS 与失败数。
