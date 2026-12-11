---
title: 第 2 章 · 镜像工程化：做出小、快、可追溯的镜像
module: 入门篇
summary: 多阶段构建只留运行时产物，权衡基础镜像，理顺分层缓存、非 root、健康检查与版本追溯。
minutes: 35
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「cloud-native」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

把镜像想成出差打包行李：行李箱里只带路上要用的衣物证件，没必要把做饭的锅、装修工具一起塞进去；运行镜像里只留程序跑起来需要的东西，编译工具链、源码、测试文件都不该跟着上船。一个好镜像要做到四件事：体积小、构建启动快、能追溯到代码版本、权限与漏洞可控。本章讲构建技术与镜像内容；标签命名规范、仓库保留与扫描准入归 docker/11，观测容量归 cloud-native/06，本章不重复。

### 多阶段构建只留运行产物

多阶段构建用临时阶段编译产物，再把产物拷进精简运行镜像，构建工具链不进最终层。编译阶段的 SDK、源码、依赖缓存体积大、运行时用不到；最终镜像只拷编译后的二进制或产物目录，是最直接的瘦身手段。运行阶段若误 COPY 源码目录或依赖缓存，体积会接近编译阶段大小。

### 基础镜像取舍：distroless、scratch、alpine、slim

四类精简基础镜像各有取舍。distroless 极小、无 shell，适合 Go/Rust 静态二进制，排障靠日志与临时调试容器。scratch 是空镜像，只放静态二进制，体积最小但没有任何系统工具。alpine 约 5MB，需要 shell 或小体积工具时可选，但默认 musl libc，依赖 glibc 的二进制可能跑不起来。debian slim 约 30MB，通用服务、需要 glibc 兼容时用，库行为更接近常规发行版。选错库兼容会导致二进制在运行阶段直接起不来。

### 层顺序与缓存命中

每条指令生成一层只读层，某层变化后它及之后的层都要重建，顺序影响缓存命中。依赖文件很少变化，代码经常变化；把变化频率低的层放前面，改代码时才能命中依赖层缓存。好的顺序是先 COPY 依赖清单，再下载依赖，最后 COPY 代码。配合 .dockerignore 把 .git、日志、本地依赖目录、测试文档挡在构建上下文之外。

### 构建参数与可复现构建

可复现构建要求同一源码与参数每次产出内容一致。ARG 把版本号、构建时间、提交哈希作为构建参数传入，而不是写死在镜像里；固定基础镜像 digest，避免基础镜像浮动导致结果漂移。依赖清单锁定版本，不在构建时拉浮动最新版。同样 Dockerfile 两次构建产物不同，回滚就无法确认拉到的是哪一版。

### SBOM 与签名

SBOM 软件物料清单列出镜像里包含的组件与版本，供漏洞分析与追溯；构建产物同时导出 SBOM，出漏洞时能快速判断哪些镜像受影响。签名对镜像做内容签名，部署侧只允许验签通过的镜像拉取，防止镜像被篡改或替换。前者回答里面有什么，后者回答有没有被改过；漏洞扫描与准入策略归 docker/11。

### OCI 标签做可追溯

org.opencontainers.image.* 是标准镜像标签约定：源码地址、版本、提交哈希、构建时间、作者等写进镜像元数据。配合 digest 固定版本：tag 绑定提交标识，部署记录 digest，出问题能从镜像反查到源码版本。HEALTHCHECK 探真实健康端点，不依赖下游外部服务；进程以普通用户身份跑，降低被攻破后拿到高权限的风险。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 多阶段构建 | 临时阶段编译产物，再拷进精简运行镜像，工具链不进最终层 |
| 基础镜像 | 运行阶段所基于的系统或语言镜像，决定体积与库兼容 |
| 分层缓存 | 某层变化后其后层重建，顺序影响缓存命中 |
| ARG | 构建参数，把版本、提交哈希等传入构建而不写死 |
| SBOM | 软件物料清单，列出镜像组件与版本供漏洞分析 |
| 签名 | 对镜像内容签名，部署侧验签通过才允许拉取 |
| OCI 标签 | org.opencontainers.image.* 标准元数据，记录源码与版本 |

合格工程化镜像与随手打包的差别在产物剥离、选型匹配、缓存顺序、可复现与追溯：

- 合格：多阶段只留产物，按库依赖选基础镜像，依赖层在前，ARG 固定构建，带 SBOM 签名与 OCI 标签。
- 不合格：工具链进运行镜像，盲目选 alpine，代码层在前依赖重装，版本浮动不可复现，root 运行无健康检查。

**底线：运行镜像只留产物；选型先核对库依赖；依赖层在前命中缓存；构建参数固定可复现；SBOM 加签名补齐供应链；OCI 标签加 digest 追溯版本；非 root 加健康检查。**

## 二、动手：构建一个只留运行时产物的镜像

1. 确认前提并建立练习目录：

动手前先确认容器运行时与构建工具可用；报 Cannot connect 时先启动本地运行时，命令不存在则先装运行时。

2. 写多阶段构建，把编译产物拷进运行镜像：

编译工具链和源码运行时用不到，多阶段让最终镜像只留可执行产物。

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

最终镜像仍很大时，检查运行阶段是否误 COPY 了源码目录或依赖缓存。

3. 按运行需求选基础镜像，认清 glibc 坑：

选错库兼容会导致二进制直接起不来；alpine 默认 musl，依赖 glibc 的二进制可能跑不起来，需要兼容时换 slim 或对应 distroless 变体。

```bash
docker run --rm registry.example.com/order-api:local ldd /app 2>/dev/null || echo "静态二进制，无动态库依赖"
# 预期：静态二进制打印无动态依赖；动态库程序核对基础镜像是否提供同一套库
```

alpine 上启动报找不到库或 DNS 行为异常，先判断是否依赖 glibc。

4. 理顺分层缓存顺序，补 .dockerignore：

依赖文件少变、代码常变，变化频率低的层放前面才能命中缓存。

```dockerfile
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

每次构建都重装依赖，说明 COPY 代码在依赖文件之前；.git、日志进镜像说明缺 .dockerignore。

5. 加非 root、健康检查与可追溯元数据：

root 运行放大逃逸后果；健康检查让运行时知道服务是否真可用；元数据与 digest 固定版本便于追溯。

```dockerfile
ARG VERSION=dev
ARG COMMIT=unknown
LABEL org.opencontainers.image.version=${VERSION}
LABEL org.opencontainers.image.revision=${COMMIT}
RUN addgroup -S app && adduser -S app -G app
USER app
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["/app", "-healthcheck"]
```

```bash
docker build --build-arg VERSION=1.4.2 --build-arg COMMIT=abc1234 \
  -t registry.example.com/order-api:local .
docker inspect registry.example.com/order-api:local --format '{{index .RepoDigests 0}}'
# 预期：推送仓库后打印 仓库/镜像@sha256:摘要，按 digest 拉取固定到该版本
```

健康检查命令不要依赖数据库等外部依赖，下游抖动会把本服务误判不健康。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 最终镜像体积接近编译阶段大小 | 运行镜像误带进工具链或源码目录 | 检查运行阶段 COPY 来源，只保留编译产物 |
| alpine 启动报缺库或 DNS 异常 | 程序依赖 glibc，alpine 为 musl | ldd 核对动态依赖，换 slim 或对应 distroless 变体 |
| 改一行代码就要重装一遍依赖 | 依赖层排在代码层之后，缓存未命中 | 调整 Dockerfile 顺序，先 COPY 依赖文件再下载依赖 |
| 构建上下文很大、上传很慢 | 缺 .dockerignore，.git 与依赖目录被打包 | 补 .dockerignore，排除源码历史、日志与本地依赖 |
| 同一 tag 两次部署行为不一致 | tag 浮动，指向镜像内容已变 | 查 RepoDigests，改用 digest 或不可变版本标识部署 |
| 出漏洞时说不清镜像里有什么组件 | 未生成并留存 SBOM | 核对构建是否导出物料清单，能否反查组件版本 |
| 服务进程活着但接口不通 | 健康检查只看进程，没探接口 | 核对 HEALTHCHECK 命令是否访问真实健康端点 |

## 四、五个坑

1. **把构建工具链留在运行镜像里**
   现象：拉取镜像慢、部署节点磁盘吃紧，包里还带着不必要工具。
   原因：编译阶段 SDK、源码、依赖缓存跟着进最终层，体积膨胀攻击面变大。
   怎么避免：多阶段构建，运行阶段只拷产物。

2. **盲目选 alpine 图小**
   现象：镜像虽小，启动却报缺库或运行行为异常。
   原因：alpine 用 musl 而非 glibc，部分二进制、动态库与 locale、DNS 行为不兼容。
   怎么避免：先核对程序库依赖，再在 distroless、alpine、slim 之间选型。

3. **把代码层放在依赖层前面**
   现象：每次改代码都重新下载依赖，构建时间拉长。
   原因：每条指令一层，代码一变动，排在它后面的依赖层全部失效重建。
   怎么避免：依赖文件先 COPY，依赖下载再跑，代码最后 COPY。

4. **构建结果不可复现、版本对不上**
   现象：同样 Dockerfile 两次构建产物不同，回滚确认不了拉到哪版。
   原因：基础镜像浮动、依赖拉最新、版本信息没写进元数据。
   怎么避免：ARG 固定版本与提交，基础镜像按 digest 锁定，OCI 标签记录源码与版本。

5. **容器里以 root 身份跑服务**
   现象：进程拿到容器内最高权限，被攻破后逃逸直接面对宿主高权限。
   原因：Dockerfile 未声明普通用户，保留了不需要的特权提权。
   怎么避免：在 Dockerfile 或编排层声明非 root 用户，关闭特权提权。

## 五、检查清单

```text
[ ] 最终镜像只保留运行所需产物，编译工具链与源码不进入运行阶段
[ ] 能按静态二进制、glibc 需求、调试需求说明 distroless、alpine、slim 取舍
[ ] 依赖层排在代码层之前，改代码能命中依赖下载缓存
[ ] 有 .dockerignore，排除源码历史、日志、本地依赖与临时文件
[ ] 版本号与提交哈希通过 ARG 传入，基础镜像按 digest 锁定可复现
[ ] 构建产物导出 SBOM，镜像做内容签名，部署侧可验签
[ ] OCI 标签记录源码、版本与提交，部署记录 digest 追溯版本
[ ] 服务以非 root 用户运行，未保留不需要的特权提权
[ ] 配了 HEALTHCHECK，start-period 合理，检查不依赖下游外部服务
[ ] 练习目录保留 Dockerfile 与 .dockerignore，敢重新构建核对体积变化
```
