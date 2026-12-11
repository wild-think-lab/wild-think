---
title: 第 9 章 · 日志与健康检查：让"挂了"能自动被发现（手把手）
module: 熟练篇
summary: 先配日志轮转防止写满磁盘，再写 healthcheck 让容器自己报健康状况，最后用 events 与 inspect 走一遍定位流程。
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

## 一、先弄懂：日志和健康检查解决两件事

**日志解决"事后查"**：容器里的应用把输出打到 stdout/stderr，Docker 用日志驱动接住，你在宿主机 `docker logs` 就能看到。默认 `json-file` 无上限，**跑几周能把磁盘写满**。

**健康检查解决"事前发现"**：容器 `Up` 只代表进程在，不代表服务能用。healthcheck 让 Docker 定期探一次，状态从 `starting` 变 `healthy` 或 `unhealthy`。

**三个必须分清的状态**：

| 状态 | 含义 | 常见误解 |
| --- | --- | --- |
| `Up` | 主进程活着 | 以为等于服务可用 |
| `healthy` | 探针连续成功 | 以为会自动重启（默认不会） |
| `unhealthy` | 探针连续失败 | 以为容器会退出（默认不会，要配 `--health-*` 或编排层处理） |

## 二、动手 A：日志不写满磁盘

### 第 1 步：先看默认行为

```bash
docker run -d --name logdemo alpine sh -c 'while true; do echo "tick $(date +%T)"; sleep 1; done'
sleep 5
docker logs --tail 3 logdemo
# 预期：三行 tick
docker inspect logdemo --format '{{.HostConfig.LogConfig.Type}}'
# 预期：json-file，且没有 Size 限制
```

### 第 2 步：给单个容器加限制

```bash
docker rm -f logdemo
docker run -d --name logdemo \
  --log-opt max-size=10m --log-opt max-file=3 \
  alpine sh -c 'while true; do echo "tick $(date +%T)"; sleep 1; done'
docker inspect logdemo --format '{{json .HostConfig.LogConfig.Config}}'
# 预期：{"max-file":"3","max-size":"10m"}
```

### 第 3 步：给全局加默认（推荐）

```bash
cat > /etc/docker/daemon.json <<'EOF'
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "50m", "max-file": "3" }
}
EOF
systemctl restart docker
docker info | grep -A2 'Logging Driver'
# 预期：Logging Driver: json-file，并显示默认 opts
```

**注意**：全局配置只对**新建**容器生效，老容器要重建。

### 第 4 步：看清哪些日志在吃磁盘

```bash
du -sh /var/lib/docker/containers/*/*-json.log 2>/dev/null | sort -h | tail -5
# 预期：列出最大的几个容器日志
```

## 三、动手 B：给容器加健康检查

### 第 1 步：写一个带 healthcheck 的 compose

```bash
mkdir -p ~/health-lab && cd ~/health-lab
cat > compose.yaml <<'EOF'
services:
  web:
    image: nginx:alpine
    ports:
      - "8090:80"
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1/"]
      interval: 10s
      timeout: 3s
      retries: 3
      start_period: 5s
EOF
docker compose up -d
sleep 20
docker compose ps
# 预期：STATUS 显示 Up (healthy)
docker inspect $(docker compose ps -q web) --format '{{json .State.Health}}'
# 预期：Status healthy，FailingStreak 0，Log 里有每次探测结果
```

### 第 2 步：故意让它不健康

```bash
docker compose exec web sh -c 'rm -f /usr/share/nginx/html/index.html'
sleep 35
docker compose ps
# 预期：Up (unhealthy)；三次连续失败后状态翻转
docker inspect $(docker compose ps -q web) --format '{{.State.Health.FailingStreak}}'
# 预期：3 或更大
```

### 第 3 步：让不健康自动重启（Compose 层）

```yaml
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1/"]
      interval: 10s
      retries: 3
```

Compose 本身不会因 unhealthy 重启容器；要靠外部监控（如 autoheal）或编排层（K8s 的 livenessProbe）。**这点必须知道，别以为加了 healthcheck 就会自愈**。

### 第 4 步：在裸 docker run 上加

```bash
docker run -d --name hc \
  --health-cmd 'wget -qO- http://127.0.0.1/ || exit 1' \
  --health-interval 10s --health-retries 3 --health-timeout 3s \
  -p 8091:80 nginx:alpine
sleep 15
docker ps --filter name=hc --format '{{.Names}} {{.Status}}'
# 预期：hc Up 15 seconds (healthy)
```

## 四、动手 C：故障定位的固定顺序

```bash
# 1 状态
docker ps -a --filter name=web
# 2 日志
docker logs --tail 50 web
# 3 健康
docker inspect web --format '{{json .State.Health.Status}}'
# 4 事件（谁重启了它、什么时候）
docker events --filter container=web --since 30m
# 5 资源
docker stats --no-stream web
# 6 进容器
docker exec -it web sh -c 'ps aux; ss -ltnp'
```

`docker events` 经常被忽略，但它能直接告诉你"容器在 03:12 被 OOM 杀掉又重启"这类事实。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 磁盘突然满 | 日志无上限 | `du -sh /var/lib/docker/containers/*/*-json.log` |
| 状态一直 `starting` | `start_period` 太短或探针命令本身失败 | `inspect .State.Health.Log` |
| 一直 `unhealthy` | 探针命令错（镜像里没 wget/curl） | 换 `CMD-SHELL` 或装工具，先在容器里手跑 |
| `Up` 但访问 502 | 应用没监听 / 只监听 127.0.0.1 | `exec ss -ltnp` |
| 容器反复重启 | 崩溃循环 / OOM | `docker events`、`inspect OOMKilled` |
| 日志里没有应用输出 | 应用写文件不写 stdout | 改配置输出到 stdout，或挂卷读文件 |

## 六、五个坑

1. **以为 `Up` 就是健康**
   现象：容器全绿，用户打不开。
   怎么避免：加 healthcheck，并把探针指向真实业务路径（如 `/healthz`）。

2. **探针用镜像里没有的命令**
   现象：永远 unhealthy，其实是 `wget: not found`。
   怎么避免：先 `docker exec` 手跑探针命令。

3. **healthcheck 以为会自动重启**
   现象：不健康挂了几小时没人管。
   怎么避免：接监控告警或编排层 liveness。

4. **全局日志配置后不重建容器**
   现象：老容器日志照涨。
   怎么避免：`docker compose up -d --force-recreate`。

5. **只 `docker logs` 不看 events**
   现象：查不出"谁把它重启了"。
   怎么避免：events + inspect 一起看。

## 七、本章要点与练习

**要点**

- 日志必须设上限，单容器或全局二选一，全局只对新容器生效。
- healthcheck 判断"能不能用"，`Up` 只判断"进程在"。
- 探针命令必须存在于镜像内，先在容器里手跑验证。
- Compose 不会因 unhealthy 自动重启，需要外部机制。
- 定位顺序：状态 → 日志 → 健康 → 事件 → 资源 → 进容器。

**练习**

1. 给一个容器配 10m×3 的日志上限，用循环打印把日志写满，确认自动轮转。
2. 给 nginx 写一个访问 `/healthz` 的 healthcheck，故意删掉该路径，观察状态翻转与 FailingStreak。
3. 用 `docker events` 抓一次 `kill` 与 `restart`，把时间线写下来。
