---
title: 第 6 章 · 镜像瘦身与容器排障：从 900MB 压到 20MB（手把手）
module: 入门篇
summary: 先看体积花在哪，再用多阶段构建与基础镜像选型把镜像压下来；排障部分给出 logs/inspect/stats/exec 的固定顺序。
minutes: 65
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

## 一、先弄懂：镜像为什么这么大

**一句话**：镜像大小 = 基础镜像 + 你装的东西 + 构建残留。瘦身只有三条路：**换更小的基础镜像、少装东西、把构建工具留在构建阶段**。

**三种基础镜像怎么选**：

| 基础镜像 | 体积量级 | 特点 | 适合 |
| --- | --- | --- | --- |
| `ubuntu:22.04` / `debian:12` | 70–120MB | 工具全，兼容好 | 需要 apt 装系统库 |
| `python:3.11-slim` / `node:20-slim` | 120–200MB | 去掉编译工具链 | 大多数语言运行时 |
| `alpine` | 5–8MB | musl libc，包是 apk | 静态编译程序、nginx |
| `distroless` | 2–20MB | 没有 shell、没有包管理器 | 安全优先的生产镜像 |

**多阶段构建的核心**：一个 Dockerfile 里写多个 `FROM`，前面的阶段只用来编译，最后一个阶段只拷产物。构建工具不进最终镜像。

## 二、动手 A：把一个"胖"镜像压下来

### 第 1 步：先做一个胖镜像，量出体积

```bash
mkdir -p ~/slim-lab && cd ~/slim-lab
cat > main.go <<'EOF'
package main

import (
    "fmt"
    "net/http"
)

func main() {
    http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
        fmt.Fprintln(w, "hello from go")
    })
    http.ListenAndServe(":8080", nil)
}
EOF
cat > Dockerfile.fat <<'EOF'
FROM golang:1.22
WORKDIR /app
COPY . .
RUN go build -o app main.go
CMD ["./app"]
EOF
docker build -f Dockerfile.fat -t gofat:v1 .
docker images | grep gofat
# 预期：约 800MB–1GB
```

### 第 2 步：看每一层占了多少

```bash
docker history gofat:v1 | head -8
# 预期：FROM golang 那层最大，构建层其次
```

### 第 3 步：改成多阶段构建

```bash
cat > Dockerfile <<'EOF'
FROM golang:1.22 AS builder
WORKDIR /src
COPY go.mod* ./
COPY main.go .
RUN CGO_ENABLED=0 go build -ldflags="-s -w" -o /out/app main.go

FROM alpine:3.20
RUN adduser -D -u 10001 appuser
COPY --from=builder /out/app /usr/local/bin/app
USER appuser
EXPOSE 8080
CMD ["app"]
EOF
docker build -t goslim:v1 .
docker images | grep -E 'gofat|goslim'
# 预期：goslim 约 10–20MB，gofat 近 1GB
```

三个关键点：`AS builder` 给阶段起名、`COPY --from=builder` 只拷产物、`CGO_ENABLED=0` 让二进制不依赖 glibc，才能跑在 alpine 上。

### 第 4 步：验证瘦身版真的能跑

```bash
docker run -d --name goslim -p 8085:8080 goslim:v1
curl -s http://127.0.0.1:8085
# 预期：hello from go
docker exec goslim id
# 预期：uid=10001(appuser)，确认不是 root
```

### 第 5 步：把"清理"写进同一层

```dockerfile
RUN apk add --no-cache curl && \
    curl -fsSL https://example.com/tool -o /usr/local/bin/tool && \
    chmod +x /usr/local/bin/tool
```

`--no-cache` 或"装完删缓存"必须在**同一条 RUN 里**。分成两条 RUN，缓存已经写进上一层，删也删不掉体积。

## 三、动手 B：容器出问题时的固定排障顺序

**顺序记牢：先看状态 → 再看日志 → 再看配置 → 最后进容器。**

### 第 1 步：看状态与退出码

```bash
docker ps -a --format 'table {{.Names}}\t{{.Status}}\t{{.Image}}'
# 预期：Exited (137) / Exited (1) / Restarting 等
```

退出码速查：`0` 正常结束、`1` 应用报错、`127` 命令不存在、`137` 被 SIGKILL（多是 OOM 或 `docker stop` 超时）、`143` 收到 SIGTERM。

### 第 2 步：看日志（容器起不来时唯一线索）

```bash
docker logs --tail 50 容器名
# 预期：应用自己的报错，如 "connection refused" "no such file"
docker logs -f --since 10m 容器名
```

如果日志是空的，说明进程还没输出就死了：多半是 `CMD` 路径错、shebang 错、`Exec format error`（镜像架构不匹配）。

### 第 3 步：看配置与挂载

```bash
docker inspect 容器名 --format '{{json .Config.Env}}' | head -c 300
docker inspect 容器名 --format '{{json .Mounts}}'
docker inspect 容器名 --format '{{.State.ExitCode}} {{.State.OOMKilled}}'
# 预期：能看到环境变量、挂载、退出码、是否被 OOM 杀
```

`OOMKilled: true` 就直接查内存限制（第 8 章），别再翻应用日志。

### 第 4 步：进容器看现场

```bash
docker exec -it 容器名 sh
# 容器里没有 sh（distroless/alpine 精简）时，用"旁挂"方式：
docker run --rm -it --pid=container:容器名 --net=container:容器名 --volumes-from 容器名 alpine sh
```

旁挂这个技巧很实用：容器里没工具，就用一个带工具的容器共享它的进程、网络和卷。

### 第 5 步：看资源占用

```bash
docker stats --no-stream
# 预期：每个容器的 CPU%、MEM USAGE/LIMIT、NET I/O、BLOCK I/O
```

`MEM USAGE` 贴着 `LIMIT` 就是内存吃紧；`PIDS` 涨个不停通常是进程泄漏。

## 四、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 镜像 1GB 以上 | 用了完整基础镜像 + 构建工具留在里面 | `docker history`，改多阶段 |
| 镜像随构建次数越来越大 | 每层都装东西不清理 | 合并 RUN、`--no-cache`、`rm -rf` 同层 |
| `Exited (137)` | OOM 被杀或 stop 超时 | `docker inspect ... OOMKilled`、`docker stats` |
| `Exited (127)` | 命令/解释器不存在 | `docker logs`、`CMD` 路径、`file 二进制` |
| `exec format error` | 镜像架构与宿主不符（arm/amd64） | `docker image inspect` 的 Architecture |
| 日志为空就退出 | 进程启动前就失败 | `docker run -it 镜像 sh` 手动执行 CMD |
| 容器里没 `curl/vim` | 精简镜像 | 旁挂一个带工具的容器 |

## 五、五个坑

1. **构建工具留在运行镜像里**
   现象：镜像巨大、攻击面也大。
   怎么避免：多阶段构建，最终阶段只拷产物。

2. **`apt install` 与 `rm -rf` 分成两条 RUN**
   现象：清了缓存体积没变。
   怎么避免：同一条 RUN 里装完即清。

3. **用 alpine 跑 glibc 编译的二进制**
   现象：`not found` 或 `libc.so.6 not found`。
   怎么避免：`CGO_ENABLED=0` 静态编译，或换 debian-slim。

4. **排障直接 `docker restart`**
   现象：现场被清掉，问题复现不了。
   怎么避免：先 `logs` + `inspect` 拿证据，再重启。

5. **把 `docker stats` 当长期监控**
   现象：它只是瞬时采样，没有历史。
   怎么避免：接 cAdvisor/Prometheus，stats 只用来看当下。

## 六、本章要点与练习

**要点**

- 瘦身三招：小基础镜像、少装、多阶段构建。
- 清理必须与安装同层，否则无效。
- 排障顺序：状态 → 日志 → 配置 → 进容器。
- 退出码 137 先查 OOM，127 先查命令路径。
- 容器没工具就旁挂一个带工具的容器。

**练习**

1. 把第 3 章的 Python 镜像改成多阶段（builder 装依赖，runtime 只拷 venv），对比体积。
2. 故意把 `CMD` 写成一个不存在的命令，记录退出码与日志表现。
3. 用 `--memory 64m` 起一个申请 200MB 的容器，从 `inspect` 里找出 `OOMKilled` 证据。
