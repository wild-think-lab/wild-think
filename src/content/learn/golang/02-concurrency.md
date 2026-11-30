---
title: goroutine 与 channel：并发不是多开线程
module: 熟练篇
summary: channel 的缓冲与阻塞语义、select 的随机性、context 怎么取消，以及最常见的三种死锁。
minutes: 55
---

## 一、先弄懂它是什么

**Go 的并发哲学是"不要通过共享内存来通信，而要通过通信来共享内存"。**

```
共享内存 + 锁  → 谁都能改，靠约定不出错
channel 传递   → 数据只有一个持有者，天然排队
```

**channel 的语义只有三条**，其它都是推论：

```
① 无缓冲 channel：发送阻塞直到有人接收（同步握手）
② 有缓冲（容量 n）：缓冲未满可发、非空可收；满/空时阻塞
③ close 后：接收返回零值 + ok=false；向已关闭的 channel 发送会 panic
```

**判据**：`send on closed channel` panic → 有多个发送者时，close 必须由"唯一的所有者"来做。

### 三种典型死锁

```
① 同一个 goroutine 里既发又收无缓冲 channel（自己等自己）
② 两个 goroutine 互等对方先发（循环等待）
③ 缓冲满了还在等消费者退出（消费者已 return）
```

Go 运行时会检测"所有 goroutine 都阻塞"并报 `fatal error: all goroutines are asleep - deadlock!`——**但这只在"全阻塞"时触发，部分死锁只会表现为超时**。

### select 的行为

```go
select {
case v := <-ch1:  ...
case ch2 <- x:    ...
case <-ctx.Done(): ...
default:          // 非阻塞分支
}
```

```
多个 case 同时就绪 → 随机选一个（不是按顺序！）
有 default → 变成非阻塞（都不就绪就走 default）
```

**这解释了"为什么我的优先级没生效"**：select 没有优先级语义，要优先级得写两层 select。

### context 的作用

```
ctx：跨 goroutine 传递"取消信号 + 超时 + 请求范围的值"
约定：ctx 作为第一个参数；不要存进 struct；WithValue 只放请求元数据
```

```go
ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
defer cancel()          // 必须调用，否则计时器泄漏
```

### 并发控制的三件套

| 需求 | 做法 |
| --- | --- |
| 限制并发数 | 带缓冲 channel 当信号量 |
| 等待一组任务完成 | `sync.WaitGroup` |
| 只执行一次初始化 | `sync.Once` |
| 保护共享计数 | `sync.Mutex` / `atomic` |
| 取消全部 | `context.WithCancel` |

## 二、动手：三种并发模式

```go
// patterns.go
package main

import (
	"context"
	"fmt"
	"sync"
	"time"
)

func worker(ctx context.Context, id int, jobs <-chan int, wg *sync.WaitGroup) {
	defer wg.Done()
	for {
		select {
		case <-ctx.Done():
			fmt.Printf("worker %d exit: %v\n", id, ctx.Err())
			return
		case j, ok := <-jobs:
			if !ok {
				fmt.Printf("worker %d done\n", id)
				return
			}
			time.Sleep(50 * time.Millisecond)   // 模拟处理
			fmt.Printf("worker %d handled %d\n", id, j)
		}
	}
}

func main() {
	ctx, cancel := context.WithCancel(context.Background())
	jobs := make(chan int, 10)
	var wg sync.WaitGroup

	for i := 1; i <= 3; i++ {
		wg.Add(1)
		go worker(ctx, i, jobs, &wg)
	}

	for j := 1; j <= 20; j++ {
		jobs <- j
	}
	close(jobs)          // 唯一所有者关闭：通知消费结束
	wg.Wait()

	cancel()             // 演示取消路径
}
```

```bash
go run patterns.go
```

**观察点**：3 个 worker 轮流消费 20 个任务；`close(jobs)` 后各 worker 收到 `ok=false` 正常退出——**这就是"优雅结束"的标准写法**。

再看"并发数限制"（信号量）：

```go
sem := make(chan struct{}, 5)   // 最多 5 个并发
for _, url := range urls {
    sem <- struct{}{}
    go func(u string) { defer func(){ <-sem }(); fetch(u) }(url)
}
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `fatal error: all goroutines are asleep` | 全阻塞死锁 | 谁该发/谁该收、缓冲容量 |
| `send on closed channel` panic | 多个所有者关闭 | 关闭责任是否唯一 |
| 程序卡住不退出 | `wg.Wait` 与发送互相等待 | `close` 位置、`Done` 调用 |
| 内存持续上涨 | goroutine 泄漏（阻塞在 channel/IO） | pprof goroutine 栈 |
| 计时器/内存不释放 | `cancel` 未调用 | `defer cancel()` |
| 取到的值总是同一个 | range 变量捕获（Go 1.22 前） | 显式传参或升级版本 |

## 四、五个坑

1. **`for range ch` 里以为会自动退出**：不 `close` 就永远等。
2. **`sync.WaitGroup` 传值**：副本计数器，`Wait` 永远等不到。
3. **用 `time.Sleep` 做同步**：机器一慢就随机失败，用 channel/WaitGroup。
4. **`context.WithValue` 存业务参数**：类型不安全且不可见，改显式参数。
5. **goroutine 里没有 recover**：一个 panic 打崩整个进程。

## 五、检查清单

```
[ ] channel 关闭责任唯一，且只关一次
[ ] 每个 `WithTimeout/WithCancel` 都有 `defer cancel()`
[ ] 并发数有上限（信号量/worker pool）
[ ] goroutine 内有 recover 与日志
[ ] 等待用 WaitGroup/errgroup，不用 sleep
[ ] 用 `-race` 跑测试
```
