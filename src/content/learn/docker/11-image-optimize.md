---
title: 第 11 章 · 镜像瘦身与治理：一层一层把体积压下去（手把手）
module: 熟练篇
summary: 先用 history 找出谁在占体积，再按层顺序、忽略文件、多阶段构建三步瘦身，最后用 digest 与清理策略做镜像治理。
minutes: 60
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **Docker**：已按 [第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好，`docker version` 能同时看到 Client 与 Server
- **权限**：能执行 `docker`（在 `docker` 组，或用 `sudo`）
- **磁盘**：至少 10G 可用（镜像与卷会占空间）
- **网络**：能拉取镜像；若在内网，先按第 7 章配好私有仓库

**还没装 Docker？** 两条路：

- **Rocky/RHEL**：`sudo dnf install -y docker-ce` 前需先加 Docker 官方源；或直接用发行版自带 `podman-docker`。
- **Ubuntu**：`sudo apt install -y docker.io`（版本略旧但够用）。

装完执行 `sudo systemctl enable --now docker`，再用 `docker run --rm hello-world` 验证。

## 一、先弄懂：镜像的体积从哪来

镜像是一串**只读层**叠出来的，每条 `RUN`/`COPY`/`ADD` 都新增一层。关键两点：

1. **层不会因为后面的删除而变小**。`RUN apt install xxx` 装 200MB，再 `RUN rm -rf` 删掉，体积还是 200MB —— 删除只是在新层里加了"白障"文件。
2. **同一层里做完才算数**。装包、清缓存、删包必须写在**同一条 `RUN`** 里，用 `&&` 串起来。

所以瘦身不是"删文件"，而是**改层的写法**。

## 二、动手 A：先量化，别瞎猜

### 第 1 步：看总大小与层分布

```bash
docker images --format 'table {{.Repository}}\t{{.Tag}}\t{{.Size}}' | head
docker history --no-trunc --format 'table {{.Size}}\t{{.CreatedBy}}' nginx:alpine | head -20
# 预期：每行一个层，Size 列能看出哪层最大
```

### 第 2 步：找出"装了又删"的浪费

```bash
docker history --format '{{.Size}} {{.CreatedBy}}' myapp:latest | sort -h | tail -5
# 预期：最大的几层往往就是 apt/apk/npm 安装层
```

判据：**单层超过 100MB 且不是运行时依赖，就是瘦身目标。**

## 三、动手 B：三个动作压缩体积

### 动作 1：合并 RUN，同层清缓存

```dockerfile
# 反例：三层，装完的缓存全留在镜像里
RUN apt-get update
RUN apt-get install -y curl
RUN rm -rf /var/lib/apt/lists/*

# 正例：一层，装完立刻清
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl \
 && rm -rf /var/lib/apt/lists/*
```

`--no-install-recommends` 能砍掉大量推荐包，Debian 系必加；Alpine 用 `apk add --no-cache`。

### 动作 2：写 .dockerignore

```bash
cat > .dockerignore <<'EOF'
.git
node_modules
dist
*.log
.env
.DS_Store
EOF
```

`COPY . .` 会把整个目录塞进构建上下文，`node_modules` 动辄几百 MB。**这一步常常比换基础镜像省得更多。**

### 动作 3：多阶段构建（最有效）

```dockerfile
# 阶段一：编译
FROM golang:1.22 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -o /out/app .

# 阶段二：只带产物
FROM gcr.io/distroless/static-debian12
COPY --from=build /out/app /app
ENTRYPOINT ["/app"]
```

```bash
docker build -t app:multi .
docker images app:multi --format '{{.Size}}'
# 预期：几十 MB 级，而不是 golang 基础镜像的 800MB+
```

Node 同理：构建阶段 `npm ci && npm run build`，运行阶段只 `COPY --from=build /app/dist` + `nginx:alpine`。

### 第 4 步：基础镜像怎么选

| 基础镜像 | 体积 | 适用 | 注意 |
| --- | --- | --- | --- |
| `debian:12-slim` | ~75MB | 需要 glibc、apt | 通用首选 |
| `alpine` | ~7MB | 静态二进制、简单服务 | musl libc，某些二进制跑不了 |
| `distroless` | ~2–20MB | Go/Rust/Java 产物 | 没有 shell，排障只能靠日志 |
| `scratch` | 0 | 完全静态二进制 | 连 CA 证书都没有，要手动拷 |

**别盲目上 alpine**：依赖 glibc 的预编译包在 musl 上会报 `not found`，这类问题排查很费时间。

## 四、动手 C：镜像治理

### 第 1 步：用 digest 锁版本

```bash
docker pull nginx:1.27-alpine
docker inspect nginx:1.27-alpine --format '{{index .RepoDigests 0}}'
# 预期：nginx@sha256:....
```

生产用 `image: nginx@sha256:...`，tag 可以被覆盖，digest 不会。

### 第 2 步：推送到私有仓并核对

```bash
docker tag app:multi 10.0.0.10:5000/app/multi:v1.0.0
docker push 10.0.0.10:5000/app/multi:v1.0.0
curl -s http://10.0.0.10:5000/v2/app/multi/tags/list
# 预期：{"name":"app/multi","tags":["v1.0.0"]}
```

### 第 3 步：清理，但别乱清

```bash
docker image prune            # 只删 dangling（无 tag）镜像，安全
docker image prune -a         # 删所有未被容器使用的镜像，慎用
docker builder prune          # 清构建缓存，会拖慢下次构建
```

**红线**：`docker system prune --volumes` 会删卷，卷里是数据，删了不可恢复。生产机上永远不要带 `--volumes`。

## 五、判据表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 镜像 1GB+，应用只有几十 MB | 单阶段构建 | 改多阶段 |
| 删了文件体积不降 | 删除和安装在两层 | 合并成一条 RUN |
| 构建上下文传输很慢 | 没 .dockerignore | 加忽略文件 |
| alpine 镜像里程序 `not found` | musl vs glibc | 换 slim 或静态编译 |
| 同一 tag 两台机器内容不同 | tag 被覆盖 | 用 digest 部署 |

## 六、五个坑

1. **`apt-get update` 和 `install` 分开写**
   现象：缓存过期导致 404，或层膨胀。
   怎么避免：永远同一层 `update && install && rm -rf`。

2. **多阶段里忘了 `--from`**
   现象：把构建工具的整棵树拷进运行镜像。
   怎么避免：只拷产物目录，别 `COPY --from=build / /`。

3. **用 `latest` 上线**
   现象：回滚时找不到对应版本。
   怎么避免：语义化 tag + digest。

4. **`prune -a` 在构建机上随手跑**
   现象：下次构建全量重来。
   怎么避免：构建机保留缓存，只清 dangling。

5. **认为"镜像小就一定快"**
   现象：层数太多，拉取反而慢。
   怎么避免：层数适度合并，关注总大小而非层数。

## 七、本章要点与练习

**要点**

- 体积由层决定，删除不会缩小旧层。
- 瘦身三招：合并 RUN 同层清理、.dockerignore、多阶段构建。
- 基础镜像按 libc 需求选，不迷信 alpine。
- 治理靠 digest 锁版本 + 语义化 tag。
- `prune --volumes` 会毁数据，生产禁用。

**练习**

1. 拿第 3 章的 Dockerfile 跑一次 `docker history`，标出最大的三层并各写一条优化。
2. 把一个前后端项目改成多阶段构建，记录改造前后体积。
3. 给镜像打 digest，用 digest 起一个容器，验证与 tag 指向一致。
