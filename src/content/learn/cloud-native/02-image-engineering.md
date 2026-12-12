---
title: 镜像工程化：做出小、快、可追溯的镜像（手把手）
module: 入门篇
summary: 从"镜像 1.2GB、每次上线要传半小时"讲起，先讲清分层缓存与多阶段构建为什么能把体积砍掉一个数量级，再动手把一个 Python 应用从 900MB 压到 150MB 以内、改成非 root、加上健康检查，并给镜像打上可追溯的标签。
minutes: 140
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：三条路线任选一条，CentOS 7 请走 B 或 C。

| 系统 | A：Docker | B：Podman/Buildah | C：k3s + nerdctl |
| --- | --- | --- | --- |
| Rocky 9 / Alma 9 | `dnf install -y docker-ce` | `dnf install -y podman buildah` | k3s 自带 containerd |
| Rocky 8 / Alma 8 | 同上 | 同上 | 同上 |
| CentOS 7 | **装不上 Docker CE** | `yum install -y podman buildah`（版本较老，够用） | 推荐 |
| Ubuntu 22.04/24.04 | `apt install -y docker.io` | `apt install -y podman buildah` | 同上 |
| Debian 12 | `apt install -y docker.io` | `apt install -y podman buildah` | 同上 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 容器构建工具 | A/B/C 任一 |
| 2GB 内存 | 构建时够用 |
| 一个 Python 小应用 | 下面会给 |

```bash
for t in docker podman buildah nerdctl; do
  if command -v $t >/dev/null 2>&1; then echo "$t: $(command -v $t)"; fi
done
# 预期：至少有一个可用；后面命令用你有的那个（docker 与 podman 语法基本一致）
mkdir -p ~/cn-lab/img && cd ~/cn-lab/img
```

## 一、先弄懂：镜像为什么大、为什么慢

### 镜像 = 分层

```text
ubuntu:22.04        ← 基础层（29MB 压 / 77MB 解）
apt install gcc ... ← 每次 RUN 一层（+400MB）
COPY app/           ← 代码层
```

| 事实 | 影响 |
| --- | --- |
| 每层只增不减 | `rm` 删不掉上一层的东西 |
| 层按顺序缓存 | 改了后面的层才失效 |
| 层是共享的 | 相同基础层可复用，省传输 |

### 多阶段构建在干什么

```dockerfile
FROM python:3.12 AS build      # 阶段 1：有编译器、有依赖
RUN pip wheel -r requirements.txt -w /wheels

FROM python:3.12-slim          # 阶段 2：只要运行时
COPY --from=build /wheels /wheels
```

**结果**：编译工具链不进最终镜像。

### 体积的三个来源

| 来源 | 典型占比 | 处置 |
| --- | --- | --- |
| 基础镜像 | 50–70% | 换 slim/alpine/distroless |
| 构建工具链 | 20–40% | 多阶段 |
| 缓存与临时文件 | 5–20% | `--no-cache-dir`、合并 RUN |

### 可追溯的三个标签

| 标签 | 含义 |
| --- | --- |
| `v1.4.2` | 语义版本（人看） |
| `git-<sha7>` | 对应哪次提交 |
| `build-<时间戳>` | 哪次流水线 |

## 二、动手 A：把一个应用压到 150MB 以内

### 第 1 步：写一个最小应用

```bash
cat > app.py <<'PY'
from http.server import BaseHTTPRequestHandler, HTTPServer
import os, json

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({'msg': 'hi', 'version': os.getenv('APP_VERSION', 'dev')}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a): pass

HTTPServer(('0.0.0.0', 8000), H).serve_forever()
PY
cat > requirements.txt <<'TXT'
TXT
ls -l app.py requirements.txt
# 预期：两文件存在（本例无第三方依赖，故意这样便于对比基础镜像）
```

### 第 2 步：先做一个"反面教材"镜像

```bash
cat > Dockerfile.bad <<'DOCKER'
FROM python:3.12
WORKDIR /app
COPY . .
RUN apt-get update && apt-get install -y curl vim gcc && rm -rf /var/lib/apt/lists/*
CMD ["python", "app.py"]
DOCKER
docker build -f Dockerfile.bad -t demo:bad . 2>&1 | tail -3
docker images demo:bad --format '{{.Repository}}:{{.Tag}} {{.Size}}'
# 预期：体积约 1.0–1.2GB（podman 用 podman build / podman images）
```

### 第 3 步：多阶段 + slim，重做一遍

```bash
cat > Dockerfile <<'DOCKER'
# ---- 阶段 1：构建依赖 ----
FROM python:3.12-slim AS build
WORKDIR /wheels
COPY requirements.txt .
RUN pip wheel --no-cache-dir -r requirements.txt -w /wheels

# ---- 阶段 2：运行时 ----
FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 APP_VERSION=1.0.0
WORKDIR /app
COPY --from=build /wheels /wheels
RUN pip install --no-cache-dir --no-index --find-links=/wheels /wheels/* 2>/dev/null || true \
 && rm -rf /wheels
COPY app.py .
RUN useradd -r -u 10001 appuser
USER 10001
EXPOSE 8000
HEALTHCHECK --interval=10s --timeout=2s --retries=3 \
  CMD python -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8000').read()" || exit 1
CMD ["python", "app.py"]
DOCKER
docker build -t demo:good . 2>&1 | tail -3
docker images demo:good --format '{{.Repository}}:{{.Tag}} {{.Size}}'
# 预期：约 130–160MB（比 bad 小一个数量级）
```

### 第 4 步：跑起来并验证非 root

```bash
docker run -d --name demo -p 8000:8000 demo:good
sleep 3
curl -s http://127.0.0.1:8000; echo
docker exec demo id
# 预期：{"msg": "hi", "version": "1.0.0"}；uid=10001
```

| 检查项 | 命令 | 期望 |
| --- | --- | --- |
| 体积 | `docker images` | < 150MB |
| 用户 | `docker exec ... id` | 非 root |
| 健康 | `docker inspect --format '{{.State.Health.Status}}' demo` | healthy |
| 端口 | `curl` | 200 |

## 三、动手 B：让构建"快"起来（缓存与顺序）

### 第 1 步：错序 vs 正确顺序

```bash
cat > Dockerfile.slow <<'DOCKER'
FROM python:3.12-slim
WORKDIR /app
COPY . .                        # 代码一改，下面全部失效
RUN pip install --no-cache-dir -r requirements.txt
CMD ["python", "app.py"]
DOCKER
cat > Dockerfile.fast <<'DOCKER'
FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .         # 先只拷依赖清单
RUN pip install --no-cache-dir -r requirements.txt
COPY app.py .                   # 代码后拷，改代码不触发重装
CMD ["python", "app.py"]
DOCKER
docker build -f Dockerfile.slow -t demo:slow . 2>&1 | tail -1
docker build -f Dockerfile.fast -t demo:fast . 2>&1 | tail -1

echo "// 改一行代码" >> app.py
time docker build -f Dockerfile.slow -t demo:slow . 2>&1 | tail -1
time docker build -f Dockerfile.fast -t demo:fast . 2>&1 | tail -1
# 预期：slow 会重跑 pip（慢）；fast 直接命中缓存（快）
```

### 第 2 步：`.dockerignore` 也是性能项

```bash
cat > .dockerignore <<'IGN'
.git
node_modules
*.log
data/
.venv
IGN
cat .dockerignore
# 预期：列出排除项（上下文小了，构建传输更快）
```

| 变量 | 影响 |
| --- | --- |
| 上下文大小 | 上传耗时 |
| 层顺序 | 缓存命中率 |
| `--no-cache-dir` | 镜像体积 |
| 合并 RUN | 层数 |

### 第 3 步：基础镜像怎么选

| 基础 | 体积 | 优点 | 缺点 |
| --- | --- | --- | --- |
| `python:3.12` | ~1GB | 啥都有 | 太大 |
| `python:3.12-slim` | ~130MB | 平衡 | 无编译工具 |
| `alpine` + python | ~50MB | 最小 | musl 兼容坑 |
| `distroless` | ~70MB | 无 shell，最安全 | 排障难 |

```bash
docker run --rm demo:good sh -c 'echo 有 shell' 2>/dev/null || echo "distroless 类镜像没有 shell（这是安全特性）"
# 预期：demo:good 有 shell（slim 基于 debian）
```

## 四、动手 C：标签、扫描与推仓库

### 第 1 步：打三个标签

```bash
SHA=$(git rev-parse --short HEAD 2>/dev/null || echo "nogit")
TS=$(date +%Y%m%d%H%M)
docker tag demo:good demo:1.0.0
docker tag demo:good demo:git-$SHA
docker tag demo:good demo:build-$TS
docker images demo --format '{{.Tag}} {{.Size}}'
# 预期：good / 1.0.0 / git-xxx / build-xxx 多个标签指向同一镜像
```

### 第 2 步：可选——扫漏洞

```bash
# 需联网；装不上就跳过（不是本章硬要求）
if command -v trivy >/dev/null 2>&1; then
  trivy image --severity HIGH,CRITICAL demo:good | head -20
else
  echo "未安装 trivy：curl -sfL https://raw.githubusercontent.com/aquasecurity/trivy/main/contrib/install.sh | sh -s -- -b /usr/local/bin"
fi
# 预期：有 trivy 则列出高危漏洞；没有则打印安装提示
```

### 第 3 步：推到仓库（用本地仓库演示，不依赖外网）

```bash
docker run -d -p 5000:5000 --name registry registry:2
sleep 3
docker tag demo:good 127.0.0.1:5000/demo:1.0.0
docker push 127.0.0.1:5000/demo:1.0.0 2>&1 | tail -2
curl -s http://127.0.0.1:5000/v2/_catalog; echo
# 预期：{"repositories":["demo"]}
```

| 仓库 | 用途 |
| --- | --- |
| Docker Hub | 公开/私有（限速） |
| Harbor | 企业自建，带扫描与权限 |
| 云厂商 ACR/ECR | 免运维 |
| registry:2 | 本地实验 |

### 第 4 步：镜像检查清单

| 项 | 判据 |
| --- | --- |
| 体积 | < 200MB（Python/Node 类） |
| 用户 | 非 root |
| 标签 | 至少带版本 + git sha |
| 健康检查 | 有 HEALTHCHECK 或 k8s 探针 |
| 无密钥 | 不把密码写进 ENV/层 |
| 可重现 | 基础镜像固定到小版本 |

```bash
docker history demo:good --no-trunc --format '{{.Size}}\t{{.CreatedBy}}' | head -6
# 预期：能看到各层大小，找出最大的一层
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 镜像 1GB+ | 用了 full 基础镜像 | `docker history` 最大层 |
| 改代码后构建很慢 | COPY 顺序错 | Dockerfile 层顺序 |
| 容器启动即退出 | CMD 写错/缺依赖 | `docker logs` |
| 权限拒绝 | 非 root 但目录不可写 | `ls -ld` + `USER` |
| 拉镜像 401 | 未登录/仓库权限 | `docker login` |
| 同一 tag 内容变了 | 用了 latest | 固定版本标签 |

## 六、五个坑

1. **把密钥写进 `ENV`**
   现象：镜像层里能直接翻出密码。
   怎么避免：运行时注入 Secret。

2. **`RUN cd` 不生效**
   现象：后续命令还在原目录。
   怎么避免：用 `WORKDIR`。

3. **`apt install` 不清理**
   现象：体积多几十 MB。
   怎么避免：同一层内 `rm -rf /var/lib/apt/lists/*`。

4. **只打 `latest`**
   现象：回滚时不知道回哪版。
   怎么避免：版本 + sha 双标签。

5. **CentOS 7 上死磕 Docker CE**
   现象：仓库依赖报错。
   怎么避免：podman/buildah，或 k3s 的 nerdctl。

## 七、本章要点与练习

**要点**

- 镜像是分层叠加，`rm` 删不掉上一层的体积；
- 多阶段构建把编译工具链留在构建阶段；
- 层顺序决定缓存命中率，依赖清单要早于代码拷贝；
- 非 root + 健康检查 + 多标签是上生产的最低要求；
- 基础镜像选择是体积与兼容性的权衡。

**练习**

1. 把 `Dockerfile` 的基础镜像换成 `python:3.12-alpine`，记录体积与是否报错。
2. 在 `Dockerfile` 里故意 `COPY` 一个大文件，用 `docker history` 找出它。
3. 把 `HEALTHCHECK` 改成必然失败，观察容器状态变化。
4. 用 `podman build` 重跑一遍，对比与 `docker build` 的差异。
5. 写一条流水线规则：镜像必须带哪三个标签才能推生产。
