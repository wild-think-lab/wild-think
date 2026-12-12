---
title: 工程布局与依赖注入：cmd、internal 与装配顺序（手把手）
module: 核心篇
summary: 从"main 里 import 二十个包、改一个配置要动三处"讲起，先讲清 cmd/internal/pkg 的边界与"依赖指向内层"的原则，再动手把一个单文件服务拆成四层（入口、handler、service、repo），用构造函数显式注入，最后加配置加载、优雅退出与一个假实现做测试。
minutes: 125
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`（Go 走官方 tar.gz），Rocky 用 `dnf install golang`，Ubuntu 用 `apt install golang-go`；本章不需要数据库，纯内存实现，任何发行版都能跑。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 |
| --- | --- |
| Go | 1.21+ |
| 端口 | 8080 |
| 网络 | 拉依赖用（本章仅标准库） |

```bash
go version
mkdir -p ~/go-lab/layout && cd ~/go-lab/layout && go mod init example.com/layout
# 预期：模块创建成功
```

## 一、先弄懂：目录边界与依赖方向

### 推荐布局

```
layout/
├── cmd/
│   └── api/main.go            # 唯一入口：读配置 → 装配 → 启动 → 优雅退出
├── internal/                   # 外部模块无法 import（编译器保证）
│   ├── config/config.go       # 配置结构 + 加载
│   ├── handler/http.go        # HTTP 层：解析请求、写响应
│   ├── service/user.go        # 业务层：规则、编排
│   └── repo/memory.go         # 存储层：数据访问
├── pkg/                        # 可被外部复用的工具（谨慎，尽量少）
└── go.mod
```

| 目录 | 放什么 | 不能放什么 |
| --- | --- | --- |
| `cmd/*` | `main` 包，只做装配 | 业务逻辑 |
| `internal/*` | 全部业务代码 | 第三方拷贝 |
| `pkg/*` | 真正通用的库 | 业务 |

### 依赖只能向内

```
handler ──► service ──► repo（接口）
   │            ▲
   └── 不直接调 repo
```

**规则**：`service` 定义它需要的接口，`repo` 去实现；这样测试时可以用内存实现替换数据库。

**别让 service import handler**，否则循环依赖立刻报错。

### 为什么显式注入（而不是全局单例）

| 方式 | 可测性 | 依赖可见性 | 并发安全 |
| --- | --- | --- | --- |
| 全局变量 | 差（无法替换） | 差 | 需自己保证 |
| init 里建 | 差 | 差 | 差 |
| 构造函数注入 | 好 | 一眼看清 | 天然 |

## 二、动手 A：先写"坏的"单文件版

### 第 1 步：一个能跑但难改的版本

```bash
mkdir -p cmd/api
cat > cmd/api/main.go <<'EOF'
package main

import (
	"encoding/json"
	"log"
	"net/http"
	"strconv"
	"sync"
)

var (
	users = map[int]string{1: "水冰月"}
	mu    sync.Mutex
)

func getUser(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.Atoi(r.URL.Query().Get("id"))
	mu.Lock()
	name, ok := users[id]
	mu.Unlock()
	if !ok {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	_ = json.NewEncoder(w).Encode(map[string]string{"name": name})
}

func createUser(w http.ResponseWriter, r *http.Request) {
	var body struct{ Name string }
	_ = json.NewDecoder(r.Body).Decode(&body)
	mu.Lock()
	users[len(users)+1] = body.Name
	mu.Unlock()
	w.WriteHeader(http.StatusCreated)
}

func main() {
	http.HandleFunc("/user", getUser)
	http.HandleFunc("/users", createUser)
	log.Fatal(http.ListenAndServe(":8080", nil))
}
EOF

go run ./cmd/api &
sleep 2
curl -s "http://127.0.0.1:8080/user?id=1"; echo
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:8080/users -d '{"name":"水野亚美"}'
# 预期：{"name":"水冰月"} / 201
```

问题：数据、路由、日志、配置全在一个文件；想换存储只能改这里。

## 三、动手 B：拆成四层

### 第 1 步：定义领域模型与 repo 接口

```bash
mkdir -p internal/model internal/repo internal/service internal/handler internal/config

cat > internal/model/user.go <<'EOF'
package model

type User struct {
	ID   int    `json:"id"`
	Name string `json:"name"`
	Age  int    `json:"age"`
}
EOF

cat > internal/repo/user.go <<'EOF'
package repo

import (
	"context"
	"errors"

	"example.com/layout/internal/model"
)

var ErrNotFound = errors.New("user not found")

// UserRepo 由使用者（service）定义需求，实现者（repo）来满足
type UserRepo interface {
	Get(ctx context.Context, id int) (model.User, error)
	Create(ctx context.Context, u model.User) (model.User, error)
	List(ctx context.Context, limit int) ([]model.User, error)
}
EOF
```

**接口放哪**：Go 的惯例是"接口在使用方定义"，所以也可以放 `service`；放 `repo` 也可接受（本章放 repo 便于对照）。

### 第 2 步：内存实现

```bash
cat > internal/repo/memory.go <<'EOF'
package repo

import (
	"context"
	"sort"
	"sync"

	"example.com/layout/internal/model"
)

type MemoryUserRepo struct {
	mu    sync.RWMutex
	seq   int
	users map[int]model.User
}

func NewMemoryUserRepo() *MemoryUserRepo {
	r := &MemoryUserRepo{users: map[int]model.User{}}
	_, _ = r.Create(context.Background(), model.User{Name: "水冰月", Age: 20})
	return r
}

func (r *MemoryUserRepo) Get(_ context.Context, id int) (model.User, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	u, ok := r.users[id]
	if !ok {
		return model.User{}, ErrNotFound
	}
	return u, nil
}

func (r *MemoryUserRepo) Create(_ context.Context, u model.User) (model.User, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.seq++
	u.ID = r.seq
	r.users[u.ID] = u
	return u, nil
}

func (r *MemoryUserRepo) List(_ context.Context, limit int) ([]model.User, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]model.User, 0, len(r.users))
	for _, u := range r.users {
		out = append(out, u)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}
EOF
```

### 第 3 步：业务层（规则都在这里）

```bash
cat > internal/service/user.go <<'EOF'
package service

import (
	"context"
	"errors"
	"fmt"

	"example.com/layout/internal/model"
	"example.com/layout/internal/repo"
)

var ErrInvalid = errors.New("参数不合法")

type UserService struct {
	repo repo.UserRepo
}

func NewUserService(r repo.UserRepo) *UserService {
	return &UserService{repo: r}
}

func (s *UserService) GetUser(ctx context.Context, id int) (model.User, error) {
	if id <= 0 {
		return model.User{}, fmt.Errorf("%w: id 必须为正", ErrInvalid)
	}
	return s.repo.Get(ctx, id)
}

func (s *UserService) CreateUser(ctx context.Context, name string, age int) (model.User, error) {
	if name == "" {
		return model.User{}, fmt.Errorf("%w: name 必填", ErrInvalid)
	}
	if age < 0 || age > 150 {
		return model.User{}, fmt.Errorf("%w: age 超出范围", ErrInvalid)
	}
	return s.repo.Create(ctx, model.User{Name: name, Age: age})
}

func (s *UserService) ListUsers(ctx context.Context, limit int) ([]model.User, error) {
	if limit <= 0 || limit > 100 {
		limit = 20
	}
	return s.repo.List(ctx, limit)
}
EOF
```

### 第 4 步：HTTP 层（只做协议转换）

```bash
cat > internal/handler/http.go <<'EOF'
package handler

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"

	"example.com/layout/internal/model"
	"example.com/layout/internal/repo"
	"example.com/layout/internal/service"
)

type API struct {
	svc *service.UserService
}

func NewAPI(svc *service.UserService) *API { return &API{svc: svc} }

func (a *API) Routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /user", a.getUser)
	mux.HandleFunc("POST /users", a.createUser)
	mux.HandleFunc("GET /users", a.listUsers)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]string{"status": "ok"})
	})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (a *API) getUser(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.Atoi(r.URL.Query().Get("id"))
	if err != nil {
		writeJSON(w, 400, map[string]string{"error": "id 必须是整数"})
		return
	}
	u, err := a.svc.GetUser(r.Context(), id)
	switch {
	case errors.Is(err, service.ErrInvalid):
		writeJSON(w, 400, map[string]string{"error": err.Error()})
	case errors.Is(err, repo.ErrNotFound):
		writeJSON(w, 404, map[string]string{"error": "用户不存在"})
	case err != nil:
		writeJSON(w, 500, map[string]string{"error": "内部错误"})
	default:
		writeJSON(w, 200, u)
	}
}

func (a *API) createUser(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name string `json:"name"`
		Age  int    `json:"age"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, 400, map[string]string{"error": "JSON 解析失败"})
		return
	}
	u, err := a.svc.CreateUser(r.Context(), body.Name, body.Age)
	if errors.Is(err, service.ErrInvalid) {
		writeJSON(w, 422, map[string]string{"error": err.Error()})
		return
	}
	if err != nil {
		writeJSON(w, 500, map[string]string{"error": "内部错误"})
		return
	}
	writeJSON(w, 201, u)
}

func (a *API) listUsers(w http.ResponseWriter, r *http.Request) {
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	us, err := a.svc.ListUsers(r.Context(), limit)
	if err != nil {
		writeJSON(w, 500, map[string]string{"error": "内部错误"})
		return
	}
	if us == nil {
		us = []model.User{}
	}
	writeJSON(w, 200, us)
}
EOF
```

**`GET /user` 这种带方法的路由需要 Go 1.22+**；1.21 及以下改用 `mux.HandleFunc("/user", ...)` 并在 handler 里判 `r.Method`。

### 第 5 步：配置层

```bash
cat > internal/config/config.go <<'EOF'
package config

import (
	"fmt"
	"os"
	"strconv"
	"time"
)

type Config struct {
	Addr            string
	ShutdownTimeout time.Duration
	LogLevel        string
}

func Load() (Config, error) {
	c := Config{
		Addr:            env("ADDR", ":8080"),
		ShutdownTimeout: 10 * time.Second,
		LogLevel:        env("LOG_LEVEL", "info"),
	}
	if v := os.Getenv("SHUTDOWN_TIMEOUT_SEC"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil {
			return c, fmt.Errorf("SHUTDOWN_TIMEOUT_SEC 不是整数: %w", err)
		}
		c.ShutdownTimeout = time.Duration(n) * time.Second
	}
	return c, nil
}

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}
EOF
```

### 第 6 步：装配（唯一知道全部依赖的地方）

```bash
cat > cmd/api/main.go <<'EOF'
package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os/signal"
	"syscall"
	"time"

	"example.com/layout/internal/config"
	"example.com/layout/internal/handler"
	"example.com/layout/internal/repo"
	"example.com/layout/internal/service"
)

func main() {
	cfg, err := config.Load()
	if err != nil {
		log.Fatalf("配置加载失败: %v", err)
	}

	// 装配顺序：最底层 → 最外层
	userRepo := repo.NewMemoryUserRepo()
	userSvc := service.NewUserService(userRepo)
	api := handler.NewAPI(userSvc)

	mux := http.NewServeMux()
	api.Routes(mux)

	srv := &http.Server{
		Addr:              cfg.Addr,
		Handler:           mux,
		ReadHeaderTimeout: 3 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	go func() {
		log.Printf("listen %s", cfg.Addr)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("listen: %v", err)
		}
	}()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	<-ctx.Done()

	shutCtx, cancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
	defer cancel()
	if err := srv.Shutdown(shutCtx); err != nil {
		log.Printf("shutdown: %v", err)
	}
	log.Println("bye")
}
EOF

gofmt -l . ; go vet ./... && echo "检查通过"
go run ./cmd/api &
sleep 2
curl -s "http://127.0.0.1:8080/user?id=1"; echo
curl -s -X POST http://127.0.0.1:8080/users -d '{"name":"水野亚美","age":21}'; echo
curl -s "http://127.0.0.1:8080/users?limit=5"; echo
curl -s -o /dev/null -w 'bad=%{http_code}\n' "http://127.0.0.1:8080/user?id=abc"
curl -s -o /dev/null -w 'nf=%{http_code}\n' "http://127.0.0.1:8080/user?id=999"
# 预期：用户 json / 201 新建 / 列表 / bad=400 / nf=404
```

## 四、动手 C：用假实现测试 + 边界收尾

### 第 1 步：service 层单测（不需要 HTTP，也不需要数据库）

```bash
cat > internal/service/user_test.go <<'EOF'
package service

import (
	"context"
	"errors"
	"testing"

	"example.com/layout/internal/model"
	"example.com/layout/internal/repo"
)

type fakeRepo struct {
	data map[int]model.User
	err  error
}

func (f *fakeRepo) Get(_ context.Context, id int) (model.User, error) {
	if f.err != nil {
		return model.User{}, f.err
	}
	u, ok := f.data[id]
	if !ok {
		return model.User{}, repo.ErrNotFound
	}
	return u, nil
}

func (f *fakeRepo) Create(_ context.Context, u model.User) (model.User, error) {
	u.ID = len(f.data) + 1
	f.data[u.ID] = u
	return u, nil
}

func (f *fakeRepo) List(_ context.Context, limit int) ([]model.User, error) {
	out := make([]model.User, 0, len(f.data))
	for _, u := range f.data {
		out = append(out, u)
	}
	return out, nil
}

func TestCreateUser_Invalid(t *testing.T) {
	s := NewUserService(&fakeRepo{data: map[int]model.User{}})
	cases := []struct{ name string; age int }{
		{"", 20}, {"水冰月", -1}, {"水冰月", 200},
	}
	for _, c := range cases {
		if _, err := s.CreateUser(context.Background(), c.name, c.age); !errors.Is(err, ErrInvalid) {
			t.Fatalf("%v 应该返回 ErrInvalid，得到 %v", c, err)
		}
	}
}

func TestGetUser_NotFound(t *testing.T) {
	s := NewUserService(&fakeRepo{data: map[int]model.User{}})
	_, err := s.GetUser(context.Background(), 1)
	if !errors.Is(err, repo.ErrNotFound) {
		t.Fatalf("期望 ErrNotFound，得到 %v", err)
	}
}

func TestGetUser_OK(t *testing.T) {
	s := NewUserService(&fakeRepo{data: map[int]model.User{1: {ID: 1, Name: "水冰月", Age: 20}}})
	u, err := s.GetUser(context.Background(), 1)
	if err != nil || u.Name != "水冰月" {
		t.Fatalf("u=%v err=%v", u, err)
	}
}
EOF

go test ./internal/... -v 2>&1 | tail -10
# 预期：三个用例全 PASS
```

**假实现让业务层测试不依赖网络与数据库**，速度是毫秒级。

### 第 2 步：HTTP 层测试

```bash
cat > internal/handler/http_test.go <<'EOF'
package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"example.com/layout/internal/repo"
	"example.com/layout/internal/service"
)

func newTestServer() *httptest.Server {
	svc := service.NewUserService(repo.NewMemoryUserRepo())
	mux := http.NewServeMux()
	NewAPI(svc).Routes(mux)
	return httptest.NewServer(mux)
}

func TestGetUser(t *testing.T) {
	srv := newTestServer()
	defer srv.Close()

	resp, err := http.Get(srv.URL + "/user?id=1")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var u struct{ Name string }
	_ = json.NewDecoder(resp.Body).Decode(&u)
	if resp.StatusCode != 200 || u.Name != "水冰月" {
		t.Fatalf("status=%d u=%v", resp.StatusCode, u)
	}
}

func TestCreateUserInvalid(t *testing.T) {
	srv := newTestServer()
	defer srv.Close()

	resp, err := http.Post(srv.URL+"/users", "application/json", strings.NewReader(`{"name":"","age":0}`))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 422 {
		t.Fatalf("期望 422，得到 %d", resp.StatusCode)
	}
}
EOF

go test ./... -race 2>&1 | tail -6
# 预期：ok 三个包，无 race
```

### 第 3 步：确认边界真的被编译器保护

```bash
mkdir -p /tmp/outside && cd /tmp/outside
cat > main.go <<'EOF'
package main

import _ "example.com/layout/internal/service"

func main() {}
EOF
cat > go.mod <<'EOF'
module example.com/outside

go 1.23

require example.com/layout v0.0.0
replace example.com/layout => /root/go-lab/layout
EOF
go build ./... 2>&1 | head -3
# 预期：use of internal package example.com/layout/internal/service not allowed
cd ~/go-lab/layout
```

**这就是 `internal` 的最大价值**：外部模块想乱 import 会被编译器拒绝。

### 第 4 步：加一个"依赖方向"自检

```bash
cat > Makefile <<'EOF'
.PHONY: check test run
check:
	gofmt -l . && go vet ./...
	@echo "检查通过"

test:
	go test ./... -race -cover

run:
	go run ./cmd/api
EOF

make check test 2>&1 | tail -6
# 预期：检查通过 + 覆盖率
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `import cycle not allowed` | 层间反向依赖 | 谁 import 了谁 |
| `use of internal package not allowed` | 外部模块引用 internal | 属正常保护 |
| handler 里出现 SQL | 分层被破坏 | 把查询下沉到 repo |
| 测试要起数据库 | 直接依赖具体实现 | 用接口 + 假实现 |
| main 越来越长 | 装配与业务混在一起 | 只留装配与启停 |
| 路由 404 | Go 版本 < 1.22 用方法路由 | 改 `HandleFunc` 判方法 |
| 配置散落各处 | 没统一 config 包 | 集中到 `config.Load()` |

## 六、五个坑

1. **service 里 import handler**
   现象：循环依赖。
   怎么避免：依赖单向，handler 只被 main 引用。

2. **接口定义在实现方却塞满方法**
   现象：假实现要写一堆。
   怎么避免：按使用方需求拆分小接口。

3. **main 里写业务**
   现象：无法单测。
   怎么避免：main 只装配。

4. **`pkg/` 塞业务代码**
   现象：别人乱 import 你内部实现。
   怎么避免：业务一律 `internal/`。

5. **配置读散各处**
   现象：改一个环境变量要找十处。
   怎么避免：`config.Load()` 一处出口。

## 七、本章要点与练习

**要点**

- `cmd` 只装配，`internal` 装业务，`pkg` 少而通用；
- 依赖单向向内：handler → service → repo 接口；
- 构造函数显式注入，替身实现让测试飞快；
- 配置集中 `Load()`，失败要 `%w` 上抛；
- `internal` 的边界由编译器保证。

**练习**

1. 按本章骨架拆完四层，`make check` 通过。
2. 给 service 写 3 个单测，用 fakeRepo 不依赖 HTTP。
3. 用 httptest 测 `GET /user?id=abc` 返回 400。
4. 在外部模块 import `internal/service`，记录编译器报错原文。
5. 加一个 `DELETE /users` 接口，把权限校验放在哪一层并说明理由。
