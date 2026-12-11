---
title: 工程布局与依赖注入：cmd、internal 与装配顺序
module: 进阶篇
summary: cmd/internal/pkg 可见性规则、main 只做装配、依赖注入本质与配置分层优先级，讲清工程骨架。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「golang」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

工程目录不是按代码分类堆文件夹，而是按可见性边界和装配位置划线。Go 没有包级访问控制开关，可见性规则靠目录约定配合编译器强制；main 函数只负责把各层拼起来，业务代码不自己造依赖。本章讲 cmd/internal/pkg 可见性规则、main 装配职责、依赖注入本质、装配顺序与配置分层优先级。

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
| `internal` | 编译器强制：只有 internal 父目录树内的包能导入 | 本业务私有实现：repo、service、handler |
| `pkg` | 任何项目都可导入 | 与业务无关、可复用的通用能力 |

### internal 边界是编译器强制

internal 的导入限制是编译器强制的，不是评审约定。在 internal 父目录之外写 import lab/internal/repo，直接编译报错 use of internal package not allowed。这条边界不靠自觉，越界在编译期就被拦下。

### pkg 是对外承诺的 API

pkg 里放的东西默认就是对外承诺的 API，改签名会影响下游；业务私有逻辑不该往 pkg 塞，否则等于把内部实现公开出去。pkg 只放与业务无关、可复用的通用能力，新增包前先判断是否需要被外部导入。

### 为什么 main 只做装配

```
业务层（service / handler）        启动层（cmd/main）
  依赖接口或具体类型               决定具体实现是谁
  不关心实例从哪来                 负责 new、注入、生命周期
  可被替换为测试替身               全局只做一次接线
```

如果 service 内部直接 repo.NewUserRepo()，依赖就被写死在业务代码里；想换内存实现、想打桩测试，都要改业务源码。装配上移之后，业务只声明我需要什么，启动处决定用哪个实现。main 里写业务逻辑会让入口层变成第二份 service，分层失效。

### 依赖注入的本质

依赖注入不是某个框架的专有概念，核心就一条：对象不自己创建自己依赖的东西，而是通过构造函数参数收进来。手写版本构造函数收依赖，main 负责按顺序造出来。业务层自己 new 依赖，依赖被写死，测试打桩要改源码；依赖必须经构造函数注入。

### 装配顺序与注入工具取舍

装配顺序从下往上：repo 无外部依赖，service 收 repo，handler 收 service，main 持有 handler。wire 这类工具的 provider set 思路：每个组件写一个提供者函数，输入依赖、输出组件，登记进集合后工具按依赖关系自动算出装配顺序，生成等价手写装配代码。先用手写版本把依赖关系理顺，再考虑引入生成工具；依赖方向画不清，自动装配只会把混乱放大。

### 配置分层与优先级

| 层级 | 来源 | 优先级 |
| --- | --- | --- |
| 默认值 | 代码里写的兜底 | 最低 |
| 配置文件 | 仓库外或环境内的 yaml 或 env | 中 |
| 环境变量 | 部署环境注入 | 高 |
| 命令行参数 | 启动时显式覆盖 | 最高 |

后一层覆盖前一层；同一份配置在不同环境只覆盖需要变的项。配置读取按默认、文件、环境变量、参数的优先级合并；环境变量没生效，先核对优先级绑定方向是否写反。

### 依赖方向与循环引用

分层依赖方向单向向下：handler 指向 service，service 指向 repo。底层反向引用上层会形成循环依赖，编译直接报错。同一服务两个入口初始化逻辑不一致，多为装配复制粘贴到多个 cmd 子目录；应抽公共初始化函数，入口只传差异项。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| cmd | 可执行入口目录，每个子目录一个服务或工具 |
| internal | 编译器强制私有，父目录树内可导入 |
| pkg | 对外可复用通用库，允许外部导入 |
| 装配 | 启动处构造依赖并接线，集中管生命周期 |
| 依赖注入 | 对象经构造函数收依赖，不自造下游 |
| provider | 输入依赖输出组件的提供者函数 |
| 配置优先级 | 默认、文件、环境变量、参数逐层覆盖 |
| 循环依赖 | 底层反向引用上层，编译报错 |

合格工程骨架与分层混乱的差别在可见性边界、装配上移、注入方式、方向单向、配置分层：

- 合格：入口在 cmd，私有代码落 internal，pkg 只放通用库，构造函数收依赖，main 按顺序装配，依赖单向向下，配置按优先级合并。
- 不合格：业务层自己 new 依赖，私有实现塞 pkg，main 写业务逻辑，配置只认一层，依赖方向倒置形成循环。

**底线：internal 边界编译器强制，pkg 是对外 API；main 只装配、起服务、管生命周期；依赖经构造函数注入，不自造下游；装配从 repo 到 service 到 handler；依赖方向单向向下不循环；配置按默认、文件、环境变量、参数逐层覆盖；先手写理顺依赖再考虑注入生成工具。**

## 二、动手：手写装配的最小工程树与越界导入验证

1. repo 层：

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

2. service 层收 repo：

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

3. handler 层收 service：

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

4. main 按顺序装配：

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

5. 初始化运行并验证越界导入：

```bash
go mod init lab
go run ./cmd/server
# 预期：输出 hello lab-user，装配链 repo → service → handler 接通

# 在 internal 父目录树外新建包 import lab/internal/repo 后：
go build ./cmd/tool
# 预期：编译报 use of internal package lab/internal/repo not allowed
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 编译报 internal package not allowed | 目录树外的包导入了 internal | 导入路径与 internal 父目录层级 |
| 想换测试替身却要改业务源码 | 依赖在业务层内部 new 出来 | 构造函数是否通过参数收依赖 |
| pkg 里类型被到处引用改不动 | 业务私有实现误放进了 pkg | 该类型是否真对外部有复用价值 |
| 装配代码散落在各层构造函数里 | 没有统一启动处接线 | main 是否只做装配、各层是否自造依赖 |
| 环境变量没生效配置仍取文件值 | 优先级绑定方向写反 | 配置读取顺序默认、文件、环境变量、参数 |
| 两个入口初始化逻辑不一致 | 装配复制粘贴到多个 cmd 子目录 | 抽公共初始化函数，入口只传差异项 |
| 循环依赖编译报错 | 分层方向倒置，handler 被 repo 反向引用 | 依赖方向是否始终指向更底层 |

## 四、五个坑

1. **业务层自己 new 依赖**
   现象：依赖被写死，测试打桩要改源码。
   原因：下游实例在业务层内部构造。
   怎么避免：依赖经构造函数参数注入，业务层不创建下游实例。

2. **把私有实现塞进 pkg**
   现象：改签名处处受限，类型被到处引用。
   原因：业务私有逻辑误放对外目录。
   怎么避免：pkg 只放可复用通用能力，私有实现落 internal。

3. **main 里写业务逻辑**
   现象：入口层变成第二份 service，分层失效。
   原因：装配与业务职责混在 main。
   怎么避免：main 只装配、起服务、管生命周期，业务逻辑下沉各层。

4. **配置只认环境变量或只认文件**
   现象：本地、测试、生产无法分层覆盖。
   原因：未按优先级合并多层配置。
   怎么避免：按默认、文件、环境变量、参数优先级合并，只覆盖需变项。

5. **依赖方向倒置形成循环引用**
   现象：底层反向引用上层，编译直接报错。
   原因：分层方向倒置。
   怎么避免：依赖只能从 handler 指向 service 指向 repo，单向向下。

## 五、检查清单

```
[ ] 可执行入口都在 cmd 下，每个子目录对应一个服务或工具
[ ] 业务私有代码全部落在 internal，pkg 只放对外可复用通用库
[ ] 各组件通过构造函数接收依赖，业务层不自己创建下游实例
[ ] main 按 repo、service、handler 顺序装配，生命周期集中管理
[ ] 配置按默认值、文件、环境变量、命令行参数优先级分层覆盖
[ ] 新增包前先判断可见性，是否需要被外部导入再定 internal 还是 pkg
[ ] 分层依赖方向单向向下，不存在底层反向引用上层的循环依赖
[ ] 能说清 internal 限制由编译器强制，越界导入编译期报错
[ ] 理解 provider 思路，先用手写理顺依赖再考虑注入生成工具
[ ] 有练习模块，敢越界导入验证编译报错并跑通装配链
```
