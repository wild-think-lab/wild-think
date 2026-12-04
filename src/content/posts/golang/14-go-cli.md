---
title: 用 Go 写运维 CLI：不引框架的最小做法
description: 标准库 flag 与原始参数分工，手写子命令分发，退出码与中断上下文承接，dry-run 分层与交叉编译发布。
date: 2024-05-02
tags: [Go,命令行,运维,工具]
---

### 起因：要写一个日常运维小工具，却不想为它引入一套命令行框架

日常运维常有重复动作：批量核对配置、清理临时目录、汇总主机信息、按规则下线服务。这些工具体量小、逻辑直白，上 cobra 这类框架要学命令注册、帮助生成、参数绑定一整套，收益却不大。本篇讲只用 Go 标准库写出可用 CLI 的最小做法：参数解析与原始参数分工、手写子命令分发、退出码约定、中断信号承接、dry-run 设计，以及单文件交叉编译发布；判断什么时候确实需要框架，什么时候标准库就够。

### 标准库选择：flag 与 os.Args 的分工

`os.Args` 是原始命令行切片，`flag` 是围绕它的轻量参数解析器。简单工具用 `flag` 定义布尔、字符串、数值标志，自动生成 `-h` 帮助；解析完剩余的位置参数从 `flag.Args()` 取。`os.Args` 适合做子命令名判断或自定义参数格式，`flag` 负责标准 `--flag value` 形式。不要自己手写一套字符串拆分去模仿 flag，标准库已经处理了引号、缺值等边界。

```go
package main

import (
    "flag"
    "fmt"
    "os"
)

func main() {
    dryRun := flag.Bool("dry-run", false, "只打印将要执行的动作，不实际操作")
    help := flag.Bool("h", false, "显示帮助")
    flag.Usage = func() {
        fmt.Fprintln(os.Stderr, "usage: mytool [flags] <name>")
        flag.PrintDefaults()
    }
    flag.Parse()
    if *help { flag.Usage(); os.Exit(0) }
    args := flag.Args()
    fmt.Println("dry-run:", *dryRun, "args:", args)
}
```

参数设计保持克制：能靠位置参数表达的就不堆标志，布尔开关与字符串值分清。`flag` 解析遇到未知标志会报错退出，错误信息走 stderr；帮助文本写清楚每个标志的默认值与单位。工具面向多人使用时，`-h` 与默认无参数行为要一致，避免直接 panic 丢出栈信息。

### 子命令手写分发

工具长大一点会出现多个子命令，如 `mytool list`、`mytool clean`、`mytool sync`。标准库没有内置子命令组，手写分发即可：取第一个位置参数作为命令名，用 `switch` 跳到对应处理函数，每个函数内部再建自己的 `flag.FlagSet` 解析本命令参数。这样命令之间参数互不干扰，帮助也能按命令分别生成。

```go
func main() {
    if len(os.Args) < 2 { usage(); os.Exit(2) }
    switch os.Args[1] {
    case "list":   listCmd(os.Args[2:])
    case "clean":  cleanCmd(os.Args[2:])
    case "sync":   syncCmd(os.Args[2:])
    default:
        fmt.Fprintf(os.Stderr, "未知命令: %s\n", os.Args[1])
        usage(); os.Exit(2)
    }
}

func listCmd(argv []string) {
    fs := flag.NewFlagSet("list", flag.ExitOnError)
    all := fs.Bool("all", false, "包含已下线项")
    fs.Parse(argv)
    _ = all
}
```

分发层只做路由，具体逻辑放进独立函数，便于测试与复用。命令名、缩写、帮助文案集中在一处维护；未知命令给退出码 2 并打印用法，而不是默认跑某个危险动作。子命令增多到七八个、需要嵌套命令或自动补全时，再考虑引入框架，标准库手写在三四个命令以内完全够用。

### 退出码约定与 log.Fatal 的误用

退出码是脚本与调度系统判断成败的依据：`0` 成功，`1` 运行期失败，`2` 参数或用法错误。`log.Fatal` 会先打日志再 `os.Exit(1)`，适合程序无法继续的致命错误；但它跳过 `defer`，在需要关闭文件、回滚事务、释放锁的场景直接退出会留下资源。业务错误应返回错误，由 main 层统一判断后 `os.Exit(1)`，让 `defer` 正常执行。

```go
func run() error {
    if err := doAction(); err != nil {
        return err
    }
    return nil
}

func main() {
    if err := run(); err != nil {
        fmt.Fprintln(os.Stderr, "错误:", err)
        os.Exit(1)
    }
}
```

不要把普通可预期错误也交给 `log.Fatal`：比如某台主机不可达，工具可以记录后继续处理其他对象，只在整体无法继续时退出。错误信息要可操作，写清对象、动作与原因，不要只抛 `open xxx: no such file` 给调用方猜。退出码在文档里约定清楚，上层批处理按码区分成功、部分失败与参数错误。

### context 承接 Ctrl-C：signal.NotifyContext

运维工具常要跑一批远端动作，用户按 Ctrl-C 时应当停止后续任务、释放正在进行的操作，而不是杀掉进程留下半截状态。Go 1.16+ 用 `signal.NotifyContext` 把中断信号包成 `context.Context`，任务 goroutine 监听 `ctx.Done()` 提前退出。这样信号处理与业务取消走同一套上下文，超时也能用同一个 ctx 控制。

```go
import (
    "context"
    "os/signal"
    "syscall"
)

func main() {
    ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
    defer stop()

    if err := run(ctx); err != nil {
        fmt.Fprintln(os.Stderr, "错误:", err)
        os.Exit(1)
    }
}

func run(ctx context.Context) error {
    for _, host := range hosts {
        select {
        case <-ctx.Done():
            return ctx.Err()
        default:
            process(host)
        }
    }
    return nil
}
```

监听取消后要给正在执行的远端调用传同一个 ctx，让 HTTP、命令执行等可中断操作及时退出。退出时打印已处理与未处理数量，方便判断中断影响范围。不要在信号回调里直接做复杂清理，回调只负责取消 ctx，清理逻辑放在主流程的 defer 里。

### dry-run 设计与单文件交叉编译发布

涉及删除、重启、变更的运维工具必须提供 `--dry-run`：只打印将要执行的命令与对象，不产生实际副作用。实现上把动作分成"生成计划"与"执行计划"两层，dry-run 走前者输出清单，正式模式才调用变更函数。这样同一套校验逻辑同时服务演练与真实执行，避免两条路径行为不一致。

```bash
# 本机构建单文件二进制
go build -o mytool ./cmd/mytool

# 交叉编译 Linux amd64 发布包
GOOS=linux GOARCH=amd64 go build -o mytool-linux-amd64 ./cmd/mytool

# 压缩后分发
tar czf mytool-linux-amd64.tar.gz mytool-linux-amd64
```

发布前在目标系统架构上确认可执行，关闭调试符号可减小体积；配置项走命令行标志或环境变量，不把环境写死在二进制里。工具读文件、连远端都要做超时与错误处理，避免卡死在单个对象上。跨团队使用时附带简短用法与退出码说明，把默认动作设为安全（不删、不改），危险动作必须显式开启。

| 场景 | 标准库做法 | 何时不必上框架 |
| --- | --- | --- |
| 少量标志与位置参数 | `flag` + `flag.Args()` | 三五个参数以内，帮助要求简单 |
| 三四个子命令 | `os.Args[1]` 手写 switch 分发 | 无嵌套命令、无需自动补全 |
| 中断与超时 | `signal.NotifyContext` 接 ctx | 标准库信号与上下文已覆盖 |
| 演练模式 | dry-run 分层生成计划 | 不需要复杂配置文件与插件体系 |

### 本章要点

- `flag` 解析标准标志，`os.Args` 取子命令与原始参数；不要手写字符串拆分模仿解析器，帮助文案写清默认值与单位。
- 子命令用第一个位置参数 switch 分发，每个命令独立 `FlagSet`，路由层只做跳转，逻辑放可测试的函数。
- 退出码约定 0 成功、1 运行失败、2 用法错误；`log.Fatal` 跳过 defer，业务错误返回后由 main 层统一退出。
- `signal.NotifyContext` 把中断包成 ctx，任务监听 `Done()` 提前退出，清理放 defer，不在信号回调里做复杂操作。
- dry-run 把生成计划与执行计划分层，正式模式才产生副作用；危险动作必须显式开启，默认安全。
- 单文件 `go build`，按 `GOOS/GOARCH` 交叉编译发布，配置走标志或环境变量，附用法与退出码说明。
