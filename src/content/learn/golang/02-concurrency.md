---
title: goroutine 与 channel：并发不是多开线程
module: 熟练篇
summary: channel 的缓冲与阻塞语义、select 的随机性、context 怎么取消，以及最常见的三种死锁。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「golang」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

**Go 的并发哲学是"不要通过共享内存来通信，而要通过通信来共享内存"。**

```
共享内存 + 锁 → 谁都能改，靠约定不出错
channel 传递  → 数据只有一个持有者，天然排队
```

### channel 语义三条

```
① 无缓冲：发送阻塞直到有人接收（同步握手）
② 有缓冲（容量 n）：缓冲未满可发、非空可收；满/空时阻塞
③ close 后：接收返回零值 + ok=false；向已关闭 channel 发送会 panic
```

判据：`send on closed channel` panic，说明有多个发送者时关闭责任不唯一；close 必须由唯一所有者做。

### 三种关闭约定

```
① 发送方关闭：发送方知道何时发完，close 通知消费方结束（最常用）
② 用 done 信号：消费方通过另一个 stop channel 通知退出，不关闭数据 channel
③ 不关闭：靠 context 取消退出，channel 随 goroutine 回收
```

判据：多发送者不要由接收方关闭；不确定谁发完时，用 done 信号或 ctx 取消，避免向关闭 channel 发送。

### 三种典型死锁

```
① 同一 goroutine 既发又收无缓冲 channel（自己等自己）
② 两个 goroutine 互等对方先发（循环等待）
③ 缓冲满了还等消费者退出（消费者已 return）
```

运行时只在"所有 goroutine 都阻塞"时报 `fatal error: all goroutines are asleep - deadlock!`；部分死锁只表现为超时，不触发该报错。

### select 与 context 超时

```go
select {
case v := <-ch1:  ...
case <-ctx.Done(): ...
default:          // 非阻塞分支
}
```

多个 case 同时就绪随机选一个，不按顺序；有 default 即非阻塞。优先级要写两层 select。context 跨 goroutine 传取消信号、超时与请求元数据，作为第一个参数，不存进 struct。

```go
base := context.Background()
ctx, cancel := context.WithTimeout(base, 3*time.Second)
defer cancel()   // 必须调用，否则计时器泄漏
```

### Mutex 与 channel 的取舍

```
channel：传递所有权与数据流，适合生产-消费、通知、并发信号量
Mutex/atomic：保护共享计数与临界区，适合纯内存状态互斥
```

判据：数据要流动、要排队用 channel；只是多个 goroutine 改同一变量用 Mutex/atomic，不必为加锁硬套 channel。

### 泄漏 goroutine 的堆栈判读

goroutine 阻塞在 channel 收发、IO 或锁上且无人唤醒，就泄漏。pprof goroutine 栈看每个 goroutine 停在哪一行：阻塞在 `chan send`/`chan receive` 对应 channel 无对端；长期堆积即泄漏。

一套合格的 Go 并发理解与一套不合格的，差别在关闭约定清楚、取消有路径、锁与 channel 选对：

- 合格：关闭责任唯一，ctx 配 defer cancel，并发有上限，共享状态用 Mutex，泄漏看堆栈定位。
- 不合格：多发送者关闭 channel，靠 sleep 同步，WaitGroup 传值，ctx 不 cancel，goroutine 无 recover。

**底线：关闭责任唯一；取消走 context 并 defer cancel；数据流用 channel、互斥用 Mutex；并发有上限；泄漏看 pprof 堆栈；测试跑 -race。**

## 二、动手：三种并发模式

1. worker pool 消费任务，发送方关闭通知结束：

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
			time.Sleep(50 * time.Millisecond)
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
	close(jobs)
	wg.Wait()
	cancel()
}
```

```
$ go run patterns.go
worker 1 handled 1
worker 2 handled 2
worker 3 handled 3
...
worker 1 done
```

预期：3 个 worker 轮流消费；`close(jobs)` 后各 worker 收到 `ok=false` 正常退出。

2. 用 -race 跑测试，观察竞态报告：

```
$ go test -race ./...
WARNING: DATA RACE
Read at 0x00c0000a0120 by goroutine 7:
  main.increment()
Previous write at 0x00c0000a0120 by goroutine 6:
```

预期：存在共享变量未加锁时，-race 报读写冲突位置；加 Mutex 或 atomic 后报告消失。

3. 限制并发数的信号量与超时取消：

```go
sem := make(chan struct{}, 5)   // 最多 5 个并发
for _, url := range urls {
    sem <- struct{}{}
    go func(u string) { defer func(){ <-sem }(); fetch(u) }(url)
}

parent, stop := context.WithCancel(context.Background())
defer stop()
ctx, cancel := context.WithTimeout(parent, 3*time.Second)
defer cancel()
select {
case res := <-result:
    _ = res
case <-ctx.Done():
    fmt.Println("timeout")
}
```

预期：并发不超过 5；超时路径由 ctx.Done 触发，不依赖 sleep 等待。

**演练要求**：关闭责任唯一；worker pool 优雅退出；ctx 配 defer cancel；信号量限并发；-race 复现并消除竞态；Mutex 与 channel 按场景选；泄漏 goroutine 会看 pprof 堆栈。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| all goroutines are asleep | 全阻塞死锁 | 谁该发/谁该收、缓冲容量 |
| send on closed channel panic | 多个所有者关闭 channel | 关闭责任是否唯一 |
| 程序卡住不退出 | wg.Wait 与发送互相等待 | close 位置与 Done 调用 |
| 内存持续上涨 | goroutine 泄漏阻塞在 channel/IO | pprof goroutine 栈 |
| 计时器/内存不释放 | cancel 未调用 | 是否 defer cancel() |
| -race 报读写冲突 | 共享变量未加锁 | 临界区是否用 Mutex/atomic |
| 取到的值总是同一个 | range 变量捕获 | 显式传参或升级版本 |
| select 优先级没生效 | 多就绪随机选择 | 是否需要两层 select |

## 四、五个坑

1. **for range ch 以为会自动退出**
   现象：不 close 就永远阻塞等待。
   原因：没有结束信号通知消费方。
   怎么避免：发送方 close，或用 done 信号/ctx 取消退出。

2. **WaitGroup 传值**
   现象：副本计数器，Wait 永远等不到。
   原因：结构体按值拷贝，计数不共享。
   怎么避免：传 `*sync.WaitGroup`，Add 在启动 goroutine 前。

3. **用 time.Sleep 做同步**
   现象：机器一慢就随机失败。
   原因：等待时长靠猜，不是事件驱动。
   怎么避免：用 channel 或 WaitGroup/errgroup 等待完成。

4. **context.WithValue 存业务参数**
   现象：类型不安全、链路不可见。
   原因：ctx 只放请求元数据。
   怎么避免：业务参数改显式函数参数。

5. **goroutine 里没有 recover**
   现象：一个 panic 打崩整个进程。
   原因：子 goroutine  panic 无人捕获。
   怎么避免：关键 goroutine 入口加 recover 并记日志。

## 五、检查清单

```
[ ] channel 关闭责任唯一且只关一次
[ ] 多发送者用 done 信号或 ctx，不关数据 channel
[ ] 每个 WithTimeout/WithCancel 都有 defer cancel()
[ ] 并发数有上限（信号量/worker pool）
[ ] 共享状态用 Mutex/atomic，数据流用 channel
[ ] 等待用 WaitGroup/errgroup，不用 sleep
[ ] goroutine 内有 recover 与日志
[ ] 用 -race 跑测试并消除报告
[ ] 泄漏 goroutine 会看 pprof 堆栈定位
[ ] select 优先级需求用两层 select 实现
```
