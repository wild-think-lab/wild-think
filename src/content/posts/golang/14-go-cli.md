---
title: 用 Go 写运维 CLI：不引框架的最小做法
description: 只用标准库 flag 写出带子命令、帮助、中断信号与退出码约定的运维小工具，讲清什么时候不必上 cobra。
date: 2024-05-02
tags: [Go, CLI, 运维, 工具]
---

### 起因：一个巡检工具要拆成三个命令

值班时经常需要在跳板机上跑小段脚本：看服务状态、重启某个实例、把一批主机的指标汇总出来。脚本越攒越多，参数靠手工拼字符串，`-h` 时打印的帮助散落在不同函数里，退出码也没统一——成功返回 0，找不到实例返回 1，参数写错有时也返回 1，排障时分不清是业务失败还是调用方传错了。

这类工具的核心诉求很朴素：参数解析清楚、帮助能看、中断能收住、退出码有约定。标准库 `flag` 足够覆盖，不必一上来就引入第三方 CLI 框架。

### flag 能解析什么：字符串、布尔、时长

`flag` 包提供了三类常用参数定义：`flag.String` 取字符串，`flag.Bool` 取布尔开关，`flag.Duration` 直接解析 `10s`、`2m30s` 这种时长值。解析入口是 `flag.Parse()`，之后用返回的指针取值。未定义的参数、非法时长会在解析阶段报错并打印帮助，进程退出码为 2。

```go
package main

import (
	"flag"
	"fmt"
	"os"
	"time"
)

func main() {
	host := flag.String("host", "127.0.0.1", "目标主机")
	timeout := flag.Duration("timeout", 5*time.Second, "单次探测超时")
	verbose := flag.Bool("verbose", false, "打印详细日志")
	flag.Parse()

	if *verbose {
		fmt.Fprintf(os.Stderr, "host=%s timeout=%s\n", *host, *timeout)
	}
	fmt.Println("target:", *host)
}
```

运行时参数顺序不敏感，`--host` 与 `-host` 在 `flag` 里等价；布尔参数可以写成 `-verbose`，也可以写成 `-verbose=true`。剩下的位置参数从 `flag.Args()` 取，`flag.Arg(0)` 是第一个。

### 子命令：用 NewFlagSet 拆 status 与 restart

当工具长成 `app status`、`app restart` 这种形态，根命令不再直接解析参数，而是先看 `os.Args[1]` 是不是子命令，再为每个子命令建一个 `flag.NewFlagSet`。每个 FlagSet 有自己的参数集合和帮助文本，互不干扰。

```go
package main

import (
	"flag"
	"fmt"
	"os"
)

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}

	switch os.Args[1] {
	case "status":
		fs := flag.NewFlagSet("status", flag.ExitOnError)
		instance := fs.String("instance", "", "实例名")
		fs.Parse(os.Args[2:])
		fmt.Println("status of", *instance)
	case "restart":
		fs := flag.NewFlagSet("restart", flag.ExitOnError)
		force := fs.Bool("force", false, "强制重启")
		fs.Parse(os.Args[2:])
		fmt.Println("restart, force:", *force)
	default:
		usage()
		os.Exit(2)
	}
}

func usage() {
	fmt.Fprintln(os.Stderr, "usage: app <status|restart> [flags]")
}
```

`flag.ExitOnError` 表示参数出错时框架直接退出；如果想自己处理错误，可以换成 `flag.ContinueOnError`，再判断 `fs.Parse` 的返回值。`os.Args` 第一个元素是程序自身路径，子命令判断要从下标 1 开始。

### 帮助与退出码：让调用方能程序化判断

默认帮助由 `flag.Usage` 生成，指向 `flag.CommandLine`。需要自定义格式时给 `flag.Usage` 赋值，里面写清楚每个参数的含义和示例命令。退出码按三类约定：0 表示成功，1 表示业务执行失败（实例不存在、连接失败），2 表示参数或用法错误。shell 脚本调用时可以靠退出码区分是重试业务还是修正调用方式。

```bash
./app status --instance web-01
echo "exit=$?"   # 0 成功 / 1 业务失败 / 2 用法错误
./app badcmd || echo "用法错误走 2"
```

### 从 stdin 读数据：管道衔接其他命令

运维工具常被放在管道中段，输入不一定来自参数，也可能来自上一段命令的输出。读 stdin 用 `os.Stdin`，按行扫描：

```go
scanner := bufio.NewScanner(os.Stdin)
for scanner.Scan() {
	line := strings.TrimSpace(scanner.Text())
	if line == "" {
		continue
	}
	handle(line)
}
if err := scanner.Err(); err != nil {
	fmt.Fprintln(os.Stderr, "stdin:", err)
	os.Exit(1)
}
```

判断输入是否来自管道还是终端，可以在调用方约定参数；工具内部先把 stdin 当成字节流处理，不依赖交互终端。

### 优雅中断：signal.NotifyContext 接住 Ctrl+C

长跑命令要能在收到中断信号时收尾，而不是被直接打断。`signal.NotifyContext` 把信号挂到 context 上，ctx 取消后循环里能及时感知，释放锁、关闭连接、写出汇总结果再退出。

```go
ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
defer stop()

for {
	select {
	case <-ctx.Done():
		fmt.Fprintln(os.Stderr, "interrupted, exiting")
		os.Exit(130)
	default:
		tick(ctx)
	}
}
```

退出码 130 是 shell 对中断退出的常见约定，便于上层编排识别"被人工打断"而不是崩溃。

### 判断表：什么时候留在 flag，什么时候上框架

| 情形 | 选择 | 判据 |
| --- | --- | --- |
| 单命令、3 个以内参数 | 标准库 `flag` | 没有子命令层级，帮助手写即可 |
| 两到四个子命令，参数简单 | `flag.NewFlagSet` | 每个子命令独立解析，不引第三方 |
| 子命令下还有二级子命令 | 评估 CLI 框架 | 层级深，帮助与补全手写成本上升 |
| 需要 shell 自动补全生成 | 框架 | 补全脚本按命令树生成，手写易错 |
| 需要版本号、全局持久化参数、配置文件联动 | 框架或自研封装 | 标准库不提供命令树模型 |
| 跳板机上分发单个二进制 | 标准库 `flag` | 依赖越少，部署和审计越简单 |

### 本章要点

- 单命令工具用 `flag.String`、`flag.Duration`、`flag.Bool` 定义参数，`flag.Parse()` 统一解析
- 子命令用 `flag.NewFlagSet` 分别建参数集，先判断 `os.Args[1]` 再分发
- 退出码分 0 成功、1 业务失败、2 用法错误，中断用 130 约定
- 自定义帮助改写 `flag.Usage`，stdout 放结果、stderr 放诊断信息
- stdin 按行扫描并检查 `scanner.Err()`，中断用 `signal.NotifyContext` 挂到 ctx
- 子命令多、需要补全与全局参数时再评估框架，小工具不必提前引入依赖
