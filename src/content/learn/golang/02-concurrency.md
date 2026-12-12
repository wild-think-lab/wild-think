---
title: goroutine 与 channel：并发不是多开线程（手把手）
module: 核心篇
summary: 从"起了一万个 goroutine 也没炸"讲起，先讲 GMP 调度与栈增长，再逐个动手：无缓冲/有缓冲 channel 的行为差异、select 多路复用与超时、context 取消传播、sync 三件套（Mutex/WaitGroup/Once）、worker pool 与 errgroup，最后用 -race 与 pprof 各抓一次问题。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 自带源没有 Go，用官方 tar.gz；Rocky 用 `dnf install golang`（版本旧）；Ubuntu 用 `apt install golang-go`。**`errgroup` 需 `go get golang.org/x/sync/errgroup`，拉不到就配 GOPROXY**。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 |
| --- | --- |
| Go | 1.21+ |
| 模块代理 | 已配 `GOPROXY` |
| 工具 | `go`、`curl`（可选） |

```bash
go version
go env GOPROXY
mkdir -p ~/go-lab/conc2 && cd ~/go-lab/conc2 && go mod init example.com/conc2
# 预期：go1.21+，GOPROXY 非空
```

## 一、先弄懂：G / M / P 与 channel 的两种形态

### 调度模型（一句话版）

```
G（goroutine）── 挂在 ──► P（逻辑处理器，数量=GOMAXPROCS）── 由 ──► M（OS 线程）执行
```

| 概念 | 说明 | 你要关心的 |
| --- | --- | --- |
| G | 协程，初始栈约 2KB，按需增长 | 可以开十万个 |
| P | 逻辑处理器 | `GOMAXPROCS` 默认=核数 |
| M | OS 线程 | 阻塞系统调用会新建 M |
| 抢占 | 1.14+ 基于信号抢占 | 长循环不会饿死别的 G |

**"并发不是多开线程"的含义**：1 万个 goroutine 可能只跑在 8 个线程上，切换在用户态完成，代价远低于线程切换。

### channel 两种形态

| 类型 | 行为 | 典型用途 |
| --- | --- | --- |
| 无缓冲 `make(chan T)` | 发送与接收必须同时就绪（同步握手） | 精确同步、信号 |
| 有缓冲 `make(chan T, n)` | 缓冲未满可发、非空可收 | 解耦、限流、批量 |

**四条铁律**（不遵守必 panic 或死锁）：

1. 向 nil channel 发送/接收 → 永久阻塞；
2. 向已关闭 channel 发送 → panic；
3. 关闭已关闭 channel → panic；
4. 从已关闭 channel 接收 → 立即返回零值（用 `v, ok := <-ch` 区分）。

**发送方负责关闭**，接收方永远不要关。

## 二、动手 A：channel 的四种行为

### 第 1 步：无缓冲 = 同步握手

```bash
cat > a1.go <<'EOF'
package main

import (
	"fmt"
	"time"
)

func main() {
	ch := make(chan string) // 无缓冲

	go func() {
		fmt.Println("发送前", time.Now().Format("05.000"))
		ch <- "ping"
		fmt.Println("发送完成", time.Now().Format("05.000"))
	}()

	time.Sleep(300 * time.Millisecond)
	fmt.Println("准备接收", time.Now().Format("05.000"))
	fmt.Println("收到:", <-ch)
	time.Sleep(200 * time.Millisecond)
}
EOF
go run a1.go
# 预期：发送前与发送完成时间差 ≈300ms（等接收方就绪）
```

### 第 2 步：有缓冲 = 异步到容量为止

```bash
cat > a2.go <<'EOF'
package main

import "fmt"

func main() {
	ch := make(chan int, 2)
	ch <- 1
	ch <- 2
	fmt.Println("缓冲已满，长度:", len(ch), "容量:", cap(ch))
	select {
	case ch <- 3:
		fmt.Println("第三个进去了")
	default:
		fmt.Println("第三个被拒（缓冲满）")
	}
	fmt.Println(<-ch, <-ch)
}
EOF
go run a2.go
# 预期：长度 2 容量 2 / 第三个被拒 / 1 2
```

**`select + default` 是非阻塞发送/接收的标准写法**。

### 第 3 步：关闭与 range

```bash
cat > a3.go <<'EOF'
package main

import "fmt"

func producer(n int, out chan<- int) {
	defer close(out) // 发送方关闭
	for i := 1; i <= n; i++ {
		out <- i * i
	}
}

func main() {
	ch := make(chan int)
	go producer(4, ch)
	for v := range ch { // 关闭后自动结束
		fmt.Println("收到", v)
	}

	ch2 := make(chan int, 1)
	ch2 <- 42
	close(ch2)
	v, ok := <-ch2
	fmt.Println(v, ok)
	v, ok = <-ch2
	fmt.Println(v, ok) // 零值 + false
}
EOF
go run a3.go
# 预期：1 4 9 16 / 42 true / 0 false
```

### 第 4 步：单向 channel 与"只读/只写"签名

```bash
cat > a4.go <<'EOF'
package main

import "fmt"

func gen(out chan<- int) { // 只能发
	for i := 0; i < 3; i++ {
		out <- i
	}
	close(out)
}

func sum(in <-chan int) int { // 只能收
	t := 0
	for v := range in {
		t += v
	}
	return t
}

func main() {
	ch := make(chan int)
	go gen(ch)
	fmt.Println("sum =", sum(ch))
}
EOF
go run a4.go
# 预期：sum = 3
```

**签名里用单向是编译期约束**，能防"接收方误关 channel"。

## 三、动手 B：select、超时与 context

### 第 1 步：select 多路复用

```bash
cat > b1.go <<'EOF'
package main

import (
	"fmt"
	"time"
)

func main() {
	a := make(chan string)
	b := make(chan string)

	go func() { time.Sleep(120 * time.Millisecond); a <- "A 到了" }()
	go func() { time.Sleep(80 * time.Millisecond); b <- "B 到了" }()

	for i := 0; i < 2; i++ {
		select {
		case v := <-a:
			fmt.Println(v)
		case v := <-b:
			fmt.Println(v)
		}
	}
}
EOF
go run b1.go
# 预期：先 B 到了，再 A 到了
```

**多个 case 同时就绪时随机选一个**，不要依赖顺序。

### 第 2 步：超时（time.After）

```bash
cat > b2.go <<'EOF'
package main

import (
	"fmt"
	"time"
)

func slow() <-chan string {
	ch := make(chan string, 1)
	go func() { time.Sleep(500 * time.Millisecond); ch <- "结果" }()
	return ch
}

func main() {
	select {
	case v := <-slow():
		fmt.Println("拿到:", v)
	case <-time.After(200 * time.Millisecond):
		fmt.Println("超时，放弃等待")
	}
}
EOF
go run b2.go
# 预期：超时，放弃等待
```

**`time.After` 每次都会创建一个定时器**，热路径用 `time.NewTimer` + `Stop` 复用。

### 第 3 步：context 取消传播

```bash
cat > b3.go <<'EOF'
package main

import (
	"context"
	"fmt"
	"time"
)

func child(ctx context.Context, name string) {
	select {
	case <-ctx.Done():
		fmt.Printf("%s 收到取消: %v\n", name, ctx.Err())
	case <-time.After(2 * time.Second):
		fmt.Printf("%s 正常完成\n", name)
	}
}

func main() {
	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancel()

	done := make(chan struct{})
	go func() {
		child(ctx, "worker-1")
		child(ctx, "worker-2")
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		fmt.Println("整体超时兜底")
	}
	fmt.Println("主流程结束")
}
EOF
go run b3.go
# 预期：worker-1、worker-2 都打印"收到取消: context deadline exceeded"
```

**`context` 是树状传播**：父取消，所有子孙的 `Done()` 都关闭。

### 第 4 步：用 ctx 控制 HTTP 请求

```bash
cat > b4.go <<'EOF'
package main

import (
	"context"
	"fmt"
	"net/http"
	"time"
)

func main() {
	ctx, cancel := context.WithTimeout(context.Background(), 800*time.Millisecond)
	defer cancel()

	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "https://example.com", nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		fmt.Println("请求失败:", err)
		return
	}
	defer resp.Body.Close()
	fmt.Println("状态码:", resp.StatusCode)
}
EOF
go run b4.go
# 预期：正常返回 200，或超时打印 context deadline exceeded（取决于网络）
```

**`NewRequestWithContext`** 才能让超时真正中断连接；只设 `Client.Timeout` 也行，但不能传播取消。

## 四、动手 C：同步原语与 worker pool

### 第 1 步：Mutex / RWMutex

```bash
cat > c1.go <<'EOF'
package main

import (
	"fmt"
	"sync"
	"time"
)

type Counter struct {
	mu sync.Mutex
	n  int
}

func (c *Counter) Inc() { c.mu.Lock(); defer c.mu.Unlock(); c.n++ }
func (c *Counter) Get() int { c.mu.Lock(); defer c.mu.Unlock(); return c.n }

type Cache struct {
	mu sync.RWMutex
	m  map[string]string
}

func (c *Cache) Get(k string) (string, bool) {
	c.mu.RLock(); defer c.mu.RUnlock()
	v, ok := c.m[k]
	return v, ok
}
func (c *Cache) Set(k, v string) { c.mu.Lock(); defer c.mu.Unlock(); c.m[k] = v }

func main() {
	c := &Counter{}
	var wg sync.WaitGroup
	for i := 0; i < 1000; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); c.Inc() }()
	}
	wg.Wait()
	fmt.Println("count =", c.Get())

	cache := &Cache{m: map[string]string{}}
	cache.Set("a", "1")
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if v, ok := cache.Get("a"); ok {
				_ = v
			}
		}()
	}
	wg.Wait()
	_ = time.Now()
	fmt.Println("cache ok")
}
EOF
go run -race c1.go
# 预期：count = 1000 / cache ok，无 DATA RACE
```

### 第 2 步：Once 与单例初始化

```bash
cat > c2.go <<'EOF'
package main

import (
	"fmt"
	"sync"
	"time"
)

var (
	once sync.Once
	cfg  string
)

func loadCfg() string {
	once.Do(func() {
		time.Sleep(100 * time.Millisecond) // 模拟昂贵初始化
		cfg = "loaded-once"
		fmt.Println("初始化执行了一次")
	})
	return cfg
}

func main() {
	var wg sync.WaitGroup
	for i := 0; i < 5; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); _ = loadCfg() }()
	}
	wg.Wait()
}
EOF
go run c2.go
# 预期：只打印一次"初始化执行了一次"
```

### 第 3 步：worker pool + errgroup

```bash
cat > c3.go <<'EOF'
package main

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"
)

type job struct{ id int }

func worker(ctx context.Context, js <-chan job, results chan<- string, wg *sync.WaitGroup) {
	defer wg.Done()
	for {
		select {
		case <-ctx.Done():
			return
		case j, ok := <-js:
			if !ok {
				return
			}
			if j.id == 7 {
				results <- fmt.Sprintf("job %d 失败", j.id)
				continue
			}
			time.Sleep(100 * time.Millisecond)
			results <- fmt.Sprintf("job %d 完成", j.id)
		}
	}
}

func main() {
	const nWorkers, nJobs = 3, 10
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	jobs := make(chan job)
	results := make(chan string, nJobs)

	var wg sync.WaitGroup
	for i := 0; i < nWorkers; i++ {
		wg.Add(1)
		go worker(ctx, jobs, results, &wg)
	}

	go func() {
		for i := 1; i <= nJobs; i++ {
			jobs <- job{i}
		}
		close(jobs)
	}()

	go func() { wg.Wait(); close(results) }()

	for r := range results {
		fmt.Println(r)
	}
	fmt.Println("全部结束")

	_ = errors.New("demo")
}
EOF
go run -race c3.go
# 预期：10 行结果（job 7 失败），"全部结束"，无 DATA RACE
```

**固定 worker 数 + 无缓冲 jobs**：天然背压，Producer 会被消费者速度限制。

### 第 4 步：errgroup（更省的写法）

```bash
go get golang.org/x/sync/errgroup 2>&1 | tail -2
cat > c4.go <<'EOF'
package main

import (
	"context"
	"errors"
	"fmt"

	"golang.org/x/sync/errgroup"
)

func task(ctx context.Context, id int) error {
	if id == 3 {
		return errors.New("task 3 出错")
	}
	fmt.Println("task", id, "ok")
	return nil
}

func main() {
	g, ctx := errgroup.WithContext(context.Background())
	g.SetLimit(2) // 并发上限

	for i := 1; i <= 5; i++ {
		id := i
		g.Go(func() error { return task(ctx, id) })
	}

	if err := g.Wait(); err != nil {
		fmt.Println("整体失败:", err)
	} else {
		fmt.Println("全部成功")
	}
}
EOF
go run c4.go
# 预期：部分 task ok，"整体失败: task 3 出错"（ctx 取消后其余可能不执行）
```

**`errgroup` 的三个好处**：自动收集第一个错误、自动取消同组其它任务、`SetLimit` 限并发。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `all goroutines are asleep - deadlock!` | 无接收方还阻塞发送 | 检查 channel 配对 |
| `send on closed channel` | 发送方关了却还在发 | 谁关谁负责 |
| `close of closed channel` | 多个 goroutine 都 close | 用 `sync.Once` 关 |
| 内存一直涨 | channel 无缓冲且生产太快 | 加缓冲/限流 |
| 程序不退出 | `wg.Wait()` 少 `Done` | 检查 `defer wg.Done()` |
| `DATA RACE` | 共享变量无锁 | `-race` 指向的行 |
| 超时不生效 | 没把 ctx 传下去 | 全链路传 ctx |
| 并发数失控 | 无 `SetLimit`/信号量 | 加 sem 或 errgroup |

## 六、五个坑

1. **忘记关闭导致 `range` 卡住**
   现象：`for v := range ch` 永不结束。
   怎么避免：发送方 `defer close(ch)`。

2. **接收方去 close**
   现象：多个接收者时 panic。
   怎么避免：只由发送方关闭。

3. **用 `time.After` 在热循环里**
   现象：定时器泄漏、GC 压力大。
   怎么避免：复用 `time.Timer`。

4. **不加 `-race` 就上生产**
   现象：偶发数据错乱，难复现。
   怎么避免：CI 里跑 `go test -race ./...`。

5. **goroutine 泄漏**
   现象：内存与 goroutine 数持续增长。
   怎么避免：每个 goroutine 都必须有退出路径（ctx/close）。

## 七、本章要点与练习

**要点**

- GMP 模型：goroutine 轻量，由 P 调度到 M；
- 无缓冲同步握手，有缓冲解耦；
- 只由发送方 close，接收方用 `v, ok` 判断；
- `select` 做多路与超时，`context` 做取消传播；
- 固定 worker + `errgroup` 是生产常用组合。

**练习**

1. 写一个无缓冲与有缓冲的对比程序，打印时间差。
2. 用 `select` + `time.After` 实现一个 200ms 超时的调用。
3. 用 `context.WithCancel` 让 3 个 worker 在主流程取消时全部退出。
4. 用 `sync.WaitGroup` + `Mutex` 做 1000 次自增，`-race` 验证无警告。
5. 用 `errgroup.SetLimit(2)` 跑 6 个任务，故意让一个失败，观察取消行为。
