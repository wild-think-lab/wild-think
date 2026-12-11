---
title: Go 的第一课：为什么它把并发写在语法里
module: 入门篇
summary: Go 的运行时、GMP 调度、interface 与值语义，先讲清"它凭什么简单"，再写第一个能跑的服务。
minutes: 45
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「golang」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

**Go 的设计目标只有一句话：让"写并发服务"这件事不需要额外学习成本。** 这一章把并发写进语法这件事讲透：goroutine 与 channel 的最小可用例子、共享变量不加锁的竞态怎么复现、`context` 怎么取消，再补一点运行时调度、接口与值语义的基础。

```
C/C++：线程 + 锁 + 回调，语法上没有并发，全靠库和约定
Go   ：goroutine + channel 是语言内建，go f() 一行就起并发
```

### goroutine 与 channel 最小例子

goroutine 是由 Go 运行时调度的轻量级执行单元，初始栈很小（2KB）且按需增长；channel 是 goroutine 之间传值与同步的通道。最小可用结构：起一个 goroutine 干活，用 channel 把结果或完成信号发回主 goroutine。

```go
func worker(id int, in <-chan string, out chan<- string) {
    for msg := range in {
        out <- fmt.Sprintf("worker %d got %s", id, msg)
    }
}
```

`range in` 在通道关闭后自动退出；发送方关闭 channel，接收方才知道没有更多消息。这是 Go 里最常见的协作模式：不手动等线程结束，靠通道传递完成信号。

### 共享变量不加锁会怎样

多个 goroutine 同时读写同一个变量，没有同步就存在竞态：编译器与 CPU 可以重排指令，读写交错后结果不确定。`go test -race` 会在运行时检测到这种数据竞争并打印冲突栈。

### GMP 调度（理解并发性能的基础）

```
G = goroutine（任务）
M = machine（OS 线程）
P = processor（逻辑处理器，数量 = GOMAXPROCS，默认 = CPU 核数）

调度：P 从本地队列取 G 交给 M 执行；本地空则从全局队列或其它 P 偷（work stealing）
```

这解释了几件事：开大量 goroutine 不会崩（栈小且按需增长）；阻塞系统调用会占用 M，运行时新建 M 接管 P 防止饿死；`GOMAXPROCS=1` 时并行度就是 1，CPU 密集任务不会变快。

### interface 是方法集，不是继承

```go
type Writer interface{ Write(p []byte) (int, error) }
```

任何类型只要实现了 `Write` 方法就自动满足 Writer，无需声明"我实现它"；空接口 `any` 任何值都满足。判断一个类型是否实现接口，用编译期断言：`var _ Writer = (*MyType)(nil)`。

### 值语义与指针

Go 参数一律是值传递（拷贝）：struct 逐字段复制，大结构体传参有成本；slice/map/channel 是描述符，拷贝的是 header，底层数据仍共享。这解释了"函数里 append 后外面看不到"：slice 的 len 是拷贝的，长度变化不回传，需要返回新 slice。

一套合格的 Go 入门理解与一套不合格的，差别在并发模型清楚、竞态可被工具发现、值语义不混淆：

- 合格：goroutine 与 channel 配合同步，共享状态有锁或通道保护，用 `-race` 验证，大结构体传指针。
- 不合格：以为 goroutine 免费就无限起，共享变量裸奔，把 slice header 当底层数组，handler 里 `log.Fatal` 退整个进程。

**底线：并发靠 channel 或显式同步保护共享状态；goroutine 要有退出与背压；值拷贝与指针的边界分清；错误逐层返回，不在请求处理里退出进程。**

## 二、动手：写第一个服务，复现竞态并跑 race 检测

1. 写一个最小 HTTP 服务，每个请求一个 goroutine，暴露健康检查与运行时信息：

```go
// main.go
package main

import (
    "encoding/json"
    "log"
    "net/http"
    "runtime"
    "time"
)

func main() {
    mux := http.NewServeMux()
    mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
        w.Write([]byte("ok"))
    })
    mux.HandleFunc("/info", func(w http.ResponseWriter, r *http.Request) {
        json.NewEncoder(w).Encode(map[string]any{
            "goroutines": runtime.NumGoroutine(),
            "cpus":       runtime.GOMAXPROCS(0),
            "time":       time.Now().Format(time.RFC3339),
        })
    })

    srv := &http.Server{
        Addr:              ":8080",
        Handler:           mux,
        ReadHeaderTimeout: 5 * time.Second,
    }
    log.Println("listen :8080")
    log.Fatal(srv.ListenAndServe())
}
```

2. 初始化模块并运行，观察并发请求期间 goroutine 数上涨后回落：

```
$ go mod init example.com/demo && go run .
listen :8080

$ curl -s localhost:8080/info
{"cpus":8,"goroutines":7,"time":"2026-12-03T15:20:11+08:00"}
```

预期：并发请求期间 `goroutines` 明显上涨，请求结束后回落；`ReadHeaderTimeout` 防止慢速连接耗尽资源。

3. 写一段共享计数的竞态示例，用 `-race` 复现数据竞争：

```go
// race_test.go
package main

import "testing"

func TestCounter(t *testing.T) {
    var n int
    done := make(chan struct{})
    for i := 0; i < 100; i++ {
        go func() { n++; done <- struct{}{} }()
    }
    for i := 0; i < 100; i++ { <-done }
    if n != 100 { t.Fatalf("n=%d", n) }
}
```

```
$ go test -race -run TestCounter .
================ WARNING: DATA RACE
Read at 0x00c0000b8128 by goroutine 7:
  main.TestCounter.func1()
      race_test.go:8
Previous write at 0x00c0000b8128 by goroutine 6:
  main.TestCounter.func1()
      race_test.go:8
--- FAIL: TestCounter
```

预期：`-race` 报出读写冲突位置；结果 `n` 常常小于 100。修复用 `sync.Mutex` 保护计数，或用 channel 串行累加。

4. 用 `context` 控制取消：派生的 goroutine 监听 `ctx.Done()`，父级取消时及时退出，避免 goroutine 泄漏：

```go
ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
defer cancel()
go func() {
    select {
    case <-ctx.Done():
        return
    case work := <-jobCh:
        handle(work)
    }
}()
```

**演练要求**：服务有读写超时；并发协作靠 channel 或同步原语；共享状态经 `-race` 验证；goroutine 有退出路径；大结构体传指针；错误逐层返回不在 handler 退出进程。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| CPU 上不去 | 任务被串行化（锁/单 channel） | 锁竞争、通道是否成为瓶颈 |
| goroutine 数持续上涨 | 泄漏（阻塞在 channel/网络） | NumGoroutine 趋势与 pprof goroutine |
| `-race` 报 DATA RACE | 共享变量无同步读写 | 冲突栈位置与保护方式 |
| 部署包在别的机器跑不起来 | 依赖了 CGO/动态库 | CGO_ENABLED 与动态链接情况 |
| 传大 struct 后性能差 | 值拷贝开销 | 是否应改传指针 |
| append 后原 slice 长度不变 | 值语义，len 未回传 | 是否返回了新 slice |
| 派生 goroutine 不退出 | 没有取消信号 | context.Done 与退出路径 |
| 一个请求出错退出整个进程 | handler 里用了 log.Fatal | 错误是否逐层返回 |

## 四、五个坑

1. **以为 goroutine 便宜就无限起**
   现象：没有背压，内存与下游一起被打爆。
   原因：轻量不等于免费，goroutine 仍占栈与调度资源。
   怎么避免：用 worker 池或带缓冲通道限制并发，下游有配额时先做背压。

2. **共享变量裸奔不加同步**
   现象：偶发计数不对、状态错乱，难以复现。
   原因：多 goroutine 同时读写，存在数据竞争。
   怎么避免：共享状态用 mutex 保护或通过 channel 传递，CI 跑 `go test -race`。

3. **handler 里调 log.Fatal**
   现象：一个请求出错，整个服务进程退出。
   原因：`Fatal` 会调用 `os.Exit`，结束整个进程。
   怎么避免：错误返回给上层记录，handler 内只写错误响应。

4. **不传 context 导致取消传不下去**
   现象：请求已超时，后台 goroutine 还在跑。
   原因：派生任务没有监听取消信号。
   怎么避免：请求链路传 `context.Context`，goroutine 监听 `ctx.Done()` 退出。

5. **把 slice header 当底层数组**
   现象：函数内 append 后外部长度不变，以为被修改。
   原因：slice 传参拷贝的是 header，len 变化不回传。
   怎么避免：需要改变长度时返回新 slice，大切片按需传指针。

## 五、检查清单

```
[ ] 有 go.mod / go.sum，依赖锁版本
[ ] 服务设置读写超时与最大请求体
[ ] 并发协作有 channel 或显式同步保护共享状态
[ ] 关键路径跑过 go test -race，无数据竞争
[ ] 派生 goroutine 有 context 取消与退出路径
[ ] 大结构体传指针，小结构体传值
[ ] 错误逐层返回，handler 内不调 log.Fatal
[ ] 并发上限有背压，不无限起 goroutine
[ ] 用 go vet 与 gofmt 进 CI
[ ] 服务退出与资源释放路径明确
```
