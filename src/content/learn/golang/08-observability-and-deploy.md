---
title: 可观测性与部署：日志、指标、采样与镜像（手把手）
module: 核心篇
summary: 从"线上慢了但查不到原因"讲起，先讲清日志/指标/追踪三根支柱各回答什么问题，再动手给服务加结构化日志、HTTP 中间件与 request-id、Prometheus 指标、pprof，然后写多阶段 Dockerfile 与 systemd 单元，最后用 curl 与压测验证整套观测链路。
minutes: 140
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：Rocky 用 `dnf install -y docker-ce`（需先加 docker 源）或 `dnf install podman`，Ubuntu 用 `apt install docker.io`，CentOS 7 需先换源且 `docker-ce` 装不到新版；**没有 Docker 也能做本节**——直接用 `go build` 出二进制配 systemd 起（路线 A），Docker 只是路线 B。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| Go | 1.21+ | |
| 端口 | 8080、9090 | 业务与指标 |
| Docker（可选） | 20.10+ | 路线 B |
| systemd（可选） | — | 路线 A |
| Prometheus（可选） | — | 抓指标 |

```bash
go version
docker --version 2>/dev/null || podman --version 2>/dev/null || echo "无容器运行时，走 systemd 路线"
mkdir -p ~/go-lab/observe && cd ~/go-lab/observe && go mod init example.com/observe
# 预期：go1.21+；容器版本或提示；模块创建成功
```

### 第 0 步：最小服务骨架

```bash
mkdir -p cmd/api
cat > cmd/api/main.go <<'EOF'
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

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte("ok"))
	})
	mux.HandleFunc("GET /work", func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(50 * time.Millisecond)
		w.Write([]byte(`{"ok":true}`))
	})

	srv := &http.Server{Addr: ":8080", Handler: mux}
	go srv.ListenAndServe()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	<-ctx.Done()

	c, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = srv.Shutdown(c)
	_ = errors.New("")
	log.Println("bye")
}
EOF
go build -o /tmp/api ./cmd/api && /tmp/api &
sleep 2
curl -s http://127.0.0.1:8080/healthz; echo
# 预期：ok
```

## 一、先弄懂：三根支柱各管什么

| 支柱 | 回答的问题 | 典型数据 | 成本 |
| --- | --- | --- | --- |
| 日志（Logs） | **发生了什么** | 时间、级别、字段、trace_id | 高（量大） |
| 指标（Metrics） | **趋势与总量如何** | 计数器、直方图、仪表 | 低 |
| 追踪（Traces） | **这次请求慢在哪一跳** | span 树 + 耗时 | 中 |

### 一条请求在三个视角里的样子

```
日志：INFO req_id=ab12 method=GET path=/work status=200 cost=51ms
指标：http_request_duration_seconds_bucket{path="/work",code="200"} 累积计数
追踪：root(52ms) → handler(51ms) → db(40ms)
```

**先有日志与指标，再上追踪**：前者成本低、收益立刻可见。

### 结构化日志的四个必备字段

| 字段 | 作用 |
| --- | --- |
| `ts` | 排序与关联 |
| `level` | 过滤 |
| `msg` | 人读 |
| `req_id` | 跨服务串联 |

## 二、动手 A：结构化日志 + request-id

### 第 1 步：用标准库 slog

```bash
cat > internal/obs/log.go <<'EOF'
package obs

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"log/slog"
	"os"
	"strings"
)

type ctxKey string

const ridKey ctxKey = "rid"

func NewLogger(level string) *slog.Logger {
	var lv slog.Level
	switch strings.ToLower(level) {
	case "debug":
		lv = slog.LevelDebug
	case "warn":
		lv = slog.LevelWarn
	case "error":
		lv = slog.LevelError
	default:
		lv = slog.LevelInfo
	}
	h := slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: lv})
	return slog.New(h)
}

func NewRID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func WithRID(ctx context.Context, rid string) context.Context {
	return context.WithValue(ctx, ridKey, rid)
}

func RID(ctx context.Context) string {
	if v, ok := ctx.Value(ridKey).(string); ok {
		return v
	}
	return ""
}
EOF

cat > internal/obs/middleware.go <<'EOF'
package obs

import (
	"log/slog"
	"net/http"
	"time"
)

type statusWriter struct {
	http.ResponseWriter
	status int
	bytes  int
}

func (w *statusWriter) WriteHeader(code int) {
	w.status = code
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusWriter) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = 200
	}
	n, err := w.ResponseWriter.Write(b)
	w.bytes += n
	return n, err
}

func WithRequestLog(logger *slog.Logger, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rid := r.Header.Get("X-Request-ID")
		if rid == "" {
			rid = NewRID()
		}
		ctx := WithRID(r.Context(), rid)
		r = r.WithContext(ctx)
		w.Header().Set("X-Request-ID", rid)

		sw := &statusWriter{ResponseWriter: w}
		start := time.Now()
		next.ServeHTTP(sw, r)
		logger.Info("http",
			slog.String("req_id", rid),
			slog.String("method", r.Method),
			slog.String("path", r.URL.Path),
			slog.Int("status", sw.status),
			slog.Int("bytes", sw.bytes),
			slog.Duration("cost", time.Since(start)),
			slog.String("remote", r.RemoteAddr),
		)
	})
}
EOF

go build ./... && echo "编译通过"
# 预期：编译通过
```

### 第 2 步：接进 main 并验证日志与透传

```bash
cat > cmd/api/main.go <<'EOF'
package main

import (
	"context"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"example.com/observe/internal/obs"
)

func main() {
	logger := obs.NewLogger(os.Getenv("LOG_LEVEL"))

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		logger.Debug("healthz", "req_id", obs.RID(r.Context()))
		w.Write([]byte("ok"))
	})
	mux.HandleFunc("GET /work", func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(50 * time.Millisecond)
		logger.Info("work done", "req_id", obs.RID(r.Context()))
		w.Write([]byte(`{"ok":true}`))
	})

	srv := &http.Server{Addr: ":8080", Handler: obs.WithRequestLog(logger, mux)}
	go func() { _ = srv.ListenAndServe() }()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	<-ctx.Done()
	c, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = srv.Shutdown(c)
	log.Println("bye")
}
EOF

pkill -f "/tmp/api" 2>/dev/null
go build -o /tmp/api ./cmd/api && LOG_LEVEL=debug /tmp/api > /tmp/api.log 2>&1 &
sleep 2
curl -s -D /tmp/h.txt http://127.0.0.1:8080/work -H 'X-Request-ID: my-trace-1' -o /dev/null
grep -i x-request-id /tmp/h.txt
tail -3 /tmp/api.log
# 预期：响应头 X-Request-ID: my-trace-1；日志里同 rid、cost≈51ms、status=200
```

**日志已能按 req_id 串起来**：这是排障的第一把钥匙。

## 三、动手 B：Prometheus 指标

### 第 1 步：加指标中间件

```bash
go get github.com/prometheus/client_golang/prometheus@latest
go get github.com/prometheus/client_golang/prometheus/promhttp@latest

cat > internal/obs/metrics.go <<'EOF'
package obs

import (
	"net/http"
	"strconv"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

var (
	reqTotal = prometheus.NewCounterVec(
		prometheus.CounterOpts{Name: "http_requests_total", Help: "HTTP 请求总数"},
		[]string{"method", "path", "code"},
	)
	reqDuration = prometheus.NewHistogramVec(
		prometheus.HistogramOpts{
			Name:    "http_request_duration_seconds",
			Help:    "HTTP 请求耗时",
			Buckets: []float64{0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5},
		},
		[]string{"method", "path"},
	)
	inFlight = prometheus.NewGauge(
		prometheus.GaugeOpts{Name: "http_in_flight", Help: "正在处理的请求数"},
	)
)

func init() {
	prometheus.MustRegister(reqTotal, reqDuration, inFlight)
}

func MetricsHandler() http.Handler {
	return promhttp.Handler()
}

func WithMetrics(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		inFlight.Inc()
		defer inFlight.Dec()
		start := time.Now()
		sw := &statusWriter{ResponseWriter: w}
		next.ServeHTTP(sw, r)
		code := sw.status
		if code == 0 {
			code = 200
		}
		reqTotal.WithLabelValues(r.Method, r.URL.Path, strconv.Itoa(code)).Inc()
		reqDuration.WithLabelValues(r.Method, r.URL.Path).Observe(time.Since(start).Seconds())
	})
}
EOF

# 在 main 里挂上
sed -i 's|mux.HandleFunc("GET /healthz"|mux.Handle("GET /metrics", obs.MetricsHandler())\n\tmux.HandleFunc("GET /healthz"|' cmd/api/main.go
sed -i 's|Handler: obs.WithRequestLog(logger, mux)|Handler: obs.WithMetrics(obs.WithRequestLog(logger, mux))|' cmd/api/main.go
gofmt -w cmd/api/main.go
go build ./... && echo "编译通过"
# 预期：编译通过
```

**高基数标签要禁**：`path` 用路由模板（`/work`），**绝不能放用户 ID 或原始 URL 带参数**，否则指标爆炸。

### 第 2 步：验证指标输出

```bash
pkill -f "/tmp/api" 2>/dev/null
go build -o /tmp/api ./cmd/api && /tmp/api > /tmp/api.log 2>&1 &
sleep 2
for i in $(seq 1 5); do curl -s -o /dev/null http://127.0.0.1:8080/work; done
curl -s http://127.0.0.1:8080/metrics | grep -E '^http_(requests_total|in_flight)' 
curl -s http://127.0.0.1:8080/metrics | grep 'http_request_duration_seconds_count'
# 预期：requests_total{...code="200"...} 5；in_flight 0；duration count=5
```

### 第 3 步：算 P95（用直方图）

```bash
cat > /tmp/p95.sh <<'EOF'
#!/usr/bin/env bash
# 用 _bucket 累积计数粗算 P95
awk '/http_request_duration_seconds_bucket.*path="\/work"/ {
  match($0, /le="([^"]+)"/, a); match($0, /} ([0-9.]+)/, b);
  print a[1], b[1]
}' | sort -g | awk '
{ le[NR]=$1; c[NR]=$2; last=$2 }
END {
  target=last*0.95
  for(i=1;i<=NR;i++){ if(c[i]>=target){ print "P95 ≈", le[i], "秒"; exit } }
}'
EOF
chmod +x /tmp/p95.sh
curl -s http://127.0.0.1:8080/metrics | /tmp/p95.sh
# 预期：P95 ≈ 0.1 秒（或最接近的桶边界）
```

| 指标 | 类型 | 用途 |
| --- | --- | --- |
| `http_requests_total` | Counter | QPS、错误率 |
| `http_request_duration_seconds` | Histogram | P50/P95/P99 |
| `http_in_flight` | Gauge | 并发水位 |
| `go_goroutines` | Gauge（自动） | 协程泄漏 |
| `process_resident_memory_bytes` | Gauge（自动） | 内存 |

### 第 4 步：pprof（CPU/内存/协程）

```bash
cat > internal/obs/pprof.go <<'EOF'
package obs

import (
	"net/http"
	"net/http/pprof"
)

// 仅在内网端口暴露，不要挂到公网
func PprofMux() *http.ServeMux {
	m := http.NewServeMux()
	m.HandleFunc("/debug/pprof/", pprof.Index)
	m.HandleFunc("/debug/pprof/cmdline", pprof.Cmdline)
	m.HandleFunc("/debug/pprof/profile", pprof.Profile)
	m.HandleFunc("/debug/pprof/symbol", pprof.Symbol)
	m.HandleFunc("/debug/pprof/trace", pprof.Trace)
	return m
}
EOF

# 另起一个内网端口跑 pprof
cat >> cmd/api/main.go <<'EOF'

func startPprof() {
	go func() {
		_ = http.ListenAndServe("127.0.0.1:6060", obs.PprofMux())
	}()
}
EOF
sed -i 's|logger := obs.NewLogger(os.Getenv("LOG_LEVEL"))|logger := obs.NewLogger(os.Getenv("LOG_LEVEL"))\n\tstartPprof()|' cmd/api/main.go
gofmt -w cmd/api/main.go
pkill -f "/tmp/api" 2>/dev/null
go build -o /tmp/api ./cmd/api && /tmp/api > /tmp/api.log 2>&1 &
sleep 2
curl -s -o /dev/null -w 'pprof=%{http_code}\n' http://127.0.0.1:6060/debug/pprof/
go tool pprof -top -nodecount=5 http://127.0.0.1:6060/debug/pprof/heap 2>/dev/null | head -8
# 预期：pprof=200；堆 top 若干行
```

**pprof 只监听 `127.0.0.1`**：暴露到公网等于把进程内部交出去。

## 四、动手 C：镜像与 systemd 部署

### 第 1 步：路线 A——单二进制 + systemd（不需要 Docker）

```bash
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o /tmp/api-bin ./cmd/api
ls -lh /tmp/api-bin | awk '{print $5}'
# 预期：几 MB 的单文件
```

```bash
sudo mkdir -p /opt/observe /etc/observe
sudo cp /tmp/api-bin /opt/observe/api
sudo tee /etc/observe/api.env >/dev/null <<'EOF'
LOG_LEVEL=info
EOF

sudo tee /etc/systemd/system/observe-api.service >/dev/null <<'EOF'
[Unit]
Description=Observe API
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=nobody
Group=nogroup
EnvironmentFile=/etc/observe/api.env
ExecStart=/opt/observe/api
Restart=on-failure
RestartSec=2
LimitNOFILE=65535
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/tmp

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now observe-api
sleep 2
systemctl is-active observe-api
curl -s -o /dev/null -w 'svc=%{http_code}\n' http://127.0.0.1:8080/healthz
# 预期：active / svc=200
```

**`User=nobody` 启动失败读不了 `/etc/observe/api.env`**：改权限 `sudo chmod 644 /etc/observe/api.env`。

### 第 2 步：路线 B——多阶段 Dockerfile

```bash
cat > Dockerfile <<'EOF'
FROM golang:1.23-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/api ./cmd/api

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/api /api
EXPOSE 8080 9090
USER nonroot:nonroot
ENTRYPOINT ["/api"]
EOF

docker build -t observe-api:0.1 . 2>&1 | tail -5
docker images observe-api:0.1 --format '{{.Repository}}:{{.Tag}} {{.Size}}'
# 预期：构建成功；体积 < 30MB
```

**没有 Docker**：跳过本节，路线 A 已完整可用；或用 `podman build` 命令完全一样。

### 第 3 步：跑容器并验证三件套

```bash
docker run -d --name observe-api \
  -p 8080:8080 \
  -e LOG_LEVEL=info \
  --read-only --tmpfs /tmp \
  observe-api:0.1

sleep 2
curl -s -o /dev/null -w 'health=%{http_code}\n' http://127.0.0.1:8080/healthz
curl -s -H 'X-Request-ID: docker-1' http://127.0.0.1:8080/work -o /dev/null
docker logs observe-api 2>&1 | tail -2
# 预期：health=200；日志含 req_id=docker-1 与 cost
```

**`--read-only` 起不来**：程序要写临时目录时加 `--tmpfs /tmp`（已加）。

### 第 4 步：压测看指标变化

```bash
# 简易压测（无 ab/wrk 时用 xargs）
seq 1 300 | xargs -P 20 -I{} curl -s -o /dev/null http://127.0.0.1:8080/work
curl -s http://127.0.0.1:8080/metrics | grep '^http_requests_total' | head -3
curl -s http://127.0.0.1:8080/metrics | grep 'http_request_duration_seconds_sum'
# 预期：requests_total 增加 300；sum 明显增长
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 日志是纯文本 | 用了 `log.Println` | 换 `slog.NewJSONHandler` |
| 日志无 req_id | 中间件没挂或没取 ctx | `obs.RID(r.Context())` |
| `/metrics` 404 | 没注册路由 | `mux.Handle("/metrics", ...)` |
| 指标数量爆炸 | 标签含原始 URL | 改路由模板 |
| P95 算不出 | 桶太少/太粗 | 按 SLO 设桶 |
| 容器起不来 | 只读根 + 要写临时文件 | `--tmpfs /tmp` |
| systemd 起不来 | 用户权限/路径 | `journalctl -u xxx -n 50` |
| 内存持续涨 | 协程/连接泄漏 | `pprof goroutine` |

## 六、五个坑

1. **把原始 URL 当指标标签**
   现象：时序数量爆炸、Prometheus 内存吃光。
   怎么避免：只打路由模板。

2. **pprof 暴露公网**
   现象：被扫到后拉取 profile 甚至触发高 CPU。
   怎么避免：只绑 `127.0.0.1` 或单独管理网。

3. **日志打全量 body**
   现象：磁盘被写满、敏感信息泄露。
   怎么避免：只打长度与字段名，脱敏。

4. **Dockerfile 单阶段**
   现象：镜像 900MB。
   怎么避免：多阶段 + distroless/alpine。

5. **容器里跑 root**
   现象：一处逃逸全机失守。
   怎么避免：`USER nonroot` + `--read-only`。

## 七、本章要点与练习

**要点**

- 日志答"发生了什么"，指标答"趋势"，追踪答"慢在哪"；
- 结构化日志必备 `ts/level/msg/req_id`，且用中间件统一注入；
- 指标标签只用低基数维度；
- `pprof` 只在内网，只在需要时拉；
- 部署两条路：单二进制 + systemd，或多阶段镜像 + 非 root。

**练习**

1. 把服务换成 slog JSON 日志，验证 `X-Request-ID` 透传。
2. 加 `/metrics` 并压 300 次，读出 `requests_total` 与 P95。
3. 用 `go tool pprof` 抓一次 heap，找出占内存最多的函数。
4. 写 systemd 单元并 `enable --now`，杀掉进程验证自动重启。
5. 写多阶段 Dockerfile，把镜像压到 30MB 内，以非 root 运行。
