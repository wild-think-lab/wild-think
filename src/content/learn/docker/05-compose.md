---
title: 第 5 章 · Docker Compose：一个文件把整套服务跑起来（手把手）
module: 入门篇
summary: 从写 docker-compose.yml 起 nginx+redis 开始，逐步加 .env、卷、健康检查与 depends_on，把一条命令管一套服务跑通。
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

## 一、先弄懂：Compose 解决"命令太长"

**一句话**：Compose 把 `docker run` 的一堆参数写进一个 YAML 文件，用 `docker compose up -d` 一次拉起整套服务，还自动建网络、按服务名互通。

**没有 Compose 时**你要敲：

```bash
docker network create appnet
docker run -d --name redis --network appnet redis:7-alpine
docker run -d --name web --network appnet -p 8080:80 -v ./site:/usr/share/nginx/html nginx:alpine
```

**有 Compose 之后**：一份文件，一条命令，起停一致、可进 Git、换机器就能复现。

**四个必懂概念**：

| 概念 | 说明 | 常见误解 |
| --- | --- | --- |
| service | 一个服务（一个容器或一组副本） | 以为 service 名可以随便改，它同时是网络里的域名 |
| project | 一组服务的集合，默认取目录名作前缀 | 换目录跑一遍，容器名全变、卷也新建 |
| 卷与网络声明 | 顶层 `volumes:`/`networks:` 声明后才可引用 | 直接在服务里写没声明的卷，报错 |
| depends_on | 只管启动顺序，不管"能不能用" | 以为写了就等服务就绪（要用 healthcheck） |

## 二、动手：从两个服务开始

### 第 1 步：建目录与文件

```bash
mkdir -p ~/compose-lab/site && cd ~/compose-lab
echo "<h1>compose demo</h1>" > site/index.html
```

### 第 2 步：写第一个 compose 文件

```bash
cat > compose.yaml <<'EOF'
services:
  web:
    image: nginx:alpine
    ports:
      - "8080:80"
    volumes:
      - ./site:/usr/share/nginx/html:ro
    depends_on:
      - cache

  cache:
    image: redis:7-alpine
    command: ["redis-server", "--appendonly", "yes"]
    volumes:
      - redis-data:/data

volumes:
  redis-data:
EOF
docker compose config
# 预期：打印规范化后的完整配置，能看出卷被展开成实际名字
```

`docker compose config` 是这一章的"nginx -t"：先看解析结果，再启动。

### 第 3 步：启动并验证

```bash
docker compose up -d
# 预期：Network compose-lab_default Created，两个容器 Started
docker compose ps
# 预期：web 与 cache 都是 running，web 有 0.0.0.0:8080->80/tcp
curl -s http://127.0.0.1:8080
# 预期：<h1>compose demo</h1>
```

### 第 4 步：验证"服务名即域名"

```bash
docker compose exec web sh -c 'apk add --no-cache curl >/dev/null; curl -s -m 3 http://cache:6379 || true'
# 预期：能连上（Redis 会回一个协议错误，说明 TCP 通了）
docker compose exec cache redis-cli ping
# 预期：PONG
```

Compose 自动创建 `项目名_default` 网络，并把服务名注册成 DNS 记录。**所以代码里的连接地址写 `cache:6379`，不是 127.0.0.1。**

### 第 5 步：用 .env 管变量

```bash
cat > .env <<'EOF'
WEB_PORT=8080
REDIS_PASSWORD=ChangeMe_2026
EOF
```

把 compose 改成引用变量：

```bash
cat > compose.yaml <<'EOF'
services:
  web:
    image: nginx:alpine
    ports:
      - "${WEB_PORT:-8080}:80"
    volumes:
      - ./site:/usr/share/nginx/html:ro
    depends_on:
      cache:
        condition: service_healthy

  cache:
    image: redis:7-alpine
    command: ["redis-server", "--appendonly", "yes", "--requirepass", "${REDIS_PASSWORD}"]
    volumes:
      - redis-data:/data
    healthcheck:
      test: ["CMD", "redis-cli", "-a", "${REDIS_PASSWORD}", "ping"]
      interval: 5s
      timeout: 3s
      retries: 5

volumes:
  redis-data:
EOF
docker compose config | grep -E 'WEB_PORT|published|requirepass'
# 预期：能看到变量已被替换成实际值
docker compose up -d
docker compose ps
# 预期：cache 的 STATUS 显示 (healthy)
```

`${VAR:-默认值}` 表示没定义就用默认值。`.env` 文件别提交到 Git（加进 `.gitignore`），生产用环境变量或密钥管理。

### 第 6 步：看清"重启"和"重建"的区别

```bash
# 改页面：bind mount 立即生效，不需要任何 compose 命令
echo "<h1>v2</h1>" > site/index.html && curl -s http://127.0.0.1:8080

# 改 compose 里的配置：需要 up -d 让 Compose 重建有变化的容器
sed -i 's/WEB_PORT=8080/WEB_PORT=8090/' .env
docker compose up -d
curl -s http://127.0.0.1:8090
# 预期：能访问；8080 已不通
```

`restart` 只是重启进程，`up -d` 才会比较配置并重建。

### 第 7 步：日常命令与清理

```bash
docker compose logs -f --tail=20 web    # 看日志，Ctrl+C 退出
docker compose stop                     # 停止但保留容器
docker compose down                     # 删除容器与网络，保留卷
docker compose down -v                  # 连卷一起删 —— 数据库环境慎用
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `services.web.ports` 报错 | YAML 缩进错 / 端口写成数字未加引号 | `docker compose config` 的报错行 |
| 启动报 port already allocated | 宿主端口被占 | `ss -ltnp \| grep 8080` |
| web 连不上 cache | 用了 127.0.0.1 / 不同 project | `docker compose exec web getent hosts cache` |
| depends_on 写了还连不上 | 只保证启动顺序，不保证就绪 | 加 healthcheck + `condition: service_healthy` |
| 改配置没生效 | 只 restart 没 up -d | `docker compose up -d` |
| 数据"丢了" | `down -v` 删了卷 | `docker volume ls` |
| 变量没替换 | `.env` 不在执行目录 / 变量名拼错 | `docker compose config` 看实际值 |

## 四、五个坑

1. **在服务里直接引用未声明的卷/网络**
   现象：报 `volume ... not found`。
   怎么避免：顶层先声明，服务里只写名字。

2. **把 `depends_on` 当成"等我可用"**
   现象：应用启动时数据库还没 ready，直接退出。
   怎么避免：healthcheck + `condition: service_healthy`，应用侧加重试。

3. **用 `down -v` 清理测试环境**
   现象：把还在用的数据卷删了。
   怎么避免：`down` 不带 `-v`；删除前 `docker volume ls` 确认。

4. **在 compose 里写死密码**
   现象：文件进 Git，密码泄露。
   怎么避免：`.env` + `.gitignore`，生产用密钥管理。

5. **换目录执行 compose**
   现象：又起了一套新容器、新卷，旧的还在跑。
   怎么避免：固定项目目录；需要多套用 `-p 项目名` 显式区分。

## 五、本章要点与练习

**要点**

- Compose 把 run 参数固化成 YAML，起停一致、可复现。
- 服务名就是域名，连接串写 `服务名:端口`。
- `depends_on` 管顺序，healthcheck 管就绪。
- `up -d` 才会应用配置变更，`restart` 不会。
- `down -v` 会删卷，数据库环境慎用。

**练习**

1. 在 compose 里加一个 `adminer` 服务（管理数据库的 Web 工具），映射 8081，用服务名连数据库。
2. 把 `WEB_PORT` 改成 8099，用 `docker compose config` 与 `curl` 各验证一次。
3. 故意删掉 `volumes:` 顶层声明，观察报错原文，再补回来。
