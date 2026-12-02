---
title: Go 交叉编译与最小镜像交付
description: 用 GOOS/GOARCH 交叉编译，配多阶段 Dockerfile 出最小镜像，讲清时区与 CA 证书缺失的坑。
date: 2024-09-06
tags: [Go, 交付, 容器, 构建]
---

### 起因：本地跑得起，容器里起不来

在开发机上 `go build` 出二进制，丢进容器后启动正常；换到另一台架构的节点上报无法执行二进制。镜像里还带着整个构建工具链和源码层，体积几百 MB。交付目标很明确：二进制能在目标平台直接跑，镜像尽量小，运行时不依赖宿主机上的文件。

Go 的交叉编译靠 `GOOS`、`GOARCH` 两个环境变量完成；配合多阶段构建，最终镜像只保留二进制和必要的运行时材料。这篇不写发布流程，只讲编译参数、镜像基础与几个容易漏的运行时依赖。

### 交叉编译：GOOS、GOARCH 与关掉 CGO

默认在当前系统上编译。跨到 Linux 服务端时设置 `GOOS=linux`，按目标 CPU 设 `GOARCH=amd64` 或 `arm64`。纯 Go 代码设置 `CGO_ENABLED=0` 后不需要本机 C 工具链，交叉编译可直接完成。

```bash
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "-s -w" -o app ./cmd/app
```

- `-trimpath` 去掉编译产物里的绝对路径，构建可复现，也不泄露本机目录结构。
- `-s -w` 通过链接器去掉符号表和调试信息，缩小二进制体积。
- 换 arm64 只改 `GOARCH=arm64`。

```bash
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags "-s -w" -o app-arm64 ./cmd/app
```

### 验证架构：file 看 ELF 类型

编译完用 `file app` 确认目标架构，避免把 amd64 二进制塞进 arm64 节点。输出里能看到 ELF 类别和机器类型；对不上就是编译参数没生效。

```bash
file app
# ELF 64-bit LSB executable, x86-64, version 1 (SYSV), statically linked
```

`CGO_ENABLED=0` 且不依赖动态库时，产物是静态链接；一旦启用 CGO 或引入依赖动态库的包，交叉编译会变复杂，目标平台还得带上对应库。

### 多阶段 Dockerfile：构建层与运行层分开

第一阶段用 Go 镜像编译，第二阶段只拷二进制。构建工具链留在前一阶段，不进入最终镜像。

```dockerfile
FROM golang:1.22 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . ./
CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags "-s -w" -o /out/app ./cmd/app

FROM gcr.io/distroless/static
COPY --from=build /out/app /app
ENTRYPOINT ["/app"]
```

### 最小镜像：scratch 与 distroless 的取舍

`FROM scratch` 是空镜像，里面除了拷进去的文件什么都没有，体积最小，但也不带 shell、证书、时区数据。`gcr.io/distroless/static` 同样面向静态二进制，基础材料更齐。能用静态镜像就别带完整发行版运行层。

| 基础镜像 | 特点 | 适用 |
| --- | --- | --- |
| `scratch` | 完全空，需自行补证书与时区 | 二进制自包含、依赖极少 |
| `distroless/static` | 静态二进制优化，已含部分基础材料 | 多数生产服务 |
| 完整发行版 | 带 shell、包管理器、系统库 | 需要现场排障或依赖系统库 |

### scratch 里缺的两样：CA 证书与时区

静态空镜像里没有系统证书和时区数据。程序要发起 HTTPS 请求时，找不到 CA 证书会校验失败；按本地时间格式化日志时，没有时区文件会回到 UTC。解决方式是从构建阶段或基础镜像把对应目录拷进运行层。

```dockerfile
FROM scratch
COPY --from=build /out/app /app
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /usr/share/zoneinfo /usr/share/zoneinfo
ENTRYPOINT ["/app"]
```

证书路径 `/etc/ssl/certs/ca-certificates.crt` 是常见合并证书位置；时区数据目录 `/usr/share/zoneinfo`。distroless 已带这些材料时不必重复拷贝；用 scratch 则要确认程序是否用到 HTTPS 和本地时区，缺哪样补哪样。

### 判断表：交付镜像怎么选

| 情形 | 选择 | 判据 |
| --- | --- | --- |
| 纯 Go 静态二进制 | `CGO_ENABLED=0` 交叉编译 | 不依赖本机 C 工具链 |
| 目标节点 amd64 | `GOARCH=amd64` | 用 `file` 复核架构 |
| 目标节点 arm64 | `GOARCH=arm64` | 同一份源码换参数重编 |
| 追求最小体积 | scratch 或 distroless/static | 不保留构建工具链 |
| 需要 HTTPS 出站 | 补 CA 证书 | 空镜像不带系统证书 |
| 需要按本地时区显示 | 补 zoneinfo | 否则回退 UTC |
| 依赖动态 C 库 | 评估发行版运行层 | 静态方案不适用 |

### 本章要点

- 交叉编译靠 `GOOS`、`GOARCH`，`CGO_ENABLED=0` 让纯 Go 代码脱离 C 工具链
- `-trimpath` 去除绝对路径，`-s -w` 去符号表和调试信息以减小体积
- 产物用 `file` 复核 ELF 架构，避免架构错配
- 多阶段构建把工具链留在构建层，运行层只放二进制
- scratch 与 distroless 是静态首选，完整发行版只在需要现场排障时用
- 空镜像要确认 CA 证书与时区数据，缺什么从构建阶段拷贝什么
