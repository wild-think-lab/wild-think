---
title: go test -race：数据竞争怎么被发现、怎么定位
description: -race 靠什么原理抓竞争、开销多大、报告两段栈怎么读，CI 取舍、GORACE 配置与误报区分。
date: 2024-06-11
tags: [Go,并发,工程化]
---

### 起因：测试全绿，线上偶发的计数对不上

一个并发上报服务单测全部通过，线上却偶发出现计数器比预期少一截，重启后又恢复。代码里多个 goroutine 直接写同一个 map 和 int64，没有任何同步。这类问题在测试环境低并发下很难复现，等到高并发才冒头，而 Go 标准工具链里就有专门抓数据竞争的 `-race`。本篇讲清它的检测原理、怎么跑、报告怎么读、CI 和线上怎么取舍，以及怎么区分误报和真实竞争。

### -race 的检测原理：happens-before 与开销量级

`-race` 基于 ThreadSanitizer 思路实现，运行时给每个内存访问打 happen-before 关系记录：goroutine 创建、channel 收发、Mutex 加解锁、WaitGroup 等待这些同步点都会建立顺序关系。如果同一个变量在没有同步关系的情况下被两个 goroutine 同时访问，且至少有一方是写，就判定为数据竞争。

它不是静态扫描，而是在运行时插桩，所以能抓到静态分析看不到的动态竞争，但代价也实打实：CPU 开销大约翻倍量级，内存占用通常是普通构建的数倍到十倍量级，具体数值以官方文档和 `--help` 实测为准。正因为有开销，race 构建一般不进生产镜像，而是跑在测试和 CI 环节。

### 怎么跑：go test -race ./... 与 go run -race

最常用的是在测试里开 race：

```bash
# 当前模块所有包跑测试并开启竞争检测
go test -race ./...

# 只跑某个包、某个用例
go test -race ./internal/report -run TestConcurrentInc -v

# 本地临时复现一个 main 程序
go run -race ./cmd/collector
```

也可以先构建带 race 的二进制再执行：

```bash
go build -race -o collector-race ./cmd/collector
./collector-race
```

触发竞争需要真实并发走到那条路径，所以单测里要主动起多个 goroutine 反复跑；只串行调用的用例开了 race 也抓不到东西。

### 读报告：两个 goroutine 的栈、写位置与读位置

触发后报告分两段：一段是写操作所在的 goroutine 栈，一段是读（或另一次写）所在的 goroutine 栈，中间标出访问的变量和文件行号。典型片段：

```
WARNING: DATA RACE
Write at 0x00c00012a180 by goroutine 8:
  collector.Inc()
      /home/xxx/collector/counter.go:18 +0x45

Previous read at 0x00c00012a180 by goroutine 7:
  collector.Snapshot()
      /home/xxx/collector/counter.go:24 +0x38
```

定位顺序：先看两段栈各自在哪个函数、哪一行，再确认两边访问的是不是同一个变量。常见结论是写侧漏了锁、读侧没拿读锁，或者两个 goroutine 共享了本该独立的切片、map。报告里的 goroutine 编号不用记，重点是两段栈对应的代码路径。

### CI 里跑 race 的取舍，以及线上 GORACE 环境变量

CI 中是否全量开 race，要在检出能力和流水线时长之间权衡：全量 `go test -race ./...` 会让测试时长明显上升，内存占用也更高。常见做法是核心并发包必跑 race，外围包跑普通测试；或者在 nightly 任务里全量跑一遍 race。

线上一般不长期开 race，但临时排查时可以用 `GORACE` 环境变量控制行为：

```bash
# 发现竞争后把报告写到指定目录，而不是直接中断
GORACE="log_path=/var/log/race halt_on_error=0" ./collector
```

常用项：`halt_on_error` 控制发现竞争后是否退出；`log_path` 指定报告文件前缀；`history_size` 调整栈历史记录大小，遇到"栈被截断"的报告可以调大；`strip_path_prefix` 去掉路径前缀让日志更短。具体取值以 `GORACE` 官方说明为准。

### 误报与真实竞争怎么区分

race 检测器偶尔会把"看起来并发、实际有同步"的路径误报，更多见的是反过来：测试没走到并发路径，真实竞争漏报。区分时按下面几步：

- 核对两段栈之间是否真的缺少同步：channel、WaitGroup、Mutex、Once 任一建立了顺序，就不该再报。
- 检查是不是复用了临时对象：比如 sync.Pool 取出后没重置、切片被多个 goroutine 共享底层数组。
- 复现稳定性：真实竞争在高并发下反复出现，误报往往和特定时序、特定构建有关。
- 修完再跑：加锁或改成独立副本后重跑 `-race`，报告消失才算闭环；只在测试里 sleep 等待不算修复。

### 排查对照

| 现象 | 可能原因 | 处理方向 |
| --- | --- | --- | |
| 报告指向 map 并发读写 | 多 goroutine 共享 map 无锁 | 加 Mutex，或每个 goroutine 独立 map 最后合并 |
| 报告指向 int64 自增 | 普通 ++ 不是原子操作 | 换 atomic.AddInt64，或加锁 |
| 报告指向切片元素 | 共享底层数组追加 | 复制切片，明确所有权归属 |
| 测试里抓不到、线上才出 | 并发路径没被用例覆盖 | 补并发用例，多 goroutine 反复跑 |
| 报告栈被截断 | 历史记录不足 | 调大 GORACE history_size 再复现 |

### 本章要点

- -race 靠运行时记录 happen-before 关系抓竞争，不是静态扫描；有 CPU 和内存开销，不进生产镜像
- 命令是 go test -race ./...，也可 go run -race 或 go build -race；竞争要真实并发走到路径才会触发
- 报告分写侧和读侧两段栈，先对齐两边访问的变量和行号，再判断是漏锁还是共享越界
- CI 核心包必跑、外围包看时长取舍；线上临时排查用 GORACE 控制日志路径和是否中断
- 区分误报要看两段栈之间是否真缺同步；修完必须重跑 race 确认报告消失，sleep 等待不算修复
