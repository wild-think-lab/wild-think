---
title: 错误处理、测试与性能观测
module: 进阶篇
summary: err 为什么必须逐层包装、表驱动测试怎么写、pprof 怎么看出真凶，这一篇是 Go 上手工程化的分水岭。
minutes: 55
---

## 一、先弄懂它是什么

**Go 的错误是一个普通值，不是异常。** 这条设计带来三个连锁后果：

```
① 必须显式检查 if err != nil（没有 try/catch 兜底）
② 错误可以包装（%w），形成可追溯的链
③ panic 只用于"程序无法继续"的不可恢复场景
```

### 错误包装与判断

```go
if err != nil {
    return fmt.Errorf("load config %s: %w", path, err)   // %w 保留链
}
```

```go
errors.Is(err, os.ErrNotExist)      // 判断链中是否有某个哨兵错误
errors.As(err, &pathErr)            // 判断链中是否有某类型
errors.Unwrap(err)                  // 取下一层
```

**判据**：日志里 `err.Error()` 只有最外层一句话 → 用了 `%v` 而不是 `%w`，链路断了。

### 表驱动测试

```go
func TestParse(t *testing.T) {
    cases := []struct{ name, in string; want int; wantErr bool }{
        {"empty", "", 0, true},
        {"simple", "42", 42, false},
    }
    for _, c := range cases {
        t.Run(c.name, func(t *testing.T) {
            got, err := Parse(c.in)
            if (err != nil) != c.wantErr { t.Fatalf("err=%v", err) }
            if got != c.want { t.Errorf("got %d want %d", got, c.want) }
        })
    }
}
```

**这是 Go 测试的唯一主流写法**：一表多用例，失败定位到 `t.Run` 名字。

### 基准测试不是"跑一遍看时间"

```go
func BenchmarkParse(b *testing.B) {
    for i := 0; i < b.N; i++ { Parse("42") }
}
```

```
b.N 由框架自动调整，直到耗时稳定
-go test -bench=. -benchmem  会给出 ns/op 与 B/op（分配次数是性能关键）
```

### pprof 看什么

| profile | 回答的问题 |
| --- | --- |
| `cpu` | 时间花在哪个函数 |
| `heap` | 谁在分配、谁占着内存 |
| `goroutine` | 谁阻塞了、栈在哪 |
| `block` | 谁在等锁/等 channel |
| `mutex` | 锁竞争热区 |

```go
import _ "net/http/pprof"   // 挂在默认 mux 的 /debug/pprof/
```

```bash
go tool pprof http://localhost:8080/debug/pprof/heap
(pprof) top10
(pprof) list MyFunc
```

**重要**：pprof 端点必须只在内网/受控端口暴露，公网开放等于把内存与调用栈交给别人。

## 二、动手：一个可测、可观测的小模块

```go
// parse.go
package parse

import (
	"fmt"
	"strconv"
	"strings"
)

var ErrEmpty = fmt.Errorf("empty input")

func Int(s string) (int, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, ErrEmpty
	}
	n, err := strconv.Atoi(s)
	if err != nil {
		return 0, fmt.Errorf("parse %q: %w", s, err)
	}
	return n, nil
}
```

```go
// parse_test.go
package parse

import (
	"errors"
	"testing"
)

func TestInt(t *testing.T) {
	cases := []struct {
		name     string
		in       string
		want     int
		sentinel error   // 需要精确匹配的哨兵错误，nil 表示只要求"有错"
		wantErr  bool
	}{
		{"ok", " 42 ", 42, nil, false},
		{"empty", "  ", 0, ErrEmpty, true},
		{"bad", "4x2", 0, nil, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := Int(c.in)
			if c.wantErr {
				if err == nil {
					t.Fatalf("want error, got nil")
				}
				if c.sentinel != nil && !errors.Is(err, c.sentinel) {
					t.Fatalf("err=%v want %v", err, c.sentinel)
				}
				return
			}
			if err != nil || got != c.want {
				t.Fatalf("got=%d err=%v", got, err)
			}
		})
	}
}

func BenchmarkInt(b *testing.B) {
	for i := 0; i < b.N; i++ {
		_, _ = Int("42")
	}
}
```

```bash
go test ./... -v
go test -bench=BenchmarkInt -benchmem
go test -race ./...
go tool cover -func=coverage.out
```

**观察点**：`-benchmem` 会显示 B/op。如果每次解析都分配 2~3 次，说明 `TrimSpace` + `Atoi` 有分配；优化空间就在这里，而不是"换更快的解析库"。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 错误日志只有一行"failed" | 未用 `%w` 包装 | 逐层 `fmt.Errorf(... %w)` |
| `errors.Is` 永远 false | 哨兵错误被 `%v` 丢掉 | 包装方式 |
| 测试偶发失败（CI 特有） | 依赖时间/顺序/并发 | `-race`、固定随机种子 |
| 基准数字每次差很多 | 未固定 `b.N` 预热/环境噪声 | 多跑几轮、绑核 |
| heap profile 显示某函数一直分配 | 循环内新建对象/字符串拼接 | 复用缓冲、`strings.Builder` |
| mutex profile 有热点 | 锁粒度过粗 | 分段锁/atomic/无锁结构 |

## 四、五个坑

1. **`if err != nil { log.Fatal(err) }` 在库里**：库不该决定进程生死。
2. **用字符串比较错误**：`err.Error() == "..."` 一改文案就崩，用 `errors.Is`。
3. **测试只覆盖 happy path**：异常分支从没被执行过。
4. **benchmark 里做无关初始化**：测的是初始化而不是目标函数。
5. **pprof 开在公网端口**：信息泄露 + 可被用来打 CPU。

## 五、检查清单

```
[ ] 错误逐层 `%w` 包装，对外用 `errors.Is/As` 判断
[ ] 库函数不 panic、不 Fatal
[ ] 关键逻辑都有表驱动测试，覆盖错误分支
[ ] CI 跑 `go vet` + `-race` + 覆盖率
[ ] 性能问题先用 pprof 定位，再改代码
[ ] pprof 只在内网/鉴权后暴露
```
