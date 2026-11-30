---
title: 工程布局与依赖注入：cmd、internal 与装配顺序
module: 进阶篇
summary: cmd/internal/pkg 可见性规则、main 只做装配、依赖注入本质与配置分层优先级，讲清工程骨架。
minutes: 55
---

## 一、先弄懂它是什么

**工程目录不是按"代码分类"堆文件夹，而是按可见性边界和装配位置划线。** Go 没有包级访问控制开关，可见性规则靠目录约定配合编译器强制；`main` 函数只负责把各层拼起来，业务代码不自己造依赖。

### 三个核心目录的可见性规则

```
app/
├── cmd/
│   └── server/
│       └── main.go          # 可执行入口，只做装配
├── internal/
│   ├── repo/                # 仅 internal 父目录树内可被导入
│   ├── service/
│   └── handler/
└── pkg/
    └── kit/                 # 对外可复用的通用库，允许外部导入
```

| 目录 | 可见性 | 装什么 |
| --- | --- | --- |
| `cmd` | 每个子目录一个可执行入口 | 启动、读配置、构造依赖、起服务 |
| `internal` | 编译器强制：只有 `internal` 的父目录树内的包能导入 | 本业务私有实现：repo、service、handler |
| `pkg` | 任何项目都可导入 | 与业务无关、可复用的通用能力 |

**判据一**：`internal` 的导入限制是**编译器强制**的，不是评审约定。在 `internal` 父目录之外写 `import lab/internal/repo`，直接编译报错 `use of internal package ... not allowed`。

**判据二**：`pkg` 里放的东西默认就是对外承诺的 API，改签名会影响下游；业务私有逻辑不该往 `pkg` 塞，否则等于把内部实现公开出去。

### 为什么 main 只做装配

```
业务层（service / handler）        启动层（cmd/main）
  依赖接口或具体类型               决定具体实现是谁
  不关心实例从哪来                 负责 new、注入、生命周期
  可被替换为测试替身               全局只做一次接线
```

**判据三**：如果 `service` 内部直接 `repo.NewUserRepo()`，依赖就被写死在业务代码里；想换内存实现、想打桩测试，都要改业务源码。装配上移之后，业务只声明"我需要什么"，启动处决定"用哪个实现"。

### 依赖注入的本质：把"谁来 new"挪出业务代码

依赖注入不是某个框架的专有概念，核心就一条：**对象不自己创建自己依赖的东西，而是通过构造函数参数收进来。**

```go
// 手写版本：构造函数收依赖，main 负责按顺序造出来
func NewUserService(r *repo.UserRepo) *service.UserService
```

```
装配顺序（从下往上）：
repo（无外部依赖）→ service（收 repo）→ handler（收 service）→ main 持有 handler
```

wire 这类工具的 provider set 思路：每个组件写一个"提供者"函数（输入依赖、输出组件），把提供者登记进一个集合，工具按依赖关系自动算出装配顺序，生成等价的手写装配代码。**判据四**：先用手写版本把依赖关系理顺，再考虑引入生成工具；依赖方向画不清，自动装配只会把混乱放大。

### 配置分层与优先级

| 层级 | 来源 | 优先级 |
| --- | --- | --- |
| 默认值 | 代码里写的兜底 | 最低 |
| 配置文件 | 仓库外或环境内的 yaml / env | 中 |
| 环境变量 | 部署环境注入 | 高 |
| 命令行参数 | 启动时显式覆盖 | 最高 |

后一层覆盖前一层；同一份配置在不同环境只覆盖需要变的项。viper 这类库把这四层统一到一个读取入口，默认值、配置文件、环境变量、命令行参数按优先级合并；具体绑定键名与自动转换规则以当前版本文档为准。

## 二、动手：手写装配的最小工程树与越界导入验证

示意：下面是一个可编译的最小骨架，模块名取 `lab`；代码落在 `cmd/server`、`internal/repo`、`internal/service`、`internal/handler`，本地 `go run ./cmd/server` 即可跑通。

```go
// internal/repo/user.go
package repo

import "errors"

var ErrNotFound = errors.New("user not found")

type User struct {
	ID   int
	Name string
}

type UserRepo struct{}

func NewUserRepo() *UserRepo { return &UserRepo{} }

func (r *UserRepo) Get(id int) (*User, error) {
	if id <= 0 {
		return nil, ErrNotFound
	}
	return &User{ID: id, Name: "lab-user"}, nil
}
```

```go
// internal/service/user.go
package service

import "lab/internal/repo"

type UserService struct {
	repo *repo.UserRepo
}

func NewUserService(r *repo.UserRepo) *UserService {
	return &UserService{repo: r}
}

func (s *UserService) DisplayName(id int) (string, error) {
	u, err := s.repo.Get(id)
	if err != nil {
		return "", err
	}
	return u.Name, nil
}
```

```go
// internal/handler/user.go
package handler

import "lab/internal/service"

type UserHandler struct {
	svc *service.UserService
}

func NewUserHandler(s *service.UserService) *UserHandler {
	return &UserHandler{svc: s}
}

func (h *UserHandler) Greet(id int) (string, error) {
	name, err := h.svc.DisplayName(id)
	if err != nil {
		return "", err
	}
	return "hello " + name, nil
}
```

```go
// cmd/server/main.go
package main

import (
	"fmt"
	"log"

	"lab/internal/handler"
	"lab/internal/repo"
	"lab/internal/service"
)

func main() {
	r := repo.NewUserRepo()
	s := service.NewUserService(r)
	h := handler.NewUserHandler(s)

	msg, err := h.Greet(1)
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(msg)
}
```

```bash
go mod init lab
go run ./cmd/server
```

越界导入验证：在 `cmd/server/main.go` 之外、`internal` 父目录树之外新建一个包（例如 `cmd/tool/main.go`），写 `import "lab/internal/repo"`，执行：

```bash
go build ./cmd/tool
```

**观察点**：编译直接报 `use of internal package lab/internal/repo not allowed`；这证明 `internal` 的边界由编译器强制，而不是靠代码评审自觉。再回到 `cmd/server`，`go run` 输出 `hello lab-user`，说明装配链 repo → service → handler 完整接通。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 编译报 `use of internal package not allowed` | 目录树外的包导入了 `internal` | 导入路径与 `internal` 的父目录层级 |
| 想换测试替身却要改业务源码 | 依赖在业务层内部 `new` 出来 | 构造函数是否通过参数收依赖 |
| `pkg` 里的类型被到处引用，改不动 | 业务私有实现误放进了 `pkg` | 该类型是否真的对外部有复用价值 |
| 装配代码散落在各层构造函数里 | 没有统一启动处接线 | main 是否只做装配、各层是否自造依赖 |
| 环境变量没生效，配置仍取文件值 | 优先级绑定方向写反 | 配置读取顺序：默认 → 文件 → 环境变量 → 参数 |
| 同一服务两个入口初始化逻辑不一致 | 装配复制粘贴到多个 `cmd` 子目录 | 抽公共初始化函数，入口只传差异项 |
| 循环依赖编译报错 | 分层方向倒置，handler 被 repo 反向引用 | 依赖方向是否始终指向更底层 |

## 四、五个坑

1. **业务层自己 `new` 依赖**：依赖被写死，测试打桩要改源码；依赖必须经构造函数注入。
2. **把私有实现塞进 `pkg`**：等于对外公开 API，后续改签名处处受限；`pkg` 只放可复用通用能力。
3. **main 里写业务逻辑**：入口层变成第二份 service，分层失效；main 只装配、起服务、管生命周期。
4. **配置只认环境变量或只认文件**：本地、测试、生产无法分层覆盖；按默认 → 文件 → 环境变量 → 参数的优先级合并。
5. **依赖方向倒置形成循环引用**：底层反向引用上层，编译直接报错；依赖只能从 handler 指向 service 指向 repo。

## 五、检查清单

```text
[ ] 可执行入口都在 `cmd` 下，每个子目录对应一个服务或工具
[ ] 业务私有代码全部落在 `internal`，`pkg` 只放对外可复用的通用库
[ ] 各组件通过构造函数接收依赖，业务层不自己创建下游实例
[ ] main 按 repo → service → handler 的顺序装配，生命周期集中管理
[ ] 配置按默认值、文件、环境变量、命令行参数的优先级分层覆盖
[ ] 新增包前先判断可见性：是否需要被外部导入，再决定放 internal 还是 pkg
[ ] 分层依赖方向单向向下，不存在底层反向引用上层的循环依赖
```
