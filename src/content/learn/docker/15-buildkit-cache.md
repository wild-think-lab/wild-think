---
title: 第 15 章 · 构建加速与缓存维护：让第二次构建快十倍（手把手）
module: 进阶篇
summary: 先看懂缓存为何失效，再用顺序优化、缓存挂载、多阶段与远端缓存把构建提速，最后按边界清理缓存而不误删数据。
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

## 一、先弄懂：Docker 什么时候复用缓存

构建时 Docker 逐条执行指令，**一旦某条指令的输入变了，它和它之后的所有层全部重建**。

"输入"包括：指令本身、被 `COPY` 的文件内容（按校验和）、基础镜像 digest。所以：

- 改一行源码 → 如果 `COPY . .` 在所有依赖安装之前，**依赖层也会重建**，构建从 5 秒变 5 分钟。
- 结论：**变得越少的放越前面**。

## 二、动手 A：用顺序把缓存命中率拉满

### 第 1 步：测一个"坏顺序"

```dockerfile
# bad.Dockerfile
FROM node:20-alpine
WORKDIR /app
COPY . .
RUN npm ci
CMD ["node","server.js"]
```

```bash
mkdir -p ~/cache-lab && cd ~/cache-lab
# 造一个假项目
cat > package.json <<'EOF'
{"name":"demo","version":"1.0.0","dependencies":{"express":"^4.19.2"}}
EOF
echo 'console.log("hi")' > server.js
docker build -f bad.Dockerfile -t cache-bad .
# 第一次：几十秒（装依赖）
touch server.js
docker build -f bad.Dockerfile -t cache-bad .
# 第二次：预期 still 重新 npm ci，耗时才降不下来
```

### 第 2 步：改成"好顺序"

```dockerfile
# good.Dockerfile
FROM node:20-alpine
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci
COPY . .
CMD ["node","server.js"]
```

```bash
docker build -f good.Dockerfile -t cache-good .
touch server.js
docker build -f good.Dockerfile -t cache-good . 2>&1 | grep -i 'CACHED'
# 预期：COPY package*.json 与 RUN npm ci 显示 CACHED，只有 COPY . . 重建
```

判据：**第二次构建里出现 `CACHED` 的行越多，说明顺序越合理。**

## 三、动手 B：BuildKit 缓存挂载

BuildKit 默认在较新版本 Docker 中启用。确认一下：

```bash
docker buildx version
# 预期：打印 buildx 版本，说明 BuildKit 可用
```

### 用 `--mount=type=cache` 缓存包管理器目录

```dockerfile
# syntax=docker/dockerfile:1
FROM golang:1.22
WORKDIR /src
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY . .
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    go build -o /out/app .
```

```bash
docker build -t gocache .
docker build -t gocache . 2>&1 | tail -3
# 预期：第二次明显更快，CACHED 覆盖依赖层
```

apt 同理：`RUN --mount=type=cache,target=/var/cache/apt apt-get update && apt-get install -y ...`，这样 `update` 的索引也不会丢。

**注意**：`--mount=type=cache` 的内容**不进镜像**，只加快构建。这正是它比"把缓存留在层里"更好的原因。

## 四、动手 C：清理，别误删

| 命令 | 删什么 | 风险 |
| --- | --- | --- |
| `docker builder prune` | 未使用的构建缓存 | 下次构建变慢，安全 |
| `docker image prune` | 无 tag 镜像 | 安全 |
| `docker image prune -a` | 所有未被容器使用的镜像 | 会删掉备用版本，需谨慎 |
| `docker system prune` | 停止的容器、网络、悬空镜像、缓存 | 不含卷，一般安全 |
| `docker system prune --volumes` | **再加卷** | **数据不可恢复，生产禁入** |

```bash
docker system df
# 预期：分列 Images / Containers / Local Volumes / Build Cache 各自占用
docker builder prune -f --keep-storage 5GB
# 只保留 5GB 缓存，其余清理
```

先 `docker system df` 看清谁占空间，再决定清哪个，比一律 `prune -a` 稳。

## 五、判据表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 改一行代码就重装依赖 | `COPY . .` 在安装之前 | 先拷 manifest 再装依赖 |
| 每次 `apt update` 都重新拉索引 | 索引在层里，被上层变动打掉 | 用 cache mount |
| 构建机磁盘天天满 | 缓存无限增长 | `builder prune --keep-storage` |
| 多台机构建各自冷启动 | 没共享缓存 | registry 作 cache-from/cache-to |
| `prune` 后数据没了 | 带了 `--volumes` | 永不带该参数 |

## 六、五个坑

1. **把 `package-lock.json` 漏在 COPY 之外**
   现象：`npm ci` 报缺 lock 文件或每次重建。
   怎么避免：`COPY package*.json ./` 一起拷。

2. **cache mount 里放要进镜像的产物**
   现象：镜像里缺文件。
   怎么避免：cache 只放下载/编译中间物，产物用普通 `RUN` 输出。

3. **`--no-cache` 当习惯**
   现象：每次都全量构建，CI 时间翻倍。
   怎么避免：只在怀疑缓存脏时用。

4. **多阶段把 build 阶段的 cache mount 带到运行阶段**
   现象：报错或体积异常。
   怎么避免：cache mount 只在构建阶段使用。

5. **CI 上 `prune -a` 收尾**
   现象：下个任务全冷启动。
   怎么避免：CI 机器保留缓存，用 `--keep-storage` 控上限。

## 七、本章要点与练习

**要点**

- 缓存按层失效，变少的指令放前面。
- 先拷 manifest 装依赖，最后拷源码。
- `--mount=type=cache` 加速且不污染镜像。
- 清理先用 `docker system df` 看清，再定向清。
- `prune --volumes` 永久禁入生产。

**练习**

1. 用 bad/good 两份 Dockerfile 对比两次构建耗时，写出差值原因。
2. 给 apt 或 go 加 cache mount，记录第二次构建时间。
3. 用 `docker system df` 做一次容量盘点，写一份清理计划（含保留策略）。
