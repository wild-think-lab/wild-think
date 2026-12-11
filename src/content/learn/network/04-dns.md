---
title: 第 4 章 · DNS：域名怎么变成 IP（手把手）
module: 熟练篇
summary: 从"能 ping 通 IP 却打不开域名"讲起，一步步用 dig 追完整条解析链路，配好 resolv.conf 与 systemd-resolved，再自建 dnsmasq 做内网解析，最后按现象定位六类 DNS 故障。
minutes: 105
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；**DNS 服务实现也不同**：Rocky 默认 `systemd-resolved` 或 `NetworkManager` 管理，Ubuntu 22.04 默认 `systemd-resolved`，老 CentOS 7 直接写 `/etc/resolv.conf`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| 机器 | 一台 Linux，有外网 | 能访问 8.8.8.8 或运营商 DNS |
| 工具 | `dig`、`host`、`nslookup` | 来自 `bind-utils` / `dnsutils` |
| 权限 | sudo | 改解析配置 |
| 域名 | 任意公网域名 | 本章用 `example.com` |

```bash
sudo dnf install -y bind-utils 2>/dev/null || sudo apt install -y dnsutils
dig -v
# 预期：DiG 9.x
```

**CentOS 7 特别注意**：`yum install bind-utils`，且它没有 `systemd-resolved`，`/etc/resolv.conf` 是 `NetworkManager` 生成的，手改会被覆盖。

## 一、先弄懂：DNS 是"分布式电话簿"

你输入 `www.example.com`，系统要做的事只有一件：**把这个名字换成 IP**。但这件事分了好几层：

```
浏览器/程序
   │ 1. 查本地缓存（浏览器、系统 nscd/systemd-resolved）
   │ 2. 查 /etc/hosts（优先级高于 DNS！）
   │ 3. 问 /etc/resolv.conf 里的 nameserver
   ▼
递归解析器（运营商/8.8.8.8/内网 DNS）
   │ 4. 从根 → .com → example.com 逐级问（迭代）
   ▼
权威 DNS（example.com 的 NS）
   └─ 返回 A 记录（IP）
```

### 关键概念

| 概念 | 含义 |
| --- | --- |
| 递归查询 | "你帮我查到底"，客户端→解析器 |
| 迭代查询 | "你告诉我下一步问谁"，解析器→各级权威 |
| A / AAAA | 域名→IPv4 / IPv6 |
| CNAME | 别名，指向另一个域名 |
| MX | 邮件服务器 |
| TXT | 文本记录（SPF、验证） |
| TTL | 缓存秒数，越小改得越快但查询越多 |

### 常见的四类记录长什么样

```bash
dig example.com A +short
# 预期：一串 IPv4，例如 93.184.216.34

dig example.com MX +short
# 预期：0 . 或邮件服务器记录（example.com 现在可能为空）

dig www.github.com CNAME +short
# 预期：github.com.（说明 www 是别名）
```

### 为什么"能 ping 通 IP，打不开域名"

因为域名解析失败，但网络本身通。这时**不要怀疑网络**，直接查 DNS：

```bash
ping -c1 1.1.1.1
# 预期：通 → 网络没问题

getent hosts example.com
# 预期：能返回 IP 则解析正常；空则解析有问题
```

**`getent hosts` 比 `ping` 更适合判断解析**：它走的是系统真实的解析顺序（hosts + DNS），而 `dig` 只问 DNS。

## 二、动手 A：用 dig 把链路走一遍

### 第 1 步：最短查询

```bash
dig example.com +short
# 预期：IP 或 CNAME 链
```

### 第 2 步：看完整应答（重点看四段）

```bash
dig example.com
# 预期输出结构：
# ;; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: xxxx
# ;; QUESTION SECTION:  ;example.com. IN A
# ;; ANSWER SECTION:    example.com. 3600 IN A 93.184.216.34
# ;; Query time: xx msec
# ;; SERVER: 127.0.0.53#53(127.0.0.53)
```

| 字段 | 看什么 |
| --- | --- |
| `status` | `NOERROR` 正常；`NXDOMAIN` 域名不存在；`SERVFAIL` 解析器故障 |
| `ANSWER SECTION` | 真正返回的记录与 TTL |
| `Query time` | 几十 ms 正常，上千 ms 说明解析器慢 |
| `SERVER` | **实际用的是哪个 DNS**，这一步最能暴露问题 |

**`SERVER: 127.0.0.53`** 说明本机走的是 `systemd-resolved` 的本地存根，真正的上游要看 `resolvectl status`。

### 第 3 步：指定 DNS 服务器对比

```bash
dig @8.8.8.8 example.com +short
dig @223.5.5.5 example.com +short
# 预期：两条都能返回 IP
```

**两边结果不同**：可能是 CDN 就近解析（正常），也可能是内网 DNS 有错误记录（要查）。

### 第 4 步：追踪整条委派链

```bash
dig +trace example.com
# 预期：从 . 根开始，一路 .com → example.com 的 NS，最后拿到 A 记录
```

**`+trace` 是排查"到底哪一级出错"的利器**：如果卡在某一级没有返回，就说明那一级的权威服务器有问题。

### 第 5 步：查反向解析

```bash
dig -x 8.8.8.8 +short
# 预期：dns.google.
```

## 三、动手 B：配置系统解析

### 第 1 步：看清现状

```bash
cat /etc/resolv.conf
# 预期：nameserver 127.0.0.53（systemd-resolved）或运营商 DNS

resolvectl status 2>/dev/null | head -20
# 预期：Ubuntu/Rocky 8+ 能看到当前链路、DNS 服务器、DNSSEC
```

**`/etc/resolv.conf` 是符号链接时**（指向 `/run/systemd/resolve/stub-resolv.conf`），说明被 `systemd-resolved` 接管，手改会被覆盖。

```bash
ls -l /etc/resolv.conf
# 预期：可能是 -> ../run/systemd/resolve/stub-resolv.conf
```

### 第 2 步：临时改（立即生效，重启失效）

```bash
sudo cp /etc/resolv.conf /etc/resolv.conf.bak
sudo tee /etc/resolv.conf >/dev/null <<'EOF'
nameserver 223.5.5.5
nameserver 8.8.8.8
options timeout:2 attempts:2
EOF

dig example.com +short
# 预期：能解析
```

| 选项 | 含义 |
| --- | --- |
| `nameserver` | 最多 3 个，按顺序尝试 |
| `options timeout:2` | 每次查询等 2 秒 |
| `options attempts:2` | 每个服务器试 2 次 |
| `search` | 短域名补全后缀 |

**不要写超过 3 个 nameserver**：多余的被忽略，还会让人误判。

### 第 3 步：永久改（按发行版选对地方）

**Ubuntu 22.04（systemd-resolved）：**

```bash
sudo mkdir -p /etc/systemd/resolved.conf.d
sudo tee /etc/systemd/resolved.conf.d/dns.conf >/dev/null <<'EOF'
[Resolve]
DNS=223.5.5.5 8.8.8.8
FallbackDNS=1.1.1.1
Domains=~.
EOF

sudo systemctl restart systemd-resolved
resolvectl status | grep -A3 "DNS Servers"
# 预期：显示 223.5.5.5 与 8.8.8.8
```

**Rocky 9 / Alma（NetworkManager）：**

```bash
sudo nmcli connection modify "$(nmcli -t -f NAME connection show | head -1)" \
  ipv4.dns "223.5.5.5 8.8.8.8" ipv4.ignore-auto-dns yes
sudo nmcli connection up "$(nmcli -t -f NAME connection show | head -1)"
cat /etc/resolv.conf
# 预期：nameserver 223.5.5.5
```

**CentOS 7（NetworkManager 托管）：** 在上面 `nmcli` 命令基础上，还要在 `/etc/NetworkManager/NetworkManager.conf` 的 `[main]` 段加 `dns=none`，否则会被覆盖。

### 第 4 步：`/etc/hosts` 的优先级

```bash
sudo tee -a /etc/hosts >/dev/null <<'EOF'
10.9.9.9 demo.internal
EOF

getent hosts demo.internal
# 预期：10.9.9.9 demo.internal

ping -c1 demo.internal
# 预期：解析到 10.9.9.9（即使 DNS 里没有这个域名）
```

**hosts 优先级高于 DNS**（除非 `/etc/nsswitch.conf` 改了顺序）：

```bash
grep '^hosts' /etc/nsswitch.conf
# 预期：hosts: files dns ...
```

`files` 在 `dns` 前面，就是"先查 hosts 再查 DNS"。

## 四、动手 C：自建内网解析（dnsmasq）

### 第 1 步：装并配

```bash
sudo dnf install -y dnsmasq 2>/dev/null || sudo apt install -y dnsmasq

sudo tee /etc/dnsmasq.d/lab.conf >/dev/null <<'EOF'
# 监听所有网卡，供内网其它机器使用
listen-address=0.0.0.0
port=53
# 不做上游转发时也要能解析公网：指定上游
server=223.5.5.5
server=8.8.8.8
# 内网静态记录
address=/db.lab.internal/192.168.56.50
address=/web.lab.internal/192.168.56.51
# 通配：所有 *.lab.internal 都指到同一台
address=/lab.internal/192.168.56.50
# 缓存条数与日志
cache-size=1000
log-queries
EOF
```

**Ubuntu 上 53 端口常被 `systemd-resolved` 占用**，必须先让位：

```bash
sudo ss -lntup | grep :53
# 若看到 systemd-resolve，执行：
sudo sed -i 's/^#DNSStubListener=yes/DNSStubListener=no/' /etc/systemd/resolved.conf
sudo systemctl restart systemd-resolved
```

### 第 2 步：启动并验证

```bash
sudo systemctl enable --now dnsmasq
sudo systemctl status dnsmasq --no-pager | head -3
# 预期：active (running)

dig @127.0.0.1 db.lab.internal +short
# 预期：192.168.56.50

dig @127.0.0.1 example.com +short
# 预期：公网域名也能解析（走上游）
```

**`dig @127.0.0.1` 不通**：看 `journalctl -u dnsmasq -n 30`，常见是 53 端口被占或配置语法错。

### 第 3 步：放行端口（内网其它机器用）

```bash
# Rocky / Alma
sudo firewall-cmd --add-service=dns --permanent && sudo firewall-cmd --reload
# Ubuntu / Debian
sudo ufw allow 53/tcp && sudo ufw allow 53/udp

# 在另一台机器验证
dig @192.168.56.50 web.lab.internal +short
# 预期：192.168.56.51
```

### 第 4 步：给内网机改 DNS 指过来

```bash
# 目标机（Ubuntu）
sudo sed -i 's/^nameserver.*/nameserver 192.168.56.50/' /etc/resolv.conf
getent hosts db.lab.internal
# 预期：192.168.56.50 db.lab.internal
```

**要持久化**：Ubuntu 改 `resolved.conf.d/dns.conf` 的 `DNS=192.168.56.50`；Rocky 用 `nmcli`。

## 五、动手 D：六类 DNS 故障按现象定位

### 第 1 步：域名不存在

```bash
dig nope-not-exist-12345.com
# 预期：status: NXDOMAIN
```

处置：拼写错误或域名未注册。**NXDOMAIN 不是网络问题**。

### 第 2 步：解析器故障

```bash
dig @192.0.2.1 example.com +time=2 +tries=1
# 预期：;; connection timed out; no servers could be reached
```

处置：换可用 DNS。生产要监控"DNS 可用性"，因为它挂了所有服务都挂。

### 第 3 步：能解析但连不上

```bash
dig example.com +short
# 有 IP
curl -sv --max-time 5 http://example.com 2>&1 | head -5
# 预期：卡在 Trying <IP>... 说明是网络/端口问题，不是 DNS
```

**判断口诀**：`dig` 有结果 = DNS 没问题，问题在连接层。

### 第 4 步：解析到错误 IP（DNS 污染/内网错误记录）

```bash
dig @223.5.5.5 example.com +short
dig @8.8.8.8 example.com +short
# 两个结果差异很大且都不可用 → 对比多个上游确认
```

### 第 5 步：解析慢

```bash
time dig example.com +short
# 预期：real < 0.1s 正常

cat /etc/resolv.conf | grep -c nameserver
# 预期：≤3；多于 3 个或写了不可达的 DNS 会拖慢每次解析
```

**首个 nameserver 不可达时**，每次解析都要等 `timeout` 秒才切下一个——这是"网页打开慢半拍"的常见原因。

### 第 6 步：容器里的 DNS

```bash
docker run --rm alpine cat /etc/resolv.conf
# 预期：nameserver 127.0.0.11（Docker 内置 DNS）

docker run --rm alpine nslookup example.com 2>/dev/null | head -3
# 预期：能解析
```

**容器里解析失败**：宿主 DNS 有问题，或 `docker run --dns 8.8.8.8` 显式指定。k8s 里则看 CoreDNS。

```bash
# k8s 集群内排查
kubectl run dnstest --rm -it --image=busybox:1.36 --restart=Never -- \
  nslookup kubernetes.default
# 预期：返回 ClusterIP
```

## 六、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `NXDOMAIN` | 域名不存在/拼错 | 换域名试，确认非网络问题 |
| `SERVFAIL` | 解析器故障或权威异常 | `dig @8.8.8.8` 对比 |
| `connection timed out` | 该 DNS 不可达 | 换 nameserver |
| 能 `dig` 不能 `curl` | 连接层问题 | `curl -v` 看卡在哪 |
| 解析结果和预期不同 | hosts 覆盖 / CDN / 污染 | `getent hosts`、多上游对比 |
| 解析很慢 | 首个 nameserver 不可达 | `resolv.conf` 顺序与 timeout |
| 容器内解析失败 | 宿主 DNS / daemon 配置 | `--dns` 显式指定 |
| 改了配置不生效 | 被 NetworkManager/resolved 覆盖 | `ls -l /etc/resolv.conf` |

## 七、五个坑

1. **手改 `/etc/resolv.conf` 后重启就没了**
   现象：改完能用，第二天又坏了。
   怎么避免：Ubuntu 改 `resolved.conf.d/`，Rocky 用 `nmcli`。

2. **nameserver 写四五个**
   现象：解析慢，且以为配了冗余。
   怎么避免：最多 3 个，优先可达的。

3. **怀疑网络却不查 DNS**
   现象：排查半天防火墙，其实是解析失败。
   怎么避免：先 `getent hosts`，再 `ping IP`。

4. **`dig` 正常就认为系统解析正常**
   现象：`dig` 走 DNS，系统还查 hosts 与 nsswitch。
   怎么避免：用 `getent hosts` 验证系统真实行为。

5. **内网 DNS 与 systemd-resolved 抢 53 端口**
   现象：dnsmasq 起不来。
   怎么避免：关 `DNSStubListener`，或让 dnsmasq 监听其它端口再转发。

## 八、本章要点与练习

**要点**

- 解析顺序：缓存 → hosts → DNS，hosts 优先；
- `dig` 看 `status/ANSWER/SERVER` 三段就能定位大半问题；
- `+trace` 追委派链，`@server` 对比上游；
- 永久配置按发行版走：resolved（Ubuntu）/ nmcli（Rocky）/ `dns=none`（CentOS 7）；
- dnsmasq 做内网解析，注意 53 端口冲突与防火墙。

**练习**

1. 用 `dig +trace` 记录 example.com 的完整解析路径，标出每一级返回的 NS。
2. 把 DNS 改成 223.5.5.5 并验证；再改回原值，说明持久化配置改在哪。
3. 在 `/etc/hosts` 加一条记录，用 `getent hosts` 验证优先级高于 DNS。
4. 用 dnsmasq 为 `lab.internal` 提供解析，在另一台机器上验证。
5. 构造"首个 nameserver 不可达"的场景，测量解析耗时差异。
