---
title: Go 的第一课：为什么它把并发写在语法里（手把手）
module: 入门篇
summary: 从"装 Go 就卡住"讲起，先给三条安装路线与 GOROOT/GOPATH/模块的区别，再跑通 hello、写第一个 HTTP 服务、用 curl 验证，最后用 goroutine 与 channel 各跑一个能看见效果的小程序，理解"并发是语法"到底什么意思。
minutes: 100
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`（**自带源里没有 Go，必须加官方源或下 tar.gz**），CentOS 8+/Rocky 用 `dnf install golang`（版本偏旧），Ubuntu 22.04 用 `apt install golang-go`（1.18 左右）。**要 1.21+ 一律用官方 tar.gz**。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| 系统 | CentOS 7 / Rocky 9 / Ubuntu 22.04 | |
| Go | 1.21+（推荐 1.22/1.23） | 本章用 1.21+ 特性 |
| 网络 | 能拉模块（或配代理） | |
| 端口 | 8080 空闲 | |

```bash
cat /etc/os-release | head -2
command -v go && go version || echo "未安装 Go"
# 预期：发行版信息；未安装时提示
```

## 一、先弄懂：Go 的三个目录与"并发在语法里"

### GOROOT / GOPATH / 模块

| 概念 | 是什么 | 默认值 |
| --- | --- | --- |
| `GOROOT` | Go 安装目录（编译器、标准库） | `/usr/local/go` |
| `GOPATH` | 老式工作区（现在只放 bin 与模块缓存） | `~/go` |
| `go.mod` | 一个模块的边界与依赖声明 | 项目根目录 |
| 模块缓存 | 下载的依赖 | `$GOPATH/pkg/mod` |

**现在只用模块**：`go mod init` 建项目，`go get` 加依赖，不用再管 GOPATH 里的 `src/`。

### 并发为什么是"语法"

| 语言 | 并发写法 |
| --- | --- |
| C/Java | 线程 + 锁（库/类） |
| Go | `go f()` 一个关键字 + `chan` 通道 |

```go
go doSomething()       // 启动一个 goroutine（约 2KB 栈）
ch <- value            // 发送
v := <-ch              // 接收
```

**goroutine 由运行时调度到 OS 线程上**，你不用管线程池；`channel` 是"带类型的管道"，用来替代共享内存加锁。

### 本章四步走

```
装 Go → hello（理解包与模块）→ HTTP 服务（能访问）→ 并发小实验（看见效果）
```

## 二、动手 A：装 Go 并跑通 hello

### 第 1 步：安装（三条路线）

**路线 A：官方 tar.gz（推荐，版本最新）**

```bash
curl -fLO https://go.dev/dl/go1.23.4.linux-amd64.tar.gz
sudo rm -rf /usr/local/go
sudo tar -C /usr/local -xzf go1.23.4.linux-amd64.tar.gz

# 写进 PATH（bash）
echo 'export PATH=/usr/local/go/bin:$PATH' | sudo tee /etc/profile.d/go.sh >/dev/null
source /etc/profile.d/go.sh
go version
# 预期：go version go1.23.4 linux/amd64
```

**ARM 机器把 `amd64` 换成 `arm64`**；`uname -m` 确认架构。

**路线 B：包管理器（版本偏旧但省事）**

```bash
# Rocky / CentOS 8+
sudo dnf install -y golang
# CentOS 7（先加源，或直接用路线 A）
sudo yum install -y golang || echo "CentOS 7 源里没有 Go，请用路线 A"
# Ubuntu
sudo apt update && sudo apt install -y golang-go
```

```bash
go version
# 预期：go1.x（可能 1.18~1.20，部分新特性不可用）
```

**路线 C：多版本共存（gvm / 手动解压到不同目录）**

```bash
# 手动：解到 /opt
sudo tar -C /opt -xzf go1.23.4.linux-amd64.tar.gz
sudo mv /opt/go /opt/go1.23
export PATH=/opt/go1.23/bin:$PATH
go version
```

### 第 2 步：配模块代理（拉不到包时必做）

```bash
go env -w GOPROXY=https://goproxy.cn,direct
go env -w GOSUMDB=sum.golang.org
go env GOPROXY
# 预期：https://goproxy.cn,direct
```

**报 `dial tcp ... i/o timeout`** 基本就是代理没配。

### 第 3 步：第一个程序

```bash
mkdir -p ~/go-lab/hello && cd ~/go-lab/hello
go mod init example.com/hello
cat > main.go <<'EOF'
package main

import (
	"fmt"
	"runtime"
)

func main() {
	fmt.Println("hello, go")
	fmt.Printf("go=%s os=%s arch=%s cpus=%d\n",
		runtime.Version(), runtime.GOOS, runtime.GOARCH, runtime.NumCPU())
}
EOF

go run .
# 预期：hello, go 与 go=go1.23.4 os=linux arch=amd64 cpus=N
```

```bash
go build -o hello . && ./hello
ls -lh hello
# 预期：单个二进制文件，无外部依赖
```

```bash
go vet ./...
gofmt -l .
# 预期：vet 无输出；gofmt 无输出（说明格式正确）
```

| 命令 | 作用 |
| --- | --- |
| `go run .` | 编译并运行（开发用） |
| `go build -o bin .` | 出二进制 |
| `go vet ./...` | 静态检查 |
| `gofmt -w .` | 格式化 |
| `go mod tidy` | 清理依赖 |

## 三、动手 B：第一个 HTTP 服务

### 第 1 步：写服务

```bash
mkdir -p ~/go-lab/svc && cd ~/go-lab/svc
go mod init example.com/svc

cat > main.go <<'EOF'
package main

import (
	"encoding/json"
	"log"
	"net/http"
	"os"
	"time"
)

type resp struct {
	Msg  string `json:"msg"`
	Time string `json:"time"`
	Host string `json:"host"`
}

func health(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
}

func hello(w http.ResponseWriter, r *http.Request) {
	host, _ := os.Hostname()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp{
		Msg:  "hello from go",
		Time: time.Now().Format(time.RFC3339),
		Host: host,
	})
}

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", health)
	mux.HandleFunc("/", hello)

	addr := ":8080"
	if v := os.Getenv("ADDR"); v != "" {
		addr = v
	}
	srv := &http.Server{
		Addr:              addr,
		Handler:           mux,
		ReadHeaderTimeout: 3 * time.Second,
	}
	log.Printf("listening on %s", addr)
	log.Fatal(srv.ListenAndServe())
}
EOF

go run . &
sleep 2
curl -s http://127.0.0.1:8080/healthz; echo
curl -s http://127.0.0.1:8080/
# 预期：{"status":"ok"} 与 {"msg":"hello from go",...}
```

**`ReadHeaderTimeout` 必须设**：不设会被慢速攻击拖死连接（生产基线）。

### 第 2 步：优雅退出（生产必备）

```bash
mkdir -p ~/go-lab/svc2 && cd ~/go-lab/svc2
go mod init example.com/svc2

cat > main.go <<'EOF'
package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(500 * time.Millisecond) // 模拟业务耗时
		_, _ = w.Write([]byte("done\n"))
	})

	srv := &http.Server{Addr: ":8080", Handler: mux}
	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("listen: %v", err)
		}
	}()
	log.Println("started :8080")

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	<-ctx.Done()
	log.Println("shutting down...")

	shutCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutCtx); err != nil {
		log.Printf("shutdown err: %v", err)
	}
	log.Println("bye")
}
EOF

go run . &
PID=$!
sleep 1
curl -s http://127.0.0.1:8080/ &
sleep 0.2
kill -TERM "$PID"
wait
# 预期：先 "shutting down..."，进行中的请求仍返回 done，最后 "bye"
```

**`signal.NotifyContext`** 是 1.16+ 的标准写法；`srv.Shutdown` 会等在途请求完成。

### 第 3 步：交叉编译（交付用）

```bash
cd ~/go-lab/svc
GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o svc-linux .
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -o svc.exe .
ls -lh svc-linux svc.exe
# 预期：两个平台二进制；linux 版体积更小
```

**`CGO_ENABLED=0`** 产出纯静态二进制，扔到任意 Linux 都能跑。

## 四、动手 C：看见并发

### 第 1 步：串行 vs 并发

```bash
mkdir -p ~/go-lab/conc && cd ~/go-lab/conc
go mod init example.com/conc

cat > main.go <<'EOF'
package main

import (
	"fmt"
	"sync"
	"time"
)

func work(id int, d time.Duration) {
	time.Sleep(d)
	fmt.Printf("task %d done\n", id)
}

func main() {
	start := time.Now()
	for i := 1; i <= 5; i++ {
		work(i, 200*time.Millisecond) // 串行
	}
	fmt.Printf("串行耗时 %v\n", time.Since(start).Round(time.Millisecond))

	start = time.Now()
	var wg sync.WaitGroup
	for i := 6; i <= 10; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			work(id, 200*time.Millisecond)
		}(i)
	}
	wg.Wait()
	fmt.Printf("并发耗时 %v\n", time.Since(start).Round(time.Millisecond))
}
EOF

go run .
# 预期：串行约 1s，并发约 200ms；输出顺序不固定
```

**`go func(id int)` 必须传参**：直接用循环变量在 1.21 及以前会共享同一个 `i`（1.22 起每轮新变量）。

### 第 2 步：用 channel 收结果并限流

```bash
cat > chan.go <<'EOF'
package main

import (
	"fmt"
	"time"
)

type result struct {
	id    int
	cost  time.Duration
}

func worker(id int, out chan<- result, sem chan struct{}) {
	sem <- struct{}{}        // 占一个并发位
	defer func() { <-sem }() // 释放
	start := time.Now()
	time.Sleep(150 * time.Millisecond)
	out <- result{id, time.Since(start)}
}

func main() {
	const n, limit = 8, 3
	out := make(chan result, n)
	sem := make(chan struct{}, limit)

	for i := 1; i <= n; i++ {
		go worker(i, out, sem)
	}

	total := time.Duration(0)
	for i := 0; i < n; i++ {
		r := <-out
		total += r.cost
		fmt.Printf("worker %d cost=%v\n", r.id, r.cost.Round(time.Millisecond))
	}
	fmt.Printf("%d 个任务，并发上限 %d，总墙钟约 %v\n",
		n, limit, (n/limit+1)*150)
}
EOF
go run chan.go
# 预期：8 行结果，总耗时约 450~600ms（3 并发分批）
```

**`sem` 是带缓冲 channel 做信号量**，这是 Go 里最常用的限流写法。

### 第 3 步：验证竞态检测器

```bash
cat > race.go <<'EOF'
package main

import (
	"fmt"
	"sync"
)

func main() {
	counter := 0
	var wg sync.WaitGroup
	for i := 0; i < 100; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); counter++ }() // 有竞态
	}
	wg.Wait()
	fmt.Println("counter =", counter)
}
EOF

go run -race race.go 2>&1 | head -12
# 预期：WARNING: DATA RACE，指出具体行
```

**`go run -race` 是必开开关**：本地开发阶段经常跑，能提前发现并发 bug。

**修好它**：

```bash
cat > race_fixed.go <<'EOF'
package main

import (
	"fmt"
	"sync"
	"sync/atomic"
)

func main() {
	var counter int64
	var wg sync.WaitGroup
	for i := 0; i < 100; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); atomic.AddInt64(&counter, 1) }()
	}
	wg.Wait()
	fmt.Println("counter =", counter)
}
EOF
go run -race race_fixed.go
# 预期：counter = 100，无 DATA RACE 警告
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `go: command not found` | PATH 没配 | `echo $PATH`、`/usr/local/go/bin/go version` |
| `dial tcp ... timeout` | 代理没配 | `go env GOPROXY` |
| `no required module provides package` | 没 `go mod init`/没 `go get` | `cat go.mod` |
| `undefined: xxx` | 包没引入/名字错 | `go build` 报的行号 |
| `address already in use` | 端口占用 | `ss -lntp \| grep 8080` |
| 程序退出无输出 | `main` 直接结束，goroutine 未完成 | 加 `sync.WaitGroup` |
| `WARNING: DATA RACE` | 共享变量无同步 | `-race` 指出的行 |
| 二进制在别的机器跑不了 | 动态链接/架构不符 | `CGO_ENABLED=0`、`file` 看架构 |

## 六、五个坑

1. **在 `main` 里启动 goroutine 就结束**
   现象：什么都没打印。
   怎么避免：`wg.Wait()` 或阻塞在 channel 上。

2. **循环里直接用循环变量**
   现象：所有 goroutine 拿到同一个值（1.21 及以前）。
   怎么避免：显式传参。

3. **不配 GOPROXY**
   现象：拉依赖一直超时。
   怎么避免：`go env -w GOPROXY=https://goproxy.cn,direct`。

4. **忘了 `defer wg.Done()`**
   现象：`wg.Wait()` 永远不返回。
   怎么避免：`wg.Add(1)` 后紧跟 `defer wg.Done()`。

5. **生产直接 `ListenAndServe` 不管退出**
   现象：重启时请求被硬切。
   怎么避免：`signal.NotifyContext` + `srv.Shutdown`。

## 七、本章要点与练习

**要点**

- 模块取代 GOPATH，`go mod init/get/tidy` 三件套；
- `go f()` 启动 goroutine，`chan` 通信，运行时负责调度；
- HTTP 服务要设 `ReadHeaderTimeout` 与优雅退出；
- `-race` 必须常用，能抓出共享写；
- `CGO_ENABLED=0` 出静态二进制便于交付。

**练习**

1. 用 tar.gz 装 Go 1.23，验证 `go version` 与 `go env GOROOT`。
2. 写 hello 并用 `go build` 出二进制，`file` 看是否为静态链接。
3. 起 HTTP 服务，`curl` 两个端点，再用 `kill -TERM` 观察优雅退出日志。
4. 跑串行/并发对比程序，记录两次耗时。
5. 用 `-race` 复现数据竞争，再用 `atomic` 修好。
