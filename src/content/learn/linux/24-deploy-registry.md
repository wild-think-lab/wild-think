---
title: 第 24 章 · 部署 Harbor 镜像仓库：HTTPS 与镜像治理（手把手）
module: 进阶篇
summary: 先备好 Docker 与证书，用离线包一步步装 Harbor，再建项目、推拉镜像、开机器人账号、跑 GC 与备份，每步给预期输出和报错处置。
minutes: 100
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 机器要求

Harbor 自带 PostgreSQL、Redis、Registry、Core、Jobservice、Trivy 等容器，**必须有 Docker**。

| 项目 | 最低 | 说明 |
| --- | --- | --- |
| CPU / 内存 | 2 核 / 4 GB | 2G 会在扫描镜像时 OOM |
| 磁盘 | 40 GB | 镜像层很占空间，记得留 data_volume |
| 端口 | 80、443 | 443 用于 HTTPS，80 可跳转 |
| 域名 | 可用 IP 也行 | 但 HTTPS 证书必须匹配访问地址 |

```bash
docker version
# 预期：Client 与 Server 两段都有，Server 段 Version 正常

docker compose version
# 预期：Docker Compose version v2.x
```

**Docker 还没装？**

```bash
# Ubuntu / Debian
sudo apt install -y docker.io docker-compose-v2
sudo systemctl enable --now docker

# Rocky / Alma 9
sudo dnf install -y dnf-plugins-core
sudo dnf config-manager --add-repo https://download.docker.com/linux/rhel/docker-ce.repo
sudo dnf install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
sudo systemctl enable --now docker

# 验证（两种系统一致）
docker run --rm hello-world
# 预期：Hello from Docker!
```

**没有 compose v2 的旧系统**：Harbor 2.x 的 `install.sh` 需要 `docker compose`（空格，不是横杠）。装不上就升级 Docker，别改脚本硬凑。

### 前置章节

- [第 6 章](/wild-think/learn/linux/06-package-management/)（装包）
- [第 13 章](/wild-think/learn/linux/13-deploy-web/)（Nginx 与 80/443，理解端口冲突）
- [Docker 第 7 章](/wild-think/learn/docker/07-registry/)（镜像仓库概念）

## 一、先弄懂：Harbor 比 registry 多了什么

Docker 官方的 `registry:2` 只能存镜像，没有用户、没有权限、没有界面。

Harbor 在 registry 外面加了一层"企业能力"：

| 能力 | 解决什么问题 |
| --- | --- |
| 项目管理 | 按项目隔离镜像，`library/nginx` 与 `prod/nginx` 互不干扰 |
| 基于角色的权限 | 开发者只能推 dev 项目，运维能删镜像 |
| 机器人账号 | CI 用它推镜像，不暴露真人密码 |
| 镜像扫描（Trivy） | 推上来就知道有没有 CVE |
| 垃圾回收（GC） | 删了 tag 磁盘不释放，要手动 GC |
| 远程复制 | 多地机房同步镜像 |
| 配额 | 防止某个项目把盘写满 |

### 三个必须先分清的概念

- **registry**：真正存 blob 和 manifest 的组件（Harbor 内部跑一个）；
- **project（项目）**：镜像的命名空间，`harbor.lab/library/nginx:1.25` 里的 `library` 就是项目；
- **robot account（机器人账号）**：专给 CI 用的账号，权限只到项目级，可随时吊销。

### HTTPS 不是可选项

Docker 默认只信任 HTTPS 仓库。用 HTTP 就得改每台机器的 `daemon.json` 加 `insecure-registries`，机器一多就是灾难。**实验也建议直接上自签 HTTPS**，后面少踩一堆坑。

## 二、动手 A：准备证书与配置

### 第 1 步：生成自签证书（有正式证书就跳过）

```bash
sudo mkdir -p /data/cert && cd /data/cert

sudo openssl req -x509 -nodes -newkey rsa:4096 -days 3650 \
  -keyout harbor.key -out harbor.crt \
  -subj "/CN=harbor.lab" \
  -addext "subjectAltName=DNS:harbor.lab,IP:10.0.0.30"

sudo chmod 600 harbor.key
ls -l /data/cert
# 预期：harbor.crt 与 harbor.key 都在，key 权限 600
```

把 `harbor.lab` 解析到这台机器：客户端加 hosts，或在 DNS 里加 A 记录。

```bash
getent hosts harbor.lab
# 预期：10.0.0.30  harbor.lab
```

### 第 2 步：下载并解压离线安装包

```bash
cd /opt
sudo curl -sSL -o harbor.tgz \
  https://github.com/goharbor/harbor/releases/download/v2.11.0/harbor-offline-installer-v2.11.0.tgz
sudo tar -xzf harbor.tgz -C /opt
cd /opt/harbor
ls
# 预期：harbor.yml.tmpl、install.sh、prepare、common.sh 等
```

**下载慢/404**：版本号去 `https://github.com/goharbor/harbor/releases` 查最新，替换 URL 两处。

### 第 3 步：改 harbor.yml

```bash
sudo cp harbor.yml.tmpl harbor.yml
sudo vi harbor.yml
```

只改这几处，其余保持默认：

```yaml
hostname: harbor.lab          # 必须与证书 SAN 一致

http:
  port: 80

https:
  port: 443
  certificate: /data/cert/harbor.crt
  private_key: /data/cert/harbor.key

harbor_admin_password: ChangeMe-2026    # 首次登录用，登录后改

data_volume: /data/harbor               # 镜像与数据库都在这

trivy:
  ignore_unfixed: false
  skip_update: false
```

**`hostname` 写成 IP 也行**，但证书 SAN 里必须有这个 IP，否则 Docker 报 `x509: certificate is valid for harbor.lab, not 10.0.0.30`。

### 第 4 步：执行安装

```bash
cd /opt/harbor
sudo ./install.sh --with-trivy
```

```text
预期最后几行：
✔ ----Harbor has been installed and started successfully.----
```

```bash
sudo docker compose ps
# 预期：harbor-core、harbor-db、harbor-jobservice、harbor-portal、
#       harbor-redis、harbor-registry、nginx、trivy 全部 Up (healthy)
```

**出了错怎么办**：

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| `port 80 is already in use` | 宿主有 Nginx/Apache | 停掉，或改 `http.port: 8080` 并同步改访问地址 |
| `Cannot connect to the Docker daemon` | Docker 没起 | `systemctl enable --now docker` |
| `ERROR: for nginx Cannot start service` | 证书路径错 / 权限不足 | `ls -l` 确认 cert 可读，写绝对路径 |
| 装完 curl 报证书错误 | 自签证书不被信任 | 客户端把 `harbor.crt` 放进 `/etc/docker/certs.d/harbor.lab/ca.crt` |
| 内存 2G 装到一半 OOM | 资源不足 | 加到 4G，或先关 Trivy（不推荐） |

## 三、动手 B：登录、建项目、推拉镜像

### 第 1 步：网页登录

浏览器打开 `https://harbor.lab`，自签证书会警告，点"继续访问"。账号 `admin`，密码是 `harbor.yml` 里设的。

登录后第一件事：右上角改密码。第二件事：**Administration → Users → 新建普通用户** `dev`，角色给 Developer。

### 第 2 步：建项目

**Projects → New Project**：

- 名称：`library`
- 访问级别：Private
- 存储配额：5 GB

```text
预期：项目列表出现 library，类型 Private
```

### 第 3 步：客户端信任证书并登录

```bash
# 在客户端机器上（不是 Harbor 服务器）
sudo mkdir -p /etc/docker/certs.d/harbor.lab
sudo scp root@10.0.0.30:/data/cert/harbor.crt /etc/docker/certs.d/harbor.lab/ca.crt

docker login harbor.lab -u dev
# 输入密码
# 预期：Login Succeeded
```

**报 `x509: certificate signed by unknown authority`**：ca.crt 没放对目录，或文件名不是 `ca.crt`。目录名必须与登录地址完全一致。

### 第 4 步：打 tag、推、拉

```bash
docker pull nginx:1.25-alpine
docker tag nginx:1.25-alpine harbor.lab/library/nginx:1.25-alpine
docker push harbor.lab/library/nginx:1.25-alpine
# 预期：一串层上传，最后 1.25-alpine: digest: sha256:... size: ...

docker rmi harbor.lab/library/nginx:1.25-alpine
docker pull harbor.lab/library/nginx:1.25-alpine
# 预期：Pull complete
```

```bash
curl -k -u dev:密码 "https://harbor.lab/v2/library/nginx/tags/list"
# 预期：{"name":"library/nginx","tags":["1.25-alpine"]}
```

### 第 5 步：建机器人账号给 CI 用

**项目 library → Robot Accounts → New Robot Account**：

- 名称：`ci-pusher`
- 权限：勾 `push`、`pull`（不要给 delete）
- 过期时间：90 天

创建后显示一次 **token**，立刻存进 CI 的 secret。

```bash
docker login harbor.lab -u 'robot$library+ci-pusher' --password-stdin <<< '<token>'
# 预期：Login Succeeded
```

## 四、动手 C：扫描、GC、配额与备份

### 第 1 步：触发漏洞扫描

网页：**library → nginx → 勾选镜像 → Scan**。

```text
预期：状态 Queued → Scanning → Success，点进去能看到 CVE 列表与严重级别
```

### 第 2 步：删 tag 后跑垃圾回收

关键认知：**网页删掉 tag/artifact，磁盘不会立刻释放**，blob 还留着。

```bash
cd /opt/harbor
sudo docker compose stop

sudo docker run -it --name gc --rm \
  --volumes-from registry \
  -v /data/harbor/registry:/var/lib/registry \
  goharbor/registry-photon:v2.11.0 garbage-collect \
  /etc/registry/config.yml --delete-untagged=true

sudo docker compose start
docker system df
# 预期：镜像占用下降
```

**顺序别反**：先 `stop` 再 GC 再 `start`。GC 期间仓库只读，别在业务高峰做。

### 第 3 步：配额生效验证

项目 library 配额设成 5 GB 后，反复推不同 tag 会收到：

```text
PROJECT_QUOTA_EXCEEDED
```

网页 **Projects → library → 配额** 能看到已用/上限。

### 第 4 步：备份

```bash
cd /opt/harbor && sudo docker compose stop

sudo tar -czf /backup/harbor-data-$(date +%F).tar.gz /data/harbor
sudo tar -czf /backup/harbor-config-$(date +%F).tar.gz /opt/harbor/harbor.yml /data/cert

sudo docker compose start
ls -lh /backup/
# 预期：两个包，data 包几百 MB 起
```

恢复：同版本 Harbor → 解压配置到原位 → 解压 data → `./install.sh` → 启动。

### 第 5 步：配一条复制规则（可选）

**Administration → Registries → New Endpoint** 填对端地址与凭据，**Replications → New Rule** 选源项目、目标端点、触发方式。

```text
预期：点 Replicate 后任务 In Progress → Succeeded
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `docker login` 报 x509 | 客户端没信任 CA | `/etc/docker/certs.d/<host>/ca.crt` |
| `no such host` | 域名没解析 | `getent hosts harbor.lab` |
| push 报 `denied` | 权限不足 / 配额满 | 项目成员角色、配额页 |
| `413 Request Entity Too Large` | 前置代理限制上传 | 检查前置 Nginx 的 `client_max_body_size` |
| 删镜像磁盘没降 | 没跑 GC | `docker system df` |
| 扫描一直 Queued | Trivy 没起 / 库更新失败 | `docker compose ps`、`docker logs trivy` |
| 网页 502 | core 或 nginx 挂了 | `docker compose ps`、`docker logs harbor-core` |
| 重启后数据没了 | `data_volume` 指向临时目录 | 核对 `harbor.yml` |

## 六、五个坑

1. **用 HTTP 图省事**
   现象：每台客户端都要改 `insecure-registries`，换台机器就推不上去。
   原因：Docker 默认只信任 HTTPS。
   怎么避免：一开始就上证书，自签也比 HTTP 强。

2. **hostname 与证书 SAN 不一致**
   现象：浏览器能开，`docker login` 报证书不匹配。
   原因：证书只对某个域名/IP 有效。
   怎么避免：证书 SAN 同时写域名和 IP，`harbor.yml` 与之对齐。

3. **删镜像就以为磁盘释放了**
   现象：删了几十个 tag，磁盘没降。
   原因：registry 内容寻址存储，blob 要 GC 才回收。
   怎么避免：删完定期 GC，监控磁盘水位。

4. **CI 用 admin 账号推镜像**
   现象：CI 配置泄露 = 仓库被清空。
   原因：图省事用管理员账号。
   怎么避免：每项目一个机器人账号，只给 push/pull，设过期时间。

5. **只备份镜像不备份数据库**
   现象：恢复后项目、用户、权限全没了。
   原因：元数据在 PostgreSQL 里，也在 data_volume 内。
   怎么避免：整个 data_volume 打包，别只拷 registry 目录。

## 七、本章要点与练习

**要点**

- Harbor = registry + 权限 + 扫描 + GC + 复制；
- HTTPS 是硬要求，证书 SAN 必须覆盖访问地址；
- 项目是命名空间，机器人账号是 CI 专用身份；
- 删镜像不释放磁盘，要手动 GC；
- 备份整个 `data_volume` + `harbor.yml` + 证书。

**练习**

1. 建 `dev` 用户，只加入 `library` 项目给 Developer，验证能推不能删。
2. 给项目设 1 GB 配额，推几个大镜像触发 `PROJECT_QUOTA_EXCEEDED`。
3. 推 `nginx:1.14`，跑扫描并记录高危 CVE 数量。
4. 删一个 tag，记录 GC 前后 `docker system df` 的差异。
5. 用机器人账号在脚本里完成 login → build → push，确认不用人工输密码。
