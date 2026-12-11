---
title: 第 7 章 · 镜像仓库：从本地 push 到私有 Harbor（手把手）
module: 熟练篇
summary: 先讲清 registry/repository/tag 的关系，再一步一步搭本地 registry、推拉验证，最后装 Harbor 做项目权限与保留策略。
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

## 一、先弄懂：仓库的三个层级

**一句话**：registry 是"仓库服务器"，repository 是"某个镜像的仓库"，tag 是"仓库里的某个版本"。

```text
registry 地址 / 命名空间 / 镜像名 : 标签
docker.io/library/nginx:1.27
10.0.0.10:5000/app/web:v1.2.3
```

**三个必须分清的词**：

| 词 | 说明 | 常见误解 |
| --- | --- | --- |
| registry | 存镜像的服务（Docker Hub、Harbor、registry:2） | 以为 Docker Hub 是唯一选择 |
| repository | 一个镜像名下的所有版本 | 与 registry 混为一谈 |
| tag | 版本号，默认 `latest` | 以为 `latest` 总是最新（它只是默认标签） |

**推送前必须改名**：镜像名里必须带 registry 地址，否则会往 Docker Hub 推。`docker tag 本地镜像 10.0.0.10:5000/app/web:v1` 就是在改名。

## 二、动手 A：先推 Docker Hub（验证流程）

```bash
docker login -u <你的用户名>
# 预期：提示输入密码或 token，输出 Login Succeeded
docker tag goslim:v1 <用户名>/goslim:v1
docker push <用户名>/goslim:v1
# 预期：逐层推送，最后显示 digest
docker rmi <用户名>/goslim:v1 && docker pull <用户名>/goslim:v1
# 预期：能重新拉回来
```

**密码用 access token，不要用账号密码**；token 泄露可以单独吊销。

## 三、动手 B：搭一台私有 registry（10 分钟）

### 第 1 步：起服务

```bash
docker run -d --name registry -p 5000:5000 \
  -v /srv/registry:/var/lib/registry \
  --restart=always registry:2
docker ps | grep registry
# 预期：registry Up 0.0.0.0:5000->5000/tcp
curl -s http://127.0.0.1:5000/v2/_catalog
# 预期：{"repositories":[]}
```

### 第 2 步：配"非 HTTPS 仓库"白名单

Docker 默认只信任 HTTPS 仓库，内网 IP:5000 是 HTTP，必须显式声明，否则 push 报 `http: server gave HTTP response to HTTPS client`。

```bash
cat > /etc/docker/daemon.json <<'EOF'
{
  "registry-mirrors": ["https://docker.m.daocloud.io"],
  "insecure-registries": ["10.0.0.10:5000"],
  "log-driver": "json-file",
  "log-opts": { "max-size": "50m", "max-file": "3" }
}
EOF
systemctl daemon-reload && systemctl restart docker
docker info | grep -A2 'Insecure Registries'
# 预期：列出 10.0.0.10:5000
```

**每台要 push/pull 的机器都要配**，不是只在仓库机上配。

### 第 3 步：打标签、推送、验证

```bash
docker tag goslim:v1 10.0.0.10:5000/app/goslim:v1
docker push 10.0.0.10:5000/app/goslim:v1
# 预期：Pushed，最后给出 digest
curl -s http://10.0.0.10:5000/v2/_catalog
# 预期：{"repositories":["app/goslim"]}
curl -s http://10.0.0.10:5000/v2/app/goslim/tags/list
# 预期：{"name":"app/goslim","tags":["v1"]}
```

### 第 4 步：在另一台机器拉取

```bash
# 另一台机器，先配同样的 insecure-registries
docker pull 10.0.0.10:5000/app/goslim:v1
docker run -d -p 8086:8080 10.0.0.10:5000/app/goslim:v1
curl -s http://127.0.0.1:8086
# 预期：hello from go
```

### 第 5 步：清垃圾（registry:2 不会自动回收）

```bash
docker exec registry bin/registry garbage-collect /etc/docker/registry/config.yml --delete-untagged=true
# 预期：打印扫描与删除统计
```

删标签只是删引用，磁盘不会立刻释放；要配合 GC 并重启 registry。

## 四、动手 C：Harbor（要权限、要审计就用它）

registry:2 没有用户、没有权限、没有界面。团队用 Harbor。

### 第 1 步：准备

```bash
dnf install -y docker-compose-plugin
mkdir -p /opt/harbor && cd /opt/harbor
# 下载 harbor-offline-installer-v2.x.x.tgz（离线包，含所有镜像）
tar -xzf harbor-offline-installer-*.tgz && cd harbor
cp harbor.yml.tmpl harbor.yml
```

### 第 2 步：改三个关键项

```yaml
hostname: harbor.lab.local        # 必须与访问地址一致，别用 localhost
http:
  port: 80
harbor_admin_password: ChangeMe_2026
data_volume: /data/harbor
# 生产必须配 https（certificate + private_key），本章先用 http 演示
```

### 第 3 步：安装并验证

```bash
./install.sh
# 预期：最后打印 "Harbor has been installed and started successfully."
docker compose ps
# 预期：nginx、core、portal、registry、redis、postgresql 等容器 Up
curl -I http://harbor.lab.local
# 预期：HTTP/1.1 200 OK（或 301 跳转登录页）
```

### 第 4 步：建项目、建账号、推镜像

浏览器登录 `admin / ChangeMe_2026` → 新建项目 `app`（公开或私有）→ 用户管理里建开发者账号并加入项目成员（角色：开发者）。

```bash
docker login harbor.lab.local -u admin
docker tag goslim:v1 harbor.lab.local/app/goslim:v1
docker push harbor.lab.local/app/goslim:v1
docker pull harbor.lab.local/app/goslim:v1
# 预期：全部成功；私有项目未登录时 pull 会 401
```

### 第 5 步：配保留策略与镜像扫描

在项目 → 策略里配"保留最近 10 个 tag"，并开启漏洞扫描（Trivy）。**没有保留策略的私有仓库，半年就会把磁盘塞满**。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| push 报 `server gave HTTP response to HTTPS` | 没配 insecure-registries | `docker info \| grep -A2 Insecure` |
| push 报 `denied: requested access` | 没 login / 无该项目权限 | `docker login`、Harbor 成员角色 |
| `manifest unknown` | tag 写错或没推成功 | `curl .../tags/list` |
| 拉取 401 | 私有项目未登录 | `docker login` |
| registry 磁盘暴涨 | 无 GC、无保留策略 | `du -sh /srv/registry`、Harbor 保留策略 |
| Harbor 装完页面打不开 | hostname 与 DNS/hosts 不一致 | `/etc/hosts`、`harbor.yml` 的 hostname |
| 换机器拉不到 | 那台机器没配 insecure-registries | `docker info` |

## 六、五个坑

1. **忘记改镜像名里的 registry 地址**
   现象：镜像被推到 Docker Hub 而不是私有仓库。
   怎么避免：`docker tag` 时把地址写全，push 前 `docker images` 核对。

2. **只在一台机器配 insecure-registries**
   现象：本机能推，别的机器拉不到。
   怎么避免：所有节点统一 `daemon.json`。

3. **用 `localhost` 当 Harbor hostname**
   现象：别的机器访问不到，证书也不匹配。
   怎么避免：用真实域名或固定 IP，并配好 DNS/hosts。

4. **私有仓库不做保留策略**
   现象：磁盘写满，registry 起不来。
   怎么避免：保留最近 N 个 tag + 定期 GC。

5. **把 `latest` 当生产版本**
   现象：回滚时不知道回哪个。
   怎么避免：语义化 tag + digest 固定，`latest` 只做别名。

## 七、本章要点与练习

**要点**

- registry / repository / tag 三层，push 前必须改名带地址。
- HTTP 仓库要配 insecure-registries，且每台机器都配。
- registry:2 轻量但无权限，Harbor 才有项目、用户、审计。
- 删 tag ≠ 释放磁盘，要 GC。
- 生产必须有保留策略与漏洞扫描。

**练习**

1. 在本机起 registry:2，推两个 tag，用 `_catalog` 与 `tags/list` 各验证一次。
2. 故意不配 insecure-registries 推一次，记录报错原文，再配上重试。
3. 在 Harbor 建一个私有项目，用一个非成员账号 pull，记录 401 并说明该给什么角色。
