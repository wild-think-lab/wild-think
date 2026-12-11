---
title: 第 13 章 · Compose 上生产：从能跑到敢用（手把手）
module: 进阶篇
summary: 把一份玩具 compose 逐步改成生产版：环境分组、密钥外置、健康依赖、资源限额、多副本与卷备份，每步都给出验证方法。
minutes: 70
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

## 一、先弄懂：玩具版和生产版的差距

第 5 章那份 compose 能跑，但四个地方上不了生产：

1. **密码写在 compose 里**，随代码进了 git；
2. **`depends_on` 只保证启动顺序**，不保证依赖"能用"；
3. **没有资源限额**，一个容器能把整机拖垮；
4. **多副本时端口冲突**，`ports: 8080:80` 在 3 个副本上会抢端口。

下面按顺序改，每步都能单独验证。

## 二、动手 A：目录与环境分层

### 第 1 步：建标准目录

```bash
mkdir -p ~/prod-stack && cd ~/prod-stack
mkdir -p conf data
cat > .env <<'EOF'
APP_TAG=v1
APP_PORT=8088
MYSQL_ROOT_PASSWORD=change-me-please
EOF
cat > .gitignore <<'EOF'
.env
data/
EOF
```

`.env` 管**非敏感配置**，`.gitignore` 里必须有它。

### 第 2 步：密钥走 secrets 而不是环境变量

```bash
mkdir -p secrets && echo -n 'change-me-please' > secrets/mysql_root.txt
chmod 600 secrets/mysql_root.txt
```

Compose 里引用：

```yaml
secrets:
  mysql_root:
    file: ./secrets/mysql_root.txt
services:
  db:
    secrets: [mysql_root]
    environment:
      MYSQL_ROOT_PASSWORD_FILE: /run/secrets/mysql_root
```

**注意**：官方 mysql 镜像支持 `*_PASSWORD_FILE` 写法；其他镜像不认，需要在入口脚本里 `cat /run/secrets/xxx`。不确定就先查镜像文档。

## 三、动手 B：写一份生产版 compose

```yaml
services:
  db:
    image: mysql:8.0
    restart: unless-stopped
    secrets: [mysql_root]
    environment:
      MYSQL_ROOT_PASSWORD_FILE: /run/secrets/mysql_root
      MYSQL_DATABASE: app
      TZ: Asia/Shanghai
    volumes:
      - ./data/mysql:/var/lib/mysql
    healthcheck:
      test: ["CMD-SHELL", "mysqladmin ping -h 127.0.0.1 -uroot -p$$(cat /run/secrets/mysql_root) --silent"]
      interval: 10s
      retries: 10
      start_period: 40s
    deploy:
      resources:
        limits: { memory: 512M, cpus: "1.0" }

  app:
    image: 10.0.0.10:5000/app/web:${APP_TAG}
    restart: unless-stopped
    depends_on:
      db:
        condition: service_healthy
    environment:
      DB_HOST: db
      TZ: Asia/Shanghai
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:80/"]
      interval: 15s
      retries: 3
    deploy:
      resources:
        limits: { memory: 256M, cpus: "0.5" }

  proxy:
    image: nginx:1.27-alpine
    restart: unless-stopped
    ports: ["${APP_PORT}:8080"]
    volumes:
      - ./conf/upstream.conf:/etc/nginx/conf.d/default.conf:ro

secrets:
  mysql_root:
    file: ./secrets/mysql_root.txt
```

### 第 1 步：给 proxy 配 upstream（多副本的关键）

```bash
cat > conf/upstream.conf <<'EOF'
upstream app_upstream {
    server app:80;
    keepalive 8;
}
server {
    listen 8080;
    location / {
        proxy_pass http://app_upstream;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
    }
}
EOF
```

**只有 proxy 暴露宿主端口**，app 不暴露 —— 这样 `--scale app=3` 才不会端口冲突。Docker 内置 DNS 会把 `app` 解析成所有副本。

### 第 2 步：起来并验证依赖顺序

```bash
docker compose up -d
docker compose ps
# 预期：db 显示 (healthy) 后 app 才启动
docker compose logs app --tail 20
# 预期：连上 db，没有 "connection refused"
```

### 第 3 步：扩到 3 副本，验证负载均衡

```bash
docker compose up -d --scale app=3
docker compose ps app
# 预期：3 个副本 Running
for i in $(seq 1 6); do curl -s -o /dev/null -w '%{http_code} ' http://127.0.0.1:8088/; done; echo
# 预期：连续 200，说明 proxy 分发正常
```

若报 `port is already allocated`，就是 app 里还留着 `ports:`，删掉它。

### 第 4 步：验证限额生效

```bash
docker inspect $(docker compose ps -q app | head -1) --format '{{.HostConfig.Memory}}'
# 预期：268435456（256M）
```

## 四、动手 C：卷数据备份（别等丢了才想）

```bash
# 逻辑备份，最稳
docker compose exec -T db sh -c 'exec mysqldump -uroot -p"$(cat /run/secrets/mysql_root)" --all-databases' > backup-$(date +%F).sql
ls -lh backup-*.sql
# 预期：文件大小合理、非 0

# 恢复演练（在测试库做，别在生产做）
docker compose exec -T db sh -c 'exec mysql -uroot -p"$(cat /run/secrets/mysql_root)"' < backup-$(date +%F).sql
```

**红线**：直接 `tar` 拷 `/var/lib/mysql` 目录在运行中不可靠（数据文件不一致），要么停库再拷，要么用 `mysqldump`。

## 五、判据表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| app 启动即连库失败 | `depends_on` 只保证启动顺序 | 用 `condition: service_healthy` |
| `--scale` 报端口占用 | app 暴露了宿主端口 | 只让 proxy 暴露端口 |
| 扩副本后流量仍全打一台 | 没走 upstream/DNS | 用 `app` 服务名做 upstream |
| 密码出现在 `docker inspect` | 用了 environment | 改 secrets + `*_FILE` |
| 备份文件 0 字节 | `exec` 少了 `-T` | 加 `-T` 关闭 TTY |
| 恢复后表不全 | 只 dump 了单库 | `--all-databases` 或明确库名 |

## 六、五个坑

1. **把 secrets 也提交进 git**
   现象：密钥泄漏。
   怎么避免：`.gitignore` 里加 `secrets/` 和 `.env`。

2. **`deploy.resources` 以为 Compose 不生效**
   现象：限额没加上。
   怎么避免：`docker compose`（v2）支持 `deploy.resources.limits`，但 `reservations` 在非 Swarm 下被忽略。

3. **多副本却共享同一个卷写库**
   现象：数据错乱。
   怎么避免：有状态服务（数据库）不要水平扩，扩无状态服务。

4. **`docker compose down` 顺手带 `-v`**
   现象：命名卷被删，数据没了。
   怎么避免：生产环境 down 只停容器，卷单独管。

5. **改完配置不重建**
   现象：改动没生效。
   怎么避免：`up -d --force-recreate`，或用 `--build`。

## 七、本章要点与练习

**要点**

- 配置进 `.env`，密钥进 secrets，两者都不进 git。
- `depends_on` 要配 `condition: service_healthy` 才算真依赖。
- 多副本：只让入口（proxy）暴露端口，内部走服务名。
- 有状态服务不水平扩，只做备份。
- 备份用 `mysqldump`，恢复要在测试库演练。

**练习**

1. 把第 5 章的 compose 改造成本章版本，逐条对照差异列成表。
2. 扩到 3 副本，用 `docker compose logs proxy` 确认请求分发到不同副本。
3. 做一次完整备份 + 恢复到空库，记录耗时与校验方式。
