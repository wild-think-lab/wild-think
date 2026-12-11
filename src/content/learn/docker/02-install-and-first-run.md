---
title: 第 2 章 · 装 Docker 与第一个自己的容器（手把手）
module: 入门篇
summary: 从加官方源、装 docker-ce 开始，一步步起 nginx 容器、改页面、配镜像加速与免 sudo，最后排查"打不开"的三种原因。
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

## 一、先弄懂：装 Docker 到底装了哪些东西

**一句话**：Docker 不是"一个软件"，而是一套：`dockerd`（后台守进程，干活）+ `docker`（命令行，你敲的）+ `containerd`（管容器生命周期）+ `runc`（真正创建容器）+ 网络与存储插件。

**装之前必须知道的三件事**：

| 事项 | 说明 | 为什么重要 |
| --- | --- | --- |
| 官方源与系统自带 | Rocky/RHEL 自带 `podman-docker` 冒充 docker 命令；`docker` 真身要从 Docker 官方源装 | 装错包名，命令能跑但行为不同 |
| 镜像加速 | 国内直连 Docker Hub 常超时 | 不配加速，`docker pull` 卡住或失败 |
| docker 组 | 把用户加进 `docker` 组可免 sudo，但等价于 root 权限 | 生产上要清楚这个代价 |

## 二、动手：一步一步装

> 以 Rocky Linux 9 / CentOS Stream 9 为例；Ubuntu 22.04 的差异单独标注。

### 第 1 步：先清掉系统自带的"假 docker"

```bash
rpm -qa | grep -Ei 'docker|podman'
# 预期：可能看到 podman、podman-docker、buildah 等
dnf remove -y podman podman-docker buildah 2>/dev/null || true
docker version 2>&1 | head -3
# 预期：command not found（或提示需要先装），确认没残留在 PATH 里
```

`podman-docker` 会提供 `/usr/bin/docker` 软链，不卸载就分不清你敲的是哪个。

### 第 2 步：加官方源并安装

```bash
dnf install -y dnf-plugins-core
dnf config-manager --add-repo https://download.docker.com/linux/centos/docker-ce.repo
# Ubuntu：apt update && apt install -y ca-certificates curl gnupg
#        install -m 0755 -d /etc/apt/keyrings
#        curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
#        echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo $VERSION_CODENAME) stable" > /etc/apt/sources.list.d/docker.list
#        apt update
dnf install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
# 预期：Complete!
```

### 第 3 步：启动服务并验证

```bash
systemctl enable --now docker
systemctl status docker --no-pager | head -6
# 预期：active (running)
docker version
# 预期：Client 与 Server 两段都打印版本；只有 Client 说明 dockerd 没起
docker info | head -15
# 预期：能看到 Server Version、Storage Driver（overlay2）、Cgroup Driver（systemd）
```

`Cgroup Driver` 要是 `systemd`，与 kubelet 对接时这是硬要求。

### 第 4 步：配镜像加速（国内必做）

```bash
mkdir -p /etc/docker
cat > /etc/docker/daemon.json <<'EOF'
{
  "registry-mirrors": ["https://docker.m.daocloud.io"],
  "log-driver": "json-file",
  "log-opts": { "max-size": "50m", "max-file": "3" }
}
EOF
systemctl daemon-reload && systemctl restart docker
docker info | grep -A2 'Registry Mirrors'
# 预期：列出刚配的镜像地址
```

日志那两个参数是防"日志把磁盘写满"的最低成本保险：单文件 50M、最多 3 个。

**注意**：加速地址会失效，失效时换一个可用地址即可；`daemon.json` 写错会导致 docker 起不来，改完先 `dockerd --validate --config-file=/etc/docker/daemon.json` 或直接看 `journalctl -u docker`。

### 第 5 步：跑第一个容器，确认真的能用

```bash
docker run --rm hello-world
# 预期：打印 Hello from Docker! 说明拉镜像、起容器、运行、退出全链路正常
docker images
# 预期：看到 hello-world 一条
```

### 第 6 步：起一个自己的 Web 容器

```bash
mkdir -p /srv/mysite && cd /srv/mysite
cat > index.html <<'EOF'
<h1>我的第一个容器站点</h1>
<p>由 Docker + Nginx 提供</p>
EOF
docker run -d --name mysite -p 8080:80 \
  -v /srv/mysite:/usr/share/nginx/html:ro \
  nginx:alpine
# 预期：打印容器 ID
docker ps --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'
# 预期：mysite  Up  0.0.0.0:8080->80/tcp
curl -s http://127.0.0.1:8080
# 预期：<h1>我的第一个容器站点</h1>
```

`-v 宿主:容器:ro` 把宿主目录只读挂进去：改宿主文件、刷新浏览器就生效，不用重建容器。

### 第 7 步：免 sudo（可选，务必知道代价）

```bash
usermod -aG docker <你的用户名>
newgrp docker
docker ps
# 预期：不加 sudo 也能执行
```

`docker` 组成员可以直接挂宿主根目录、起特权容器，**等价于 root**。多人共用的机器上，宁可每次都 sudo。

### 第 8 步：确认开机自启与防火墙

```bash
systemctl is-enabled docker
# 预期：enabled
firewall-cmd --permanent --add-port=8080/tcp 2>/dev/null
firewall-cmd --reload 2>/dev/null
# 预期：success；云主机还要在安全组放行 8080
```

**Docker 会自己写 iptables 规则**，`-p` 映射的端口往往绕过 firewalld，所以"防火墙没开也能访问"是常见现象；安全边界要靠 `-p 127.0.0.1:8080:80` 只绑本机，或云安全组。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `Cannot connect to the Docker daemon` | 服务没起 / 用户不在 docker 组 | `systemctl status docker`、`groups` |
| `docker pull` 卡住或 timeout | 没配镜像加速 / 网络受限 | `docker info \| grep -A2 Mirrors`、换加速地址 |
| 容器 Up 但浏览器打不开 | 端口没映射、绑了 127.0.0.1、云安全组没开 | `docker ps` 的 PORTS、`ss -ltnp`、安全组 |
| 改 docker 配置后服务起不来 | `daemon.json` JSON 语法错 | `journalctl -u docker -n 30` |
| `permission denied /var/run/docker.sock` | 未加 docker 组或未重新登录 | `usermod -aG docker`、重新登录 |
| 拉起容器报 `no space left on device` | `/var/lib/docker` 所在分区满 | `df -h`、`docker system df` |
| 容器日志暴涨 | 默认 json-file 无上限 | 配 `max-size`/`max-file` |

## 四、五个坑

1. **装了 podman-docker 以为装好了 docker**
   现象：命令能跑但 `docker info` 显示 podman，部分参数不认。
   怎么避免：卸掉再装 docker-ce。

2. **配了加速但没 restart**
   现象：`docker info` 里没有 Mirrors，pull 照样超时。
   怎么避免：改完 `daemon.json` 必须 `systemctl restart docker`。

3. **把 `-p 8080:80` 当成"只开内网"**
   现象：默认绑 0.0.0.0，公网直接能访问。
   怎么避免：只给本机就写 `-p 127.0.0.1:8080:80`。

4. **以为 firewalld 关了端口就安全**
   现象：Docker 直接改 iptables，端口仍然对外。
   怎么避免：用 `127.0.0.1` 绑定或 `iptables` 的 DOCKER-USER 链，别只依赖 firewalld。

5. **日志不设上限**
   现象：跑几周后磁盘被容器日志吃满，服务全挂。
   怎么避免：`daemon.json` 里配 `max-size`/`max-file`，或按容器 `--log-opt`。

## 五、本章要点与练习

**要点**

- Docker = dockerd + CLI + containerd + runc，装的是整套。
- 先卸 podman-docker，再装 docker-ce。
- 国内必配镜像加速，改完必须 restart。
- `-p 宿主:容器`，只想内网访问就绑 `127.0.0.1`。
- 日志上限是最便宜的运维保险。

**练习**

1. 用 `-v` 挂载一个宿主目录到 nginx，改 `index.html` 后刷新页面，确认立即生效。
2. 把 `-p 8080:80` 改成 `-p 127.0.0.1:8080:80`，从另一台机器访问，记录结果并解释。
3. 查看 `/var/lib/docker` 占用，用 `docker system df` 对照，列出占用最大的三类。
