---
title: 第 13 章 · 部署 Web 服务：Nginx 从装到能对外（手把手）
module: 熟练篇
summary: 从零装 Nginx：先讲清它是什么，再一步一步装、建站点、配反代、放行防火墙，每步都给预期输出与出错处理。
minutes: 70
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **系统**：Rocky Linux 9 / Ubuntu 22.04 及以上，能 `sudo`
- **网络**：能访问软件源（内网源也行）
- **前置章节**：第 2 章（弄一台能随便折腾的机器）、第 6 章（软件包管理）

**两条路线，任选一条**：

- **路线 A（推荐，本章按这条写）**：裸机或虚拟机，用 `dnf`/`apt` 直接装服务，`systemctl` 管理。
- **路线 B（用容器练）**：先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker，用 `docker run` 起同样的服务。**注意：容器里没有 systemd**，凡是 `systemctl` 的步骤要改成 `docker run`/`docker restart`，本章会逐处标注。

> 不会 Docker 不影响学习：路线 A 是主线，路线 B 只是给已有 Docker 的人省事。

## 一、先弄懂：Nginx 到底是什么

**一句话**：Nginx 是一个"接电话的前台"。外面的人打电话进来（浏览器发请求），它先接起来，看对方要找谁——要静态文件就自己从硬盘拿给对方，要动态数据就转给后面的应用（后厨），拿到结果再回给客人。

所以它最常见的两种用法：

1. **静态站点**：HTML、CSS、图片放在硬盘上，Nginx 直接读文件返回。速度快、几乎不吃 CPU。
2. **反向代理**：真正的业务跑在 8080、3000 这些端口上，Nginx 对外只开 80/443，把请求转进去。外面的人看不到内网端口，这也是最基本的安全边界。

**它的进程结构**（理解这一点，后面看日志和改配置才不迷糊）：

- 一个 `master` 进程：读配置、管端口、管工人，不直接处理请求。
- 若干 `worker` 进程：真正干活，数量通常等于 CPU 核数。
- 你执行 `systemctl reload nginx` 时，master 会先让新 worker 按新配置起来，再让老 worker 把手上的连接处理完后退出——所以重载不断连接。这是它比"重启"更常用的原因。

**三个必须记住的位置**：

| 位置 | 作用 | 你要改的通常是 |
| --- | --- | --- |
| `/etc/nginx/nginx.conf` | 主配置：进程数、日志、include | 基本不动，只确认 include 了 conf.d |
| `/etc/nginx/conf.d/*.conf` | 站点配置：一个域名一个文件 | 绝大部分改动在这里 |
| `/var/log/nginx/` | `access.log` 与 `error.log` | 排错第一现场 |

**本章边界**：只讲"装好、能对外、能反代、能排错"。HTTPS 证书自动续期、Lua 扩展、性能压测调参不在本章。

## 二、动手：一步一步装（每步都有预期结果）

> 环境约定：CentOS Stream 9 / Rocky Linux 9 / AlmaLinux 9（用 `dnf`）。Ubuntu 22.04 的差异我会在括号里写 `apt` 版本。全程用 root 或 `sudo`，普通用户请每个命令前加 `sudo`。

### 第 0 步：确认你在什么系统上

目的：后面的包管理命令不能猜，先看发行版和版本。

```bash
cat /etc/os-release
# 预期：看到 NAME="Rocky Linux" 或 NAME="CentOS Stream"、VERSION_ID="9.x"
# 出错怎么办：命令不存在说明不是主流 Linux，先回到第 2 章把实验机装好再回来
uname -r
# 预期：类似 5.14.0-xxx.el9.x86_64
```

### 第 1 步：确认网络与软件源可用

目的：装不上包，90% 是源不通，不是命令错。

```bash
ping -c 2 223.5.5.5
# 预期：2 packets transmitted, 2 received
dnf repolist
# 预期：列出 baseos / appstream / extras 等仓库，且没有报 "Cannot download"
# 出错怎么办：ping 通但 repolist 报错，说明 DNS 或镜像源有问题，先按第 10 章修源
```

### 第 2 步：安装 Nginx

目的：把程序装上。包管理器会顺手建好用户 `nginx`、配置目录和 systemd 单元。

```bash
dnf install -y nginx
# Ubuntu：apt update && apt install -y nginx
# 预期：最后一行出现 Complete!（apt 是 "Setting up nginx ..."）
```

装完先别启动，确认三件事：

```bash
nginx -v
# 预期：nginx version: nginx/1.20.x 或 1.22.x
rpm -ql nginx | head -20
# 预期：能看到 /etc/nginx/nginx.conf、/usr/sbin/nginx、/usr/lib/systemd/system/nginx.service
# 出错怎么办：nginx: command not found → 说明包没装上，回看上一步的报错
```

### 第 3 步：放行防火墙（很多人卡在这里）

目的：本机能访问 ≠ 外面能访问。Linux 本机防火墙默认只放行 ssh。

```bash
firewall-cmd --state
# 预期：running（若为 not running，说明防火墙没启用，可跳过本步但要知道现状）
firewall-cmd --permanent --add-service=http
firewall-cmd --permanent --add-service=https
firewall-cmd --reload
# 预期：三次都 success
firewall-cmd --list-services
# 预期：... http https ssh
```

如果你在云主机上，**还要去云控制台的安全组放行 80/443**。这一步不在机器里，`firewall-cmd` 看不到，但它是"外面打不开"的头号原因。

```bash
# Ubuntu 用 ufw：
ufw allow 80/tcp && ufw allow 443/tcp && ufw status
```

### 第 4 步：启动并设置开机自启

```bash
systemctl enable --now nginx
# 预期：Created symlink ... 且没有报错
systemctl status nginx --no-pager
# 预期：Active: active (running)，下面有 master 与 worker 进程
# 出错怎么办：Job for nginx.service failed → 立刻执行 journalctl -xeu nginx -n 30 看原因，
#              最常见是 80 端口被占（ss -ltnp | grep :80）或配置语法错（nginx -t）
```

### 第 5 步：验证"本机能访问"

目的：先排除 Nginx 自身问题，再去查网络。

```bash
curl -I http://127.0.0.1/
# 预期：HTTP/1.1 200 OK，Server: nginx/...
ss -ltnp | grep ':80'
# 预期：LISTEN 0 511 0.0.0.0:80 ... users:(("nginx",pid=...,fd=6))
```

然后用浏览器访问 `http://服务器IP/`，应看到 "Welcome to nginx!" 页面。

**打不开的三种情况，按这个顺序查**：

1. 本机 `curl 127.0.0.1` 就不通 → Nginx 本身没起，回第 4 步。
2. 本机通、外部不通 → 防火墙或安全组，回第 3 步。
3. 外部能打开但很慢/超时 → 云厂商网络或 IP 填错，先 `ping` 服务器公网 IP。

### 第 6 步：建一个自己的站点目录

目的：默认页面只是证明"装好了"，真正要放的是你的文件。

```bash
mkdir -p /var/www/site
cat > /var/www/site/index.html <<'EOF'
<h1>hello wild-think</h1>
<p>这是我的第一个 Nginx 站点</p>
EOF
chown -R nginx:nginx /var/www/site
chmod -R 755 /var/www/site
# 预期：无输出即成功；chown 报 "invalid user" 说明系统里没有 nginx 用户，用 nginx -T | grep '^user' 看实际运行用户
```

### 第 7 步：写站点配置并让它生效

目的：告诉 Nginx "访问这个域名/这个 IP 时，去哪个目录找文件"。

```bash
cat > /etc/nginx/conf.d/site.conf <<'EOF'
server {
    listen 80;
    server_name _;                 # _ 表示匹配所有域名，先用 IP 访问就用这个
    root /var/www/site;
    index index.html;

    location / {
        try_files $uri $uri/ /index.html;
    }
}
EOF
```

改完**必须**先校验，再重载——这是 Nginx 最重要的一条纪律：

```bash
nginx -t
# 预期：nginx: configuration file /etc/nginx/nginx.conf test is successful
# 出错怎么办：会直接告诉你哪个文件第几行、什么错误，按行号改，不要带着错误 reload
systemctl reload nginx
# 预期：无输出即成功（reload 不会断开已有连接）
curl -s http://127.0.0.1/ | head -3
# 预期：<h1>hello wild-think</h1>
```

### 第 8 步：配反向代理（本章的核心）

目的：把 `/api/` 开头的请求转给真正跑在 8080 的应用。这里先用 Python 自带的 http.server 假装一个后端，方便你验证链路：

```bash
# 开一个终端（或加 & 丢后台）跑假后端
mkdir -p /tmp/backend && cd /tmp/backend && echo '{"ok":true}' > health
python3 -m http.server 8080
# 预期：Serving HTTP on 0.0.0.0 port 8080 ...
```

另开一个终端验证后端本身通不通：

```bash
curl -s http://127.0.0.1:8080/health
# 预期：{"ok":true}
```

然后加反代配置：

```bash
cat >> /etc/nginx/conf.d/site.conf <<'EOF'

server {
    listen 80;
    server_name api.local;

    location /api/ {
        proxy_pass http://127.0.0.1:8080/;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
EOF
nginx -t && systemctl reload nginx
curl -s -H "Host: api.local" http://127.0.0.1/api/health
# 预期：{"ok":true}
# 出错怎么办：502 说明 Nginx 连不到 8080（后端没起 / 端口错 / SELinux 拦），见下方报错表
```

**关于 `proxy_pass` 末尾那个斜杠**，必须弄明白，否则路径会莫名多一截：

- `proxy_pass http://127.0.0.1:8080/;`（带斜杠）：`/api/health` → 后端收到 `/health`
- `proxy_pass http://127.0.0.1:8080;`（不带斜杠）：`/api/health` → 后端收到 `/api/health`

### 第 9 步：看日志，学会自己定位

```bash
tail -f /var/log/nginx/access.log
# 预期：每访问一次多一行，含来源 IP、请求路径、状态码
tail -f /var/log/nginx/error.log
# 预期：正常访问时基本不写；有错误才出现，且会写清"连不上谁""权限被拒"
```

排错顺序建议固定下来：**先看 error.log 最后 20 行 → 再看 access.log 里那条请求的状态码 → 最后才去猜配置**。

### 第 10 步：确认开机自启真的生效

```bash
systemctl is-enabled nginx
# 预期：enabled
```

重启一次机器再访问，是最踏实的验证（实验机可以这么做，生产机别随便重启）。

## 三、判据表：现象 → 最可能原因 → 先看什么

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 浏览器打不开，本机 `curl` 也不通 | Nginx 没启动或 80 没监听 | `systemctl status nginx`、`ss -ltnp \| grep :80` |
| 本机能开、外面打不开 | 防火墙没放行 / 云安全组没开 | `firewall-cmd --list-services`、控制台安全组 |
| 403 Forbidden | 目录权限不足、root 路径写错、SELinux 拦读 | `namei -l /var/www/site/index.html`、`ls -ld`、`getenforce` |
| 404 Not Found | 文件不在 root 下、location 匹配错、路径多了斜杠 | `ls /var/www/site`、access.log 里的实际请求路径 |
| 502 Bad Gateway | 后端没起、端口错、SELinux 禁止 Nginx 连网络 | `curl 127.0.0.1:8080`、`setsebool -P httpd_can_network_connect 1` |
| 504 Gateway Timeout | 后端太慢或卡死 | 后端日志、`ss -tnp` 看连接状态 |
| `nginx -t` 报 unknown directive | 配置写错位置（把 server 块写在 http 外面）或拼写错 | 报错行号上下文 |
| 改了配置没生效 | 文件没被 include、改的是别的 conf、reload 失败 | `nginx -T \| grep -n "server_name"` 看合并后的真实配置 |

## 四、五个坑（小白最常踩）

1. **不 `nginx -t` 就 reload**
   现象：reload 失败，站点还跑旧配置，你以为改生效了。
   原因：语法错误让新配置根本没加载。
   怎么避免：把 `nginx -t && systemctl reload nginx` 当成一个不可拆的动作。

2. **以为 `firewall-cmd` 放行就够了**
   现象：本机通、外面死活打不开。
   原因：云主机的安全组是独立一层，机器里看不到。
   怎么避免：云主机排"外部打不开"时，第一件事去控制台看安全组。

3. **把站点配置堆进 `nginx.conf`**
   现象：文件越改越乱，改 A 站点弄坏 B 站点。
   原因：没用 `conf.d` 分文件。
   怎么避免：一个站点一个 `.conf`，主配置只保留 include。

4. **`proxy_pass` 斜杠随手写**
   现象：后端收到 `/api/health` 却只认 `/health`，全 404。
   原因：末尾斜杠决定了路径是否被替换。
   怎么避免：写完用 `curl -v` 看实际请求路径，别凭感觉。

5. **SELinux 拦了却怪 Nginx**
   现象：权限看着都对，就是 403 / 502。
   原因：SELinux 默认不允许 Web 进程读任意目录、不允许主动外连。
   怎么避免：先 `getenforce`；临时验证可 `setenforce 0`，长期方案是 `semanage fcontext` 与 `setsebool -P httpd_can_network_connect 1`，别一关了之。

## 五、本章要点与练习

**要点**

- Nginx = 静态文件服务器 + 反向代理，master 管配置、worker 干活。
- 装：`dnf install nginx` → 放行防火墙 → `systemctl enable --now`，三步都要做，缺一步就是"外面打不开"。
- 站点配置写在 `conf.d/*.conf`，改完 `nginx -t` 再 `reload`。
- 反代四件套请求头（Host、X-Real-IP、X-Forwarded-For、X-Forwarded-Proto）要带齐，否则后端拿到的都是 127.0.0.1。
- 排错顺序：本机 curl → 监听 → 防火墙 → 权限/SELinux → 后端。

**练习（做完再进下一章）**

1. 用 IP 访问，把 `index.html` 换成你自己的内容，确认浏览器能看到。
2. 起一个 8080 的假后端，配 `/api/` 反代，用 `curl -H "Host: ..."` 验证返回。
3. 故意把 `root` 写成一个不存在的目录，观察 403/404，再从 `error.log` 里找出原因说明。
