---
title: 错误处理、测试与性能观测（手把手）
module: 核心篇
summary: 从"错误到处 if err != nil 却不知道怎么组织"讲起，先讲 error 包装与 errors.Is/As 的正确用法，再写三类测试（单元、表驱动、HTTP 集成）与基准测试，最后用 pprof 抓一次 CPU 与内存热点，把"感觉慢"变成"知道慢在哪一行"。
minutes: 125
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`（Go 需官方 tar.gz），Rocky 用 `dnf install golang`，Ubuntu 用 `apt install golang-go`；**`graphviz` 不是必需**（pprof 可以用 `-top`/`-list` 看文本结果，装图才需要）。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 |
| --- | --- |
| Go | 1.21+ |
| 工具 | `go test`、`go tool pprof` |
| 可选 | `graphviz`（可视化） |

```bash
go version
mkdir -p ~/go-lab/quality && cd ~/go-lab/quality && go mod init example.com/quality
# 预期：模块创建成功
```

## 一、先弄懂：error 是值，不是异常

| 语言 | 错误机制 | 后果 |
| --- | --- | --- |
| Java/Python | 异常 + try/catch | 调用方可能忘记处理 |
| Go | 返回值 `error` | 编译器不强制，但惯例强制 |

### 三种"判断错误"的方式

| 方法 | 用途 | 例 |
| --- | --- | --- |
| `err != nil` | 只要知道有没有错 | 简单分支 |
| `errors.Is(err, target)` | 判断是否是某个**哨兵错误**（含包装） | `errors.Is(err, os.ErrNotExist)` |
| `errors.As(err, &target)` | 取出某个**具体类型** | `errors.As(err, &pe)` |

**绝不要用 `err.Error() == "xxx"` 判断类型**：字符串会变、会被包装。

### 包装的意义

```go
return fmt.Errorf("读取配置 %s: %w", path, err)   // %w 保留错误链
```

`%w` 让你能加"上下文"同时又能在上层用 `errors.Is` 认出来；`%v` 只是拼字符串，链断了。

## 二、动手 A：错误处理三层结构

### 第 1 步：哨兵错误 + 自定义类型

```bash
cat > errs.go <<'EOF'
package main

import (
	"errors"
	"fmt"
)

// 哨兵错误：给上层 Is 判断用
var (
	ErrNotFound = errors.New("资源不存在")
	ErrInvalid  = errors.New("参数不合法")
)

// 自定义错误类型：带额外字段，给上层 As 取
type ValidationError struct {
	Field string
	Value any
}

func (e *ValidationError) Error() string {
	return fmt.Sprintf("字段 %s 的值 %v 不合法", e.Field, e.Value)
}

func (e *ValidationError) Unwrap() error { return ErrInvalid }

func checkAge(age int) error {
	if age < 0 || age > 150 {
		return &ValidationError{Field: "age", Value: age}
	}
	return nil
}

func loadUser(id int) (string, error) {
	if id <= 0 {
		return "", fmt.Errorf("loadUser id=%d: %w", id, ErrNotFound)
	}
	return "水冰月", nil
}
EOF
```

### 第 2 步：三层判断演示

```bash
cat > errs_demo.go <<'EOF'
package main

import (
	"errors"
	"fmt"
)

func demo() {
	_, err := loadUser(0)
	fmt.Println("1) 有没有错:", err != nil)
	fmt.Println("2) 是不是不存在:", errors.Is(err, ErrNotFound))
	fmt.Println("3) 原始消息:", err)

	err2 := checkAge(200)
	fmt.Println("4) 是不是参数错:", errors.Is(err2, ErrInvalid))

	var ve *ValidationError
	if errors.As(err2, &ve) {
		fmt.Printf("5) 具体字段=%s 值=%v\n", ve.Field, ve.Value)
	}
}
EOF

cat > main.go <<'EOF'
package main

func main() { demo() }
EOF

go run .
# 预期：
# 1) 有没有错: true
# 2) 是不是不存在: true
# 3) 原始消息: loadUser id=0: 资源不存在
# 4) 是不是参数错: true
# 5) 具体字段=age 值=200
```

**注意第 4 行**：`ValidationError` 的 `Unwrap()` 返回 `ErrInvalid`，所以 `errors.Is` 能穿透到哨兵错误——这就是"自定义类型 + 哨兵错误"配合的用法。

### 第 3 步：错误处理的四个坏味道

```bash
cat > bad.go <<'EOF'
package main

import (
	"errors"
	"fmt"
	"log"
)

func bad1() error {
	_, err := loadUser(-1)
	if err != nil {
		return err // 不加任何上下文：上层不知道是哪一步
	}
	return nil
}

func bad2() {
	_, err := loadUser(-1)
	if err != nil {
		log.Println("出错了") // 吞掉 err 本身
	}
}

func bad3() {
	_, err := loadUser(-1)
	if err != nil {
		panic(err) // 不该 panic 的地方 panic
	}
}

func bad4() error {
	_, err := loadUser(-1)
	if err != nil {
		return fmt.Errorf("失败: %v", err) // %v 断了链
	}
	return nil
}

func demo2() {
	bad2()
	fmt.Println("bad1:", bad1())
	fmt.Println("bad4 是否 Is(ErrNotFound):", errors.Is(bad4(), ErrNotFound)) // false！
}
EOF

cat > main.go <<'EOF'
package main

func main() { demo(); demo2() }
EOF

go run . 2>&1 | tail -4
# 预期：bad1 带消息；bad4 的 Is 判断为 false（因为用了 %v）
```

**`%v` 改 `%w` 是 Go 里最值钱的一次替换**。

## 三、动手 B：三类测试

### 第 1 步：表驱动单元测试

```bash
mkdir -p pkg
cat > pkg/calc.go <<'EOF'
package pkg

import "errors"

var ErrDivZero = errors.New("除数为 0")

func Div(a, b float64) (float64, error) {
	if b == 0 {
		return 0, ErrDivZero
	}
	return a / b, nil
}

func ParseLevel(s string) (int, error) {
	switch s {
	case "debug":
		return 0, nil
	case "info":
		return 1, nil
	case "warn":
		return 2, nil
	case "error":
		return 3, nil
	default:
		return -1, errors.New("未知级别: " + s)
	}
}
EOF

cat > pkg/calc_test.go <<'EOF'
package pkg

import (
	"errors"
	"testing"
)

func TestDiv(t *testing.T) {
	tests := []struct {
		name    string
		a, b    float64
		want    float64
		wantErr error
	}{
		{"正常", 6, 3, 2, nil},
		{"小数", 1, 4, 0.25, nil},
		{"除零", 1, 0, 0, ErrDivZero},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := Div(tc.a, tc.b)
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("err=%v want=%v", err, tc.wantErr)
			}
			if tc.wantErr == nil && got != tc.want {
				t.Fatalf("got=%v want=%v", got, tc.want)
			}
		})
	}
}

func TestParseLevel(t *testing.T) {
	cases := map[string]int{"debug": 0, "info": 1, "warn": 2, "error": 3}
	for in, want := range cases {
		got, err := ParseLevel(in)
		if err != nil || got != want {
			t.Fatalf("%s: got=%d err=%v want=%d", in, got, err, want)
		}
	}
	if _, err := ParseLevel("trace"); err == nil {
		t.Fatal("trace 应该报错")
	}
}
EOF

go test ./pkg/ -v 2>&1 | tail -12
# 预期：三个子测试 + TestParseLevel 全 PASS
```

### 第 2 步：HTTP 集成测试（httptest）

```bash
cat > pkg/handler.go <<'EOF'
package pkg

import (
	"encoding/json"
	"net/http"
)

func NewMux() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("/echo", func(w http.ResponseWriter, r *http.Request) {
		name := r.URL.Query().Get("name")
		if name == "" {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]string{"msg": "name 必填"})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{"name": name})
	})
	return mux
}
EOF

cat > pkg/handler_test.go <<'EOF'
package pkg

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestEcho(t *testing.T) {
	srv := httptest.NewServer(NewMux())
	defer srv.Close()

	resp, err := http.Get(srv.URL + "/echo?name=abc")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("status=%d", resp.StatusCode)
	}
	var body map[string]string
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	if body["name"] != "abc" {
		t.Fatalf("body=%v", body)
	}

	resp2, _ := http.Get(srv.URL + "/echo")
	defer resp2.Body.Close()
	if resp2.StatusCode != 400 {
		t.Fatalf("期望 400，得到 %d", resp2.StatusCode)
	}
}
EOF

go test ./pkg/ -run TestEcho -v 2>&1 | tail -5
# 预期：--- PASS: TestEcho
```

**`httptest.NewServer` 起真实 TCP 服务器**，能测到中间件、路由、序列化全链路。

### 第 3 步：基准测试与内存分配

```bash
cat > pkg/bench_test.go <<'EOF'
package pkg

import (
	"strconv"
	"strings"
	"testing"
)

func concatPlus(n int) string {
	s := ""
	for i := 0; i < n; i++ {
		s += strconv.Itoa(i)
	}
	return s
}

func concatBuilder(n int) string {
	var b strings.Builder
	b.Grow(n * 4)
	for i := 0; i < n; i++ {
		b.WriteString(strconv.Itoa(i))
	}
	return b.String()
}

func BenchmarkConcatPlus(b *testing.B) {
	for i := 0; i < b.N; i++ {
		_ = concatPlus(100)
	}
}

func BenchmarkConcatBuilder(b *testing.B) {
	for i := 0; i < b.N; i++ {
		_ = concatBuilder(100)
	}
}
EOF

go test ./pkg/ -bench . -benchmem -run '^$' 2>&1 | tail -8
# 预期：两行 Benchmark，Builder 的 ns/op 与 allocs/op 明显更低
```

| 列 | 含义 |
| --- | --- |
| `ns/op` | 单次耗时 |
| `B/op` | 单次分配字节 |
| `allocs/op` | 单次分配次数 |

**优化目标先看 `allocs/op`**：减少分配往往比改算法更见效。

### 第 4 步：覆盖率与 race

```bash
go test ./... -cover -race 2>&1 | tail -4
# 预期：coverage 百分比 + 无 race 警告

go test ./pkg/ -coverprofile=cover.out >/dev/null && go tool cover -func=cover.out | tail -5
# 预期：每个函数一行覆盖率
```

## 四、动手 C：pprof 找热点

### 第 1 步：造一个"慢"的服务

```bash
mkdir -p ~/go-lab/prof && cd ~/go-lab/prof && go mod init example.com/prof
cat > main.go <<'EOF'
package main

import (
	"fmt"
	"net/http"
	_ "net/http/pprof" // 引入后自动注册 /debug/pprof
	"strings"
)

// 故意低效：字符串重复拼接
func slowJoin(n int) string {
	s := ""
	for i := 0; i < n; i++ {
		s += "x"
	}
	return s
}

// 故意分配多：每次请求都建大切片
func allocHeavy() int {
	total := 0
	for i := 0; i < 2000; i++ {
		b := make([]byte, 4096)
		total += len(b)
	}
	return total
}

func main() {
	http.HandleFunc("/slow", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "len=%d\n", len(slowJoin(200000)))
	})
	http.HandleFunc("/alloc", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "total=%d\n", allocHeavy())
	})
	http.HandleFunc("/fast", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "len=%d\n", len(strings.Repeat("x", 200000)))
	})
	http.ListenAndServe(":6060", nil)
}
EOF

go run . &
sleep 2
curl -s http://127.0.0.1:6060/fast
curl -s -o /dev/null http://127.0.0.1:6060/slow
# 预期：len=200000
```

### 第 2 步：抓 CPU profile

```bash
# 压 20 秒，同时采 15 秒 CPU
( for i in $(seq 1 40); do curl -s -o /dev/null http://127.0.0.1:6060/slow & done; wait ) &
go tool pprof -top -seconds=15 http://127.0.0.1:6060/debug/pprof/profile 2>/dev/null | head -12
# 预期：slowJoin 相关行排在最前，flat 占比高
```

```bash
# 看具体哪一行
go tool pprof -list 'slowJoin' -seconds=10 http://127.0.0.1:6060/debug/pprof/profile 2>/dev/null | head -15
# 预期：定位到 s += "x" 这一行
```

### 第 3 步：抓内存 profile

```bash
( for i in $(seq 1 20); do curl -s -o /dev/null http://127.0.0.1:6060/alloc & done; wait ) &
go tool pprof -top -sample_index=alloc_space http://127.0.0.1:6060/debug/pprof/heap 2>/dev/null | head -10
# 预期：allocHeavy 的 make([]byte, 4096) 排前面
```

| 端点 | 采样什么 |
| --- | --- |
| `/debug/pprof/profile` | CPU（默认 30s） |
| `/debug/pprof/heap` | 堆内存（当前/累计） |
| `/debug/pprof/goroutine` | goroutine 栈（查泄漏） |
| `/debug/pprof/block` | 阻塞（锁/chan） |
| `/debug/pprof/trace` | 调度跟踪 |

### 第 4 步：改好再验证

```bash
cat > fix.go <<'EOF'
package main

import "strings"

// 优化：一次分配到位
func fastJoin(n int) string {
	return strings.Repeat("x", n)
}
EOF
# 用 benchstat 更严谨；这里用基准测试直接对比
cat > fix_test.go <<'EOF'
package main

import "testing"

func BenchmarkSlow(b *testing.B) {
	for i := 0; i < b.N; i++ {
		_ = slowJoin(20000)
	}
}

func BenchmarkFast(b *testing.B) {
	for i := 0; i < b.N; i++ {
		_ = fastJoin(20000)
	}
}
EOF
go test -bench . -benchmem -run '^$' 2>&1 | tail -6
# 预期：Fast 的 ns/op 与 B/op 大幅下降
```

**`strings.Builder` / `strings.Repeat` 是 Go 里替代 `+=` 的标准答案**。

```bash
pkill -f "exe/main" 2>/dev/null; pkill -f "go-build" 2>/dev/null; echo "已停止"
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `errors.Is` 判断失败 | 用了 `%v` 拼错 | 改成 `%w` |
| 自定义错误取不出字段 | 没用 `errors.As` | `var e *MyErr; errors.As(err,&e)` |
| 测试因时间/网络失败 | 依赖外部 | 注入 clock/接口 |
| `httptest` 拿不到中间件效果 | 只测了 handler | 用 `NewMux()` 全链 |
| bench 数字抖动 | 机器忙/次数少 | `-count=5`、`-benchtime` |
| pprof 全是 runtime 函数 | 采样太短/负载不足 | 加压 + `-seconds=30` |
| 内存持续涨 | goroutine/缓存泄漏 | `/debug/pprof/goroutine` |
| race 只在 CI 出现 | 时序相关 | 本地也加 `-race` |

## 六、五个坑

1. **`%v` 包装错误**
   现象：上层永远 `Is` 不到。
   怎么避免：`%w`。

2. **用字符串比较错误**
   现象：改一句文案就挂。
   怎么避免：哨兵错误 + `Is`/`As`。

3. **测试里 `time.Sleep` 等结果**
   现象：CI 上偶发失败。
   怎么避免：channel 等待或轮询 + 超时。

4. **pprof 端口暴露公网**
   现象：泄露堆栈与内存内容。
   怎么避免：只监听 127.0.0.1 或用独立管理端口 + 鉴权。

5. **只测 happy path**
   现象：线上被空值/超长打挂。
   怎么避免：表驱动把边界写全。

## 七、本章要点与练习

**要点**

- error 是值；`%w` 保链，`Is` 判哨兵，`As` 取类型；
- 表驱动测试是 Go 的默认姿势；
- `httptest.NewServer` 测全链路；
- `-benchmem` 看 `allocs/op`，优化先减分配；
- pprof 用 `-top` 定函数、`-list` 定行号。

**练习**

1. 给 `Div` 写 4 个表驱动用例，含除零。
2. 写一个自定义错误类型 + `Unwrap`，用 `Is` 与 `As` 各验一次。
3. 用 `httptest` 测一个带中间件的接口，断言状态码与 body。
4. 对 `+=` 与 `strings.Builder` 各写一个 benchmark，比较 `allocs/op`。
5. 用 pprof 抓 `/slow` 的 CPU profile，定位到具体行后优化并复测。
