---
title: 第 2 章 · 镜像工程化：做出小、快、可追溯的镜像
module: 入门篇
summary: 多阶段构建只留运行时产物，权衡基础镜像，理顺分层缓存、非 root、健康检查与版本追溯。
minutes: 35
---

## 一、先弄懂它是什么

把镜像想成出差打包行李：行李箱里只带路上要用的衣物证件，没必要把做饭的锅、装修工具一起塞进去；运行镜像里只留程序跑起来需要的东西，编译工具链、源码、测试文件都不该跟着上船。一个好镜像要做到四件事：体积小、构建启动快、能追溯到代码版本、权限与漏洞可控。

一句话定义：镜像工程化是用多阶段构建、基础镜像取舍、分层缓存、非 root 运行与健康检查，产出可复现、可追溯、攻击面小的运行镜像；它解决的是镜像臃肿、构建慢、版本对不上、容器权限过宽这类问题。边界：本章不负责把镜像推上仓库、不负责编排调度，漏洞扫描只讲接入位置，深入安全加固另见安全章节。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 多阶段构建 | 用一个临时阶段编译产物，再把产物拷进精简运行镜像，构建工具链不进最终层 |
| 基础镜像 | 运行阶段所基于的系统或语言镜像，决定体积、库兼容性与可用工具 |
| 分层缓存 | 每条指令生成一层，某层变化后它及之后的层都要重建，顺序影响缓存命中 |
| digest | 镜像内容的摘要值，按摘要拉取能固定到完全一致的版本，不随 tag 漂移 |
| SBOM | 软件物料清单，列出镜像里包含的组件与版本，供漏洞分析与追溯 |
| 非 root | 容器进程以普通用户身份运行，降低被攻破后拿到高权限的风险 |
| HEALTHCHECK | 镜像内置的健康检查指令，周期性探测服务是否可用 |
| .dockerignore | 构建上下文排除清单，把源码历史、依赖目录、日志等挡在镜像外 |
| glibc / musl | 两类 C 标准库，部分二进制只兼容其中一种，alpine 默认 musl |

## 二、动手：构建一个只留运行时产物的镜像

**Step 1｜确认前提并建立练习目录**

为什么：动手前先确认容器运行时与构建工具可用，避免写好 Dockerfile 后卡在环境上。

```bash
mkdir -p ~/lab/image-engineering && cd ~/lab/image-engineering
# 预期：目录创建成功，Dockerfile 与源码放到这里
docker version --format '{{.Server.Version}}'
# 预期：打印运行时版本号；取不到说明运行时未安装或未启动
```

偏差排查：报 Cannot connect 时先启动本地容器运行时；命令不存在则先装运行时，不要跳过前提直接讨论镜像优化。

**Step 2｜写多阶段构建，把编译产物拷进运行镜像**

为什么：编译工具链和源码体积大、运行时用不到，多阶段构建让最终镜像只留可执行产物，是最直接的瘦身手段。

```dockerfile
# Dockerfile
FROM registry.example.com/golang:1.24 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -ldflags="-s -w" -o /out/app ./cmd/app

FROM registry.example.com/distroless/static:nonroot
COPY --from=build /out/app /app
USER nonroot:nonroot
ENTRYPOINT ["/app"]
```

```bash
docker build -t registry.example.com/order-api:local .
# 预期：构建成功，最终镜像层数少、体积远小于带 Go 工具链的单阶段镜像
```

偏差排查：最终镜像仍很大时，检查运行阶段是否误 COPY 了源码目录或依赖缓存；产物要只拷编译后的二进制，不要把整个构建目录复制进去。

**Step 3｜按运行需求选基础镜像，认清 glibc 坑**

为什么：三类常见精简基础镜像各有取舍，选错库兼容会导致二进制在运行阶段直接起不来。

| 基础镜像 | 体积量级 | 适用场景 | 注意点 |
| --- | --- | --- | --- |
| distroless | 极小 | Go、Rust 等静态二进制 | 无 shell，排障要靠日志与临时调试容器 |
| alpine | 约 5 MB | 需要 shell 或小体积工具 | 默认 musl，依赖 glibc 的二进制可能跑不起来 |
| debian slim | 约 30 MB | 通用服务、需要 glibc 兼容 | 体积大于 alpine，但库行为更接近常规发行版 |

```bash
docker run --rm registry.example.com/order-api:local ldd /app 2>/dev/null || echo "静态二进制，无动态库依赖"
# 预期：静态二进制打印无动态依赖；需要动态库的程序应核对基础镜像是否提供同一套库
```

偏差排查：在 alpine 上启动报找不到库或 DNS 行为异常时，先判断程序是否依赖 glibc；确有 glibc 需求就换 slim 或 distroless 对应变体，不要在 musl 镜像里硬补兼容。

**Step 4｜理顺分层缓存顺序，补 .dockerignore**

为什么：依赖文件很少变化，代码经常变化；把变化频率低的层放前面，改代码时才能命中依赖层缓存，不必每次重装依赖。

```dockerfile
# 好的顺序：先依赖，后代码
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN go build -o /out/app ./cmd/app
```

```text
# .dockerignore
.git
*.log
tests
docs
node_modules
dist
.env
```

```bash
docker build -t registry.example.com/order-api:local .
# 预期：只改业务代码后，go mod download 层直接命中缓存，构建明显更快
```

偏差排查：每次构建都在重装依赖，说明 COPY 代码在依赖文件之前；.git、日志进了镜像，说明缺 .dockerignore 或排除条目不全，构建上下文偏大。

**Step 5｜加非 root 与健康检查，用 digest 固定版本**

为什么：root 运行放大容器逃逸后果；健康检查让运行时知道服务是否真的可用；浮动 tag 无法复现与回滚，摘要固定才能追溯到确切构建。

```dockerfile
RUN addgroup -S app && adduser -S app -G app
USER app
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["/app", "-healthcheck"]
```

```bash
docker build -t registry.example.com/order-api:local .
docker inspect registry.example.com/order-api:local --format '{{index .RepoDigests 0}}'
# 预期：推送仓库后打印形如 仓库/镜像@sha256:摘要 的记录，按 digest 拉取可固定到该版本
```

偏差排查：健康检查只探容器进程、不探接口意义有限；检查命令不要依赖数据库等外部依赖，下游抖动会把本服务误判不健康，造成集体重启。start-period 要给慢启动应用留出启动时间，否则刚起就被算失败。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 最终镜像体积接近编译阶段大小 | 运行镜像误带进工具链或源码目录 | 检查运行阶段 COPY 的来源，只保留编译产物 |
| alpine 启动报缺库或 DNS 异常 | 程序依赖 glibc，alpine 为 musl | 用 ldd 核对动态依赖，换 slim 或对应 distroless 变体 |
| 改一行代码就要重装一遍依赖 | 依赖层排在代码层之后，缓存未命中 | 调整 Dockerfile 顺序，先 COPY 依赖文件再下载依赖 |
| 构建上下文很大、上传很慢 | 缺 .dockerignore，.git 与依赖目录被打包 | 补 .dockerignore，排除源码历史、日志与本地依赖目录 |
| 容器内进程是 root | Dockerfile 未声明普通用户 | 查看 USER 指令与容器运行用户，补 adduser 与 USER |
| 同一个 tag 两次部署行为不一致 | tag 浮动，指向的镜像内容已变 | 查 RepoDigests，改用 digest 或不可变版本标识部署 |
| 服务进程活着但接口不通 | 健康检查只看进程，没探接口 | 核对 HEALTHCHECK 命令是否访问真实健康端点 |

## 四、五个坑

1. **把构建工具链留在运行镜像里**：编译阶段的 SDK、源码、依赖缓存跟着进最终层，镜像体积膨胀、攻击面变大。错了会怎样：拉取镜像慢、部署节点磁盘吃紧，包里还带着不必要的工具；正确做法是多阶段构建，运行阶段只拷产物。
2. **盲目选 alpine 图小**：alpine 用 musl 而非 glibc，部分二进制、动态库与 locale、DNS 行为不兼容。错了会怎样：镜像虽小，启动却报缺库或运行行为异常；先核对程序的库依赖，再在 distroless、alpine、slim 之间选型。
3. **把代码层放在依赖层前面**：每条指令一层，代码一变动，排在它后面的依赖层也全部失效重建。错了会怎样：每次改代码都重新下载依赖，构建时间拉长；依赖文件先 COPY，依赖下载再跑，代码最后 COPY。
4. **容器里以 root 身份跑服务**：进程拿到容器内最高权限，一旦被攻破，逃逸后直接面对宿主高权限。错了会怎样：安全短板被放大；要在 Dockerfile 或编排层声明非 root 用户，并关闭特权提权。
5. **用 latest 或浮动 tag 当部署版本**：同一个 tag 在不同时间指向不同镜像，出问题无法回退到"上一次那个"。错了会怎样：复现故障找不到确切产物，回滚只能凭记忆；tag 绑定提交标识，部署记录 digest，配合 SBOM 与漏洞扫描把版本链补齐。

## 五、检查清单

```text
[ ] 最终镜像只保留运行所需产物，编译工具链与源码不进入运行阶段
[ ] 能按静态二进制、glibc 需求、调试需求说明 distroless、alpine、slim 的取舍
[ ] 依赖层排在代码层之前，改代码能命中依赖下载缓存
[ ] 有 .dockerignore，排除源码历史、日志、本地依赖与临时文件
[ ] 服务以非 root 用户运行，未保留不需要的特权提权
[ ] 配了 HEALTHCHECK，start-period 合理，检查不依赖下游外部服务
[ ] 部署记录镜像 digest 与提交标识，不依赖浮动 latest tag
[ ] 练习目录保留 Dockerfile 与 .dockerignore，敢重新构建核对体积变化
```
