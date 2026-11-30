---
title: 镜像瘦身与多架构构建
module: 熟练篇
summary: 多阶段构建、基础镜像选择、层缓存技巧、buildx 多架构，五个"镜像 2GB 但只跑 20MB 代码"的原因。
minutes: 45
---

## 一、先弄懂它是什么

**镜像不是"一个压缩包"，它是"一叠只读层"，再由联合文件系统（overlay2）把它们叠成一个能看到目录树。**

```
基础层（ubuntu） + 依赖层（apt install） + 代码层（COPY） = 镜像
每层 = 一次构建指令的产物（内容寻址，用 sha256 标识）
```

**这才解释了所有"镜像为什么大""为什么改一行代码要重装依赖"的现象。**

### 四个必须理解的机制

| 机制 | 含义 | 影响 |
| --- | --- | --- |
| 分层 | 每条 RUN/COPY 产生一层 | 层数多则元数据多，但不是主要问题 |
| 层缓存 | 指令 + 输入内容相同则复用 | 缓存命中与否决定构建时间 |
| 内容寻址 | 层用 sha256 标识 | 同内容层跨镜像共享，仓库占空间小于镜像之和 |
| 可写层 | 容器启动时在最上面加一层 | 容器内写文件不进镜像，删容器即丢 |

### 为什么"先 COPY 依赖清单"就能快

```
COPY go.mod go.sum → 这一层的输入只有两个文件
                     → 只要清单没变，缓存命中
COPY . .            → 输入是整个目录（含源码）
                     → 源码一变，这层及其之后全部失效
```

**顺序决定缓存命中率**，与"构建技巧"无关。

### 多阶段构建到底做了什么

```
阶段一（builder）：装编译器、装依赖、编译 → 产出二进制
阶段二（runtime）：只拷二进制，不装编译器 → 最终镜像
```

**效果**：最终镜像只含"运行时 + 产物"，编译器与缓存留在构建机。900MB → 20MB 的常见来源。

### 镜像类型与 libc

```
glibc（debian/ubuntu）：兼容性最好，体积大
musl（alpine）：体积小，但静态链接的 glibc 二进制、部分 Python 包会出问题
distroless：只有运行时，没有 shell（最安全，最难调试）
```

**判据**："alpine 里跑二进制报 not found" → 缺 musl 兼容层，换 slim 或静态编译。

### tag 与 digest（回滚的前提）

```
tag：可变指针，可被覆盖（app:1.0 今天和明天可能不是同一镜像）
digest：内容哈希，不可变（app@sha256:...）
```

**生产应该"tag 找人 + digest 定版"**，否则回滚时无法确认拉的是不是当时那版。

### 边界

```
镜像优化能省：传输时间、存储成本、启动拉取时间
不能省：进程启动时间、依赖初始化（那是运行时的事）
```

### 先看镜像里有什么

```bash
docker image ls
docker history --no-trunc app:latest | head -20
docker run --rm -it app:latest du -sh /usr /opt
```

**判据**：镜像大小 ≈ 基础镜像 + 依赖 + 代码 + 构建工具残留。

### 多阶段构建（最有效）

```dockerfile
# 构建阶段
FROM golang:1.22 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -o /out/app ./cmd/app

# 运行阶段（不带工具链）
FROM gcr.io/distroless/static:nonroot
COPY --from=build /out/app /app
USER nonroot:nonroot
ENTRYPOINT ["/app"]
```

**效果**：从 900MB（带编译器）到 10-20MB。

### 基础镜像怎么选

```
① distroless：最小、无 shell（安全，但难调试）
② alpine：小，但 musl libc 可能有兼容问题
③ slim（Debian）：折中，兼容性好
④ 官方 runtime（node:20-slim / python:3.12-slim）
```

**"alpine 跑 glibc 二进制"** → 报 "not found" 或 DNS 异常。

### 层缓存技巧

```dockerfile
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
```

```
先拷依赖清单 → 装依赖 → 再拷源码
（源码改动不会让依赖层失效）
```

**"COPY . . 在最前面"** → 每改一行代码都重装依赖。

### 五个"镜像巨大"

**① 构建工具留在运行镜像**

```
gcc/maven/npm 全在最终镜像里
```

**② 缓存目录被拷进去**

```
node_modules、.git、~/.cache
```

```dockerfile
# 用 .dockerignore
.git
node_modules
*.log
```

**③ 单条 RUN 里 apt 没清理**

```dockerfile
RUN apt-get update && apt-get install -y curl \
 && rm -rf /var/lib/apt/lists/*
```

**④ 用了 full 版基础镜像**

```
python:3.12 (1GB) vs python:3.12-slim
```

**⑤ 多层重复安装**

```
每个阶段都 apt install 一遍
```

### 多架构（buildx）

```bash
docker buildx create --use --name multi
docker buildx build --platform linux/amd64,linux/arm64 \
  -t registry.example.com/app:1.0 --push .
```

**注意**：

```
① 基础镜像要支持目标架构
② 模拟构建慢（可用交叉编译）
③ 清单（manifest）合并后，docker pull 自动选架构
```

```bash
docker manifest inspect registry.example.com/app:1.0
```

### 安全相关

```dockerfile
USER 10001:10001
# 只读根文件系统（运行时）
docker run --read-only --tmpfs /tmp app
```

**"用 root 跑容器"** → 容器逃逸风险放大。

### 检查清单

```
□ 多阶段构建（运行镜像不含工具链）
□ 基础镜像选 distroless/slim
□ 有 .dockerignore
□ 依赖层与源码层分开（缓存友好）
□ apt 安装后清理缓存
□ 非 root 用户运行
□ 镜像扫描（无高危）
□ 打具体 tag（不用 latest）
□ 多架构按需 buildx
□ 镜像大小有基线（防回涨）
```
