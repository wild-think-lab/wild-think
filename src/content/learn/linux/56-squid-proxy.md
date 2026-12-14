---
title: 第 56 章 · Squid 代理与缓存：正向代理、ACL 与访问审计（手把手）
module: 进阶篇
summary: 先讲清正向代理、反向代理与透明代理的区别，再一步一步装 Squid、只放行内网特定网段、用 curl -x 验证、加 Basic 认证，然后开磁盘缓存、用 squidclient 看命中率，最后配黑名单与限速，并把 access.log 变成可审计的证据。
minutes: 100
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker**：Squid 是系统包；本章一台机器就能完成全部验证。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky / Alma / CentOS 8+） | `sudo dnf install -y squid httpd-tools` | 推荐 |
| yum（CentOS 7） | `sudo yum install -y squid httpd-tools` | 已 EOL，源要换 vault |
| apt（Ubuntu / Debian） | `sudo apt update && sudo apt install -y squid apache2-utils` | 推荐 |
| 只做客户端 | 不需要装，浏览器/curl 配代理即可 | — |

```bash
squid -v 2>/dev/null | head -2; ss -lntp | grep ':3128' || echo "3128 空闲"
# 预期：打印 Squid 版本与编译参数；端口空闲
```

### 四发行版差异

| 项目 | CentOS 7 | Rocky 9 / CentOS 8+ | Ubuntu / Debian |
| --- | --- | --- | --- |
| 配置 | `/etc/squid/squid.conf` | 同左 | 同左 |
| 服务 | `squid` | `squid` | `squid` |
| 缓存目录 | `/var/spool/squid` | 同左 | `/var/spool/squid` |
| 日志 | `/var/log/squid/access.log` | 同左 | 同左 |
| 认证助手 | `basic_ncsa_auth` | 同左 | `basic_ncsa_auth` |
| SELinux | `squid_port_t`、缓存目录标签 | 同左 | AppArmor |
| 防火墙 | `--add-port=3128/tcp` | 同左 | `ufw allow 3128/tcp` |

> **EOL 坑**：CentOS 7 的 Squid 3.5 与 4.x/5.x 在 `ssl_bump`、`cache_dir` 语法上有差异，网上 4.x 的 `tls_outgoing_options` 在 3.5 上不认。它的默认 `http_access deny all` 会让人误以为"服务没起来"，其实是策略拒了。Ubuntu 的 Squid 默认只监听 `::1`（IPv6 本地），从别的机器访问会连不上，要把 `http_port 3128` 改成 `http_port 0.0.0.0:3128` 或指定网卡地址。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一台 Linux | 能 `sudo`，内网地址假设 `10.60.0.1` |
| 一个测试网段 | `10.60.0.0/24` |
| 客户端 | 本机 `curl -x` |

```bash
ip -4 -o addr show | awk '{print $2,$4}' | head -4
curl -s -o /dev/null -w 'direct=%{http_code}\n' --max-time 5 http://example.com/
# 预期：打印地址；直连是否可用（不可用也能做本章，代理验证改用本机 HTTP 服务）
```

## 一、先弄懂：三种"代理"不是一回事

| 类型 | 谁配置代理 | 典型用途 | Squid 配法 |
| --- | --- | --- | --- |
| 正向代理 | 客户端（浏览器/系统） | 内网统一出口、审计、缓存 | `http_port 3128` + ACL |
| 反向代理 | 服务端 | 加速站点、隐藏后端 | `http_port 80 accel vhost` |
| 透明代理 | 网关（用户无感） | 强制审计 | `intercept` + 策略路由（不推荐新手） |

本章做**正向代理**：客户端显式配置，最可控、最容易审计。

### ACL 是 Squid 的核心

```text
acl 名字 类型 值…
http_access allow/deny 名字
规则从上到下匹配，第一条命中就决定；最后默认 deny all
```

常见类型：`src`（源 IP）、`dst`（目标 IP）、`dstdomain`（目标域名）、`port`、`time`、`url_regex`、`proto`。

### 缓存怎么算命中

| 指标 | 含义 |
| --- | --- |
| `TCP_HIT` | 缓存直接命中 |
| `TCP_MISS` | 未命中，回源 |
| `TCP_REFRESH_UNMODIFIED` | 回源校验但内容没变 |
| `Hit Ratio` | `squidclient mgr:info` 里的请求命中率 |

## 二、动手 A：只给内网用的正向代理

### 第 1 步：备份并写最小策略

```bash
sudo cp -a /etc/squid/squid.conf /etc/squid/squid.conf.bak.$(date +%F)
sudo tee /etc/squid/squid.conf >/dev/null <<'EOF'
http_port 3128
visible_hostname watcher-proxy
coredump_dir /var/spool/squid

acl localnet src 10.60.0.0/24
acl localnet src 127.0.0.1/32
acl SSL_ports port 443
acl Safe_ports port 80 443 8080
acl CONNECT method CONNECT

http_access deny !Safe_ports
http_access deny CONNECT !SSL_ports
http_access allow localnet
http_access deny all

access_log /var/log/squid/access.log squid
cache_log /var/log/squid/cache.log
EOF
sudo squid -k parse 2>&1 | tail -3
# 预期：Configuration file parse 完成，无 error
```

`http_access deny all` 必须在最后：Squid 的顺序是"先匹配先生效"，写反了等于全禁。

### 第 2 步：起服务并验证监听

```bash
sudo systemctl enable --now squid
systemctl is-active squid; sudo ss -lntp | grep 3128
sudo tail -3 /var/log/squid/cache.log
# 预期：active；3128 监听；cache.log 无 fatal
```

### 第 3 步：客户端显式走代理

```bash
curl -s -o /dev/null -w 'via-proxy=%{http_code}\n' -x http://127.0.0.1:3128 --max-time 10 http://example.com/
sudo tail -2 /var/log/squid/access.log
# 预期：via-proxy=200；access.log 出现 TCP_MISS/200 的记录（含源 IP、目标、耗时）
```

### 第 4 步：验证"不在白名单就拒"

```bash
# 从非 localnet 地址测试会被拒；本机可用伪造源的方式验证策略文本：
sudo grep -n 'http_access' /etc/squid/squid.conf
curl -s -o /dev/null -w 'blocked-port=%{http_code}\n' -x http://127.0.0.1:3128 --max-time 8 http://example.com:25/ 2>/dev/null
sudo tail -1 /var/log/squid/access.log
# 预期：非 Safe_ports 的请求被拒（日志 TCP_DENIED/403）
```

### 第 5 步：加 Basic 认证

```bash
sudo htpasswd -cb /etc/squid/passwd mizuno 'Watcher#2026'
sudo tee -a /etc/squid/squid.conf >/dev/null <<'EOF'

auth_param basic program /usr/lib64/squid/basic_ncsa_auth /etc/squid/passwd
auth_param basic realm Watcher Proxy
acl authenticated proxy_auth REQUIRED
http_access allow authenticated
EOF
# Debian 路径为 /usr/lib/squid/basic_ncsa_auth，用 find 确认
sudo squid -k parse 2>&1 | tail -2 && sudo systemctl reload squid
curl -s -o /dev/null -w 'no-auth=%{http_code}\n' -x http://127.0.0.1:3128 http://example.com/
curl -s -o /dev/null -w 'with-auth=%{http_code}\n' -x http://mizuno:'Watcher#2026'@127.0.0.1:3128 http://example.com/
# 预期：no-auth=407（需要代理认证），with-auth=200
```

## 三、动手 B：缓存、黑名单与审计

### 第 6 步：开磁盘缓存

```bash
sudo mkdir -p /var/spool/squid
sudo chown -R squid:squid /var/spool/squid 2>/dev/null || sudo chown -R proxy:proxy /var/spool/squid
sudo sed -i '/^coredump_dir/i cache_dir ufs /var/spool/squid 2048 16 256\ncache_mem 128 MB\nmaximum_object_size 16 MB' /etc/squid/squid.conf
sudo squid -z 2>&1 | tail -2
sudo systemctl restart squid && sudo ss -lntp | grep 3128
# 预期：缓存目录初始化成功（squid -z 建 swap 目录）；服务重启后正常监听
```

### 第 7 步：看命中率

```bash
for i in 1 2 3; do curl -s -o /dev/null -x http://127.0.0.1:3128 http://example.com/; done
sudo grep -c 'TCP_HIT' /var/log/squid/access.log 2>/dev/null || echo 0
squidclient -h 127.0.0.1 mgr:info 2>/dev/null | grep -E 'Request Hit Ratios|Byte Hit Ratios' | head -3
# 预期：第二次起出现 TCP_HIT；mgr:info 显示命中率百分比
```

### 第 8 步：域名黑名单

```bash
sudo tee /etc/squid/block.list >/dev/null <<'EOF'
.example.org
ads.example.net
EOF
sudo tee -a /etc/squid/squid.conf >/dev/null <<'EOF'

acl blocked_domains dstdomain "/etc/squid/block.list"
http_access deny blocked_domains
EOF
sudo systemctl reload squid
curl -s -o /dev/null -w 'blocked=%{http_code}\n' -x http://127.0.0.1:3128 --max-time 8 http://example.org/ 2>/dev/null
# 预期：blocked=403；access.log 记录 TCP_DENIED
```

注意 `http_access deny blocked_domains` 要写在 `allow` 之前才生效（先匹配先生效）。

### 第 9 步：限速与并发限制

```bash
sudo tee -a /etc/squid/squid.conf >/dev/null <<'EOF'

delay_pools 1
delay_class 1 1
delay_parameters 1 125000/125000
delay_access 1 allow localnet
EOF
sudo squid -k parse 2>&1 | tail -2 && sudo systemctl reload squid
# 预期：解析通过；本地网段下载被限制在约 1Mbit/s（125000 字节/秒）
```

### 第 10 步：把日志变成审计证据

```bash
sudo awk '{print $3, $7, $4}' /var/log/squid/access.log | tail -8
sudo awk '{print $3}' /var/log/squid/access.log | sort | uniq -c | sort -rn | head -5
ls /etc/logrotate.d/ | grep squid
# 预期：能看到"时间 客户端IP 目标URL 状态码"；按 IP 统计访问量；logrotate 已有 squid 规则
```

## 四、判据表（做完逐条对）

| 判据 | 命令 | 通过标准 |
| --- | --- | --- |
| 配置合法 | `squid -k parse` | 无 error |
| 服务在跑 | `systemctl is-active squid` | active |
| 端口监听 | `ss -lntp \| grep 3128` | 有监听 |
| 代理可用 | `curl -x` | 200 |
| 未授权被拒 | 无凭据 curl -x | 407 |
| 认证可用 | `-x 用户:密码@` | 200 |
| 缓存命中 | access.log `TCP_HIT` | 有记录 |
| 黑名单生效 | 访问黑名单域 | 403 |
| 日志可审计 | access.log | 含 IP/URL/状态 |

## 五、五个坑（现象 → 原因 → 处置）

1. **客户端报 `Connection refused` 或 `403`，配置看着没问题**
   现象：起服务成功但连不上/全拒。
   原因：`http_port` 只监听 `::1`（Ubuntu 默认）；或 `http_access deny all` 在 allow 之前。
   处置：`http_port 0.0.0.0:3128`；用 `squid -k parse` 之外再 `grep -n http_access` 核对顺序。

2. **HTTPS 站点走代理失败**
   现象：HTTP 正常，HTTPS 超时或 403。
   原因：缺 `acl SSL_ports port 443` 与 `http_access allow CONNECT SSL_ports`，CONNECT 被默认拒。
   处置：显式放行 CONNECT 到 443；**不要**为了省事 `allow CONNECT` 到所有端口。

3. **缓存不命中，每次都回源**
   现象：`access.log` 全是 `TCP_MISS`。
   原因：目标返回 `Cache-Control: no-store`、URL 带随机参数、或 `cache_dir` 未初始化。
   处置：`squid -z` 初始化；确认 `cache_dir` 行有效；用 `squidclient mgr:info` 看缓存是否启用。

4. **磁盘被缓存吃满**
   现象：`/var/spool/squid` 撑爆根分区。
   原因：`cache_dir` 容量给太大，或没做清理策略。
   处置：把 `cache_dir` 放到独立分区；控制 `cache_dir ufs 目录 大小`；`cache_swap_low/high` 调回收水位。

5. **SELinux 下服务起不来或缓存目录不可写**
   现象：`cache.log` 报 permission denied，目录权限却是 squid:squid。
   原因：标签不是 `squid_cache_t`；或端口不在 `squid_port_t`。
   处置：`semanage fcontext -a -t squid_cache_t "/cache/squid(/.*)?" && restorecon -Rv /cache/squid`；改端口则 `semanage port -a -t squid_port_t -p tcp 3129`。

## 六、本章要点与练习

要点：

- 正向代理由客户端显式配置；反向代理由服务端配置；透明代理靠网关拦截。
- ACL + `http_access` 顺序决定一切，`deny all` 必须最后。
- Basic 认证靠外部助手（`basic_ncsa_auth`），401 vs 407 别搞混。
- 缓存命中看 `TCP_HIT`，容量与回收要提前规划。

练习：

1. 用 `url_regex` 加一条"禁止下载 .exe/.zip"的规则并验证。
2. 配 `time` ACL，只允许工作时间访问某类站点。
3. 把 Squid 改成反向代理（`http_port 80 accel vhost`），代理本机 Nginx 并对比直连。
4. 用 access.log 做一份"内网 Top 10 访问目标"报表，说明如何据此做容量规划。
