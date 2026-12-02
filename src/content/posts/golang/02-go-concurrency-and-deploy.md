---
title: Go 错误处理：errors.Is、%w 包装与别把错吞了
description: error 接口、%w 包装、errors.Is/As 判定、自定义错误类型与 panic/error 边界。
date: 2022-03-29
tags: [Go, 错误处理, 工程实践]
---

### 起因：日志里只剩一句「获取用户失败」，根因找了两个小时

一次线上故障，用户中心接口间歇性返回 500。日志打出来只有一句 `load profile failed: err`，没有底层原因。顺着代码翻，业务函数把下游返回的错误直接上抛，丢了上下文；中间层又用 `fmt.Errorf("load profile failed: %v", err)` 套了一层，`%v` 只能取错误的表面文本，根因在这条链路上被逐步磨平。等值班复现到下游数据库连接超时，距离首次告警已经过去两个小时。这类问题不是日志打得不够多，而是错误从产生的那一刻起，就没有把「是什么错、来自哪里、能否重试」留下来。

### error 接口与哨兵错误：先弄清 nil 怎么判

Go 的错误就是实现了 `error` 接口的值，接口里只有 `Error() string` 一个方法。判断失败最基本的写法是 `if err != nil`，但这里有两个容易踩的坑。第一，error 可以是带类型的值，也可以是 nil 指针；把一个未初始化的指针塞进接口变量，接口本身不等于 nil，`err != nil` 仍然成立，这是常见的「明明没出错却走进了失败分支」。第二，早期代码大量使用哨兵错误，也就是 `var ErrNotFound = errors.New("not found")` 这类包级变量，调用方用 `err == ErrNotFound` 比较。直接等值比较只在错误没有被包装过时成立；一旦中间任何一层用 `fmt.Errorf` 包过，等号就再也判不中。

判断接口变量是否真的为空，看的是它的 type 和 value 是否同时为 nil，不能用类型断言再比 nil 的绕法。怎么验证生效：单元测试里故意返回一个未初始化的 `*os.PathError` 指针，断言外层 `err == nil` 为真，而不是走进错误分支。

### %w 包装与 errors.Is/As：把根因留在链上

需要给错误加上下文时，用 `%w` 而不是 `%v`。`%w` 会把原始错误包进包装错误结构，形成一条可以沿链追溯的错误树；`%v` 只是把文本拼出来，链就断了。判定时配套使用 `errors.Is` 和 `errors.As`：前者判断链上是否存在某个哨兵错误，后者把链上第一个匹配类型的错误取出来。

```go
func loadProfile(ctx context.Context, id string) (*Profile, error) {
    p, err := repo.Get(ctx, id)
    if err != nil {
        if errors.Is(err, sql.ErrNoRows) {
            return nil, fmt.Errorf("profile %s: %w", ErrNotFound)
        }
        return nil, fmt.Errorf("load profile from repo: %w", err)
    }
    return p, nil
}

// 调用侧按错误类型分支
if err := svc.Load(ctx, id); err != nil {
    var notFound *NotFoundError
    switch {
    case errors.Is(err, ErrNotFound):
        w.WriteHeader(http.StatusNotFound)
    case errors.As(err, &notFound):
        w.WriteHeader(http.StatusBadRequest)
    default:
        w.WriteHeader(http.StatusInternalServerError)
    }
}
```

要点是：包装只在跨边界的那一层做，不要每往下传一层就再 `%w` 包一次，否则错误链又长又重复。`errors.Is` 会沿链向下比较；自定义错误类型实现 `Is(error) bool` 就能参与判定。怎么验证生效：在测试里断言 `errors.Is(err, sql.ErrNoRows)` 为真，并打印 `errors.Unwrap(err)` 确认根因还在链上。

### 自定义错误类型：把可机读的字段挂在错误上

哨兵错误只表达「是哪一类错」，当你需要带上状态码、字段名、重试提示这些结构化信息时，就定义自己的错误类型。类型实现 `error` 接口即可，需要解包就再加 `Unwrap() error` 方法。

```go
type APIError struct {
    Code      string
    Message   string
    Retryable bool
    Cause     error
}

func (e *APIError) Error() string { return e.Code + ": " + e.Message }
func (e *APIError) Unwrap() error { return e.Cause }
```

调用侧用 `errors.As` 取出类型，再读 `Retryable` 决定是否重试，而不是去解析错误文本里的某个词。错误类型要按「处理方式」划分，不要按「发生位置」划分——前者帮助调用方决策，后者只是又一段日志。怎么验证生效：构造一个 `APIError` 包住 `net.DNSError`，确认 `errors.As` 能取出 `APIError`，同时 `errors.Is` 沿链命中对应的哨兵错误。

### panic 的边界：什么时候该 panic，什么时候必须返回 error

Go 里 panic 用于程序已经无法继续、必须立即中断的场景：初始化阶段配置缺失、类型断言不可能成立的分支、资源状态已经损坏。业务路径上的可预期失败——下游超时、记录不存在、参数非法——一律通过返回 error 表达，不要靠 recover 兜底业务错误。`recover` 只在 goroutine 入口、HTTP handler 包装层这类边界使用，目的是不让一个 panic 把整个进程拖垮，而不是把业务错误藏进 panic 再捞回来。

判断标准很朴素：这个失败是否在设计预期之内。预期之内走 error；预期之外、继续运行只会产生脏数据，才 panic。怎么验证生效：grep 业务代码里的 `panic(`，除了 init 和常量校验之外应接近为零；`recover` 出现的位置应集中在请求边界。

### 判断表：这个错误该吞、该包装还是该上抛

| 错误情形 | 处置方式 | 不该做的事 |
| --- | --- | --- |
| 下游超时、连接重置等可重试失败 | 包装根因并标注可重试，交上层决策 | 直接返回 nil 或只写一句「请求失败」 |
| 记录不存在、参数非法 | 定义哨兵或类型错误，带结构化字段 | 用错误文本里的关键词判断分支 |
| 跨函数边界、需要补充上下文 | `fmt.Errorf("...: %w", err)` 包一层 | 用 `%v` 把根因链路打断 |
| 同一错误链路上反复传递 | 只在最外层包一次，中间直接 `return err` | 每层都套一层 `%w` 加重复述 |
| 配置缺失、断言不可能失败 | 初始化阶段 panic，显式中断 | 起服务后再 recover 业务异常 |

### 本章要点

- error 就是实现了 `Error() string` 的值；判 nil 要注意接口里装 nil 指针的情况，等值比较经包装后会失效
- 跨边界加上下文用 `%w` 而不是 `%v`，判定配套 `errors.Is`/`errors.As`，根因链不能断
- 自定义错误类型按处理方式划分字段，调用方取类型做决策，不要解析错误文本
- 可预期失败一律返回 error，panic 只留给无法继续运行的状态，recover 只在请求边界使用
- 包装只在边界做一层，反复套娃只会让错误链又长又重复
