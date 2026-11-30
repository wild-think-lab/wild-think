---
title: Go 的第一课：为什么它把并发写在语法里
module: 入门篇
summary: Go 的运行时、GMP 调度、interface 与值语义，先讲清"它凭什么简单"，再写第一个能跑的服务。
minutes: 45
---

## 一、先弄懂它是什么

**Go 的设计目标只有一句话：让"写并发服务"这件事不需要额外学习成本。**

```
C/C++：线程 + 锁 + 回调，语法上没有并发，全靠库和约定
Go   ：goroutine + channel 是语言内建，go f() 一行就起并发
```

### 三个"为什么"


```
① 为什么编译快：依赖图明确、不支持循环依赖、无模板展开爆炸
② 为什么部署简单：静态链接单二进制，不依赖 libc（默认 CGO 关闭时）
③ 为什么并发简单：goroutine 由运行时调度，用户态栈按需增长（初始 2KB）
```

### GMP 模型（理解 Go 性能的基础）

```
G = goroutine（任务）
M = machine（OS 线程）
P = processor（逻辑处理器，数量 = GOMAXPROCS，默认 = CPU 核数）

调度：P 从本地队列取 G 交给 M 执行；本地空则从全局队列/其它 P 偷（work stealing）
```

**这解释了几件事**：

```
① 开 100 万个 goroutine 不会崩（栈小且按需增长）
② 阻塞系统调用会占用 M，运行时会新建 M 接管 P（防止饿死）
③ GOMAXPROCS=1 时并行度就是 1，CPU 密集任务不会变快
```

### interface 是"方法集"，不是"继承"

```go
type Writer interface{ Write(p []byte) (int, error) }
```

```
任何类型只要实现了 Write 方法，就自动满足 Writer —— 无需声明"我实现它"
空接口 interface{}（any）任何值都满足
```

**判据**："这个类型实现了接口吗" 用编译错误回答：`var _ Writer = (*MyType)(nil)`。

### 值语义与指针

```
Go 的参数一律是值传递（拷贝）
struct 拷贝是逐字段复制（大结构体传参有成本）
slice/map/channel 是"描述符"：拷贝的是 header，底层数据仍共享
```

**这解释了"函数里 append 后外面看不到"**：slice 的 len 是拷贝的；底层数组可能被修改，但长度变化不回传。

## 二、动手：写第一个服务并看见并发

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
		ReadHeaderTimeout: 5 * time.Second,   // 防慢速攻击
	}
	log.Println("listen :8080")
	log.Fatal(srv.ListenAndServe())
}
```

```bash
go mod init example.com/demo && go run .
curl localhost:8080/healthz
for i in $(seq 1 50); do curl -s localhost:8080/info & done; wait
```

**观察点**：并发请求期间 `goroutines` 明显上涨（每个请求一个 goroutine），请求结束后回落。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| CPU 上不去 | 任务被串行化（锁/单 channel） | `go tool pprof`、锁竞争 |
| goroutine 数持续上涨 | 泄漏（阻塞在 channel/网络） | `runtime.NumGoroutine`、pprof goroutine |
| 部署包在别的机器跑不起来 | 依赖了 CGO/动态库 | `CGO_ENABLED=0` 重新编译 |
| 传大 struct 后性能差 | 值拷贝开销 | 改传指针 |
| `append` 后原 slice 长度不变 | 值语义 | 返回新 slice 而非原地改 |

## 四、五个坑

1. **不用 `go mod`**：无版本锁定，CI 与本地依赖不同。
2. **`log.Fatal` 写在 handler 里**：一个请求出错直接退出整个进程。
3. **不开 `ReadHeaderTimeout`**：慢速连接耗尽资源。
4. **把 `interface{}` 到处用**：类型断言满天飞，可读性崩。
5. **以为 goroutine 便宜就无限起**：没有背压，内存与下游一起被打爆。

## 五、检查清单

```
[ ] 有 go.mod / go.sum，依赖锁版本
[ ] 服务设置读写超时与最大请求体
[ ] 关键路径不 `log.Fatal`，错误逐层返回
[ ] 大结构体传指针，小结构体传值
[ ] 用 `go vet` 与 `gofmt` 进 CI
```
