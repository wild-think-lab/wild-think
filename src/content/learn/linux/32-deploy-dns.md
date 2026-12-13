---
title: 第 32 章 · DNS 服务：自建一个能解析的域名服务器（手把手，BIND 与 dnsmasq 两条路）
module: 进阶篇
summary: 讲清递归与权威、正反向解析、SOA/TTL 各字段，再一步一步装 BIND、写 zone、起服务、用 dig 验证；最后用 dnsmasq 做一个 5 分钟的轻量对照。四发行版配置路径不同，逐个给出来。
minutes: 90
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker**：本章直接装在系统上，用 systemd 管服务；没有域名也能做，用 `.lan` 这种内网域名练。
> **本章假设**：这台服务器 IP 是 `10.10.0.10`，要解析的域名是 `watcher.lan`。换成你自己的 IP 与域名即可。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky/Alma/CentOS 8+） | `sudo dnf install -y bind bind-utils` | 推荐 |
| yum（CentOS 7） | `sudo yum install -y bind bind-utils` | 已 EOL，源要换 vault |
| apt（Ubuntu/Debian） | `sudo apt update && sudo apt install -y bind9 bind9-utils bind9-dnsutils` | 推荐 |
| 轻量替代 | `sudo dnf install -y dnsmasq` / `sudo apt install -y dnsmasq` | 只做内网转发+几条记录 |

### 四发行版差异（这一章差异很大，必须看）

| 项目 | CentOS 7 | Rocky 9 / CentOS 8+ | Ubuntu / Debian |
| --- | --- | --- | --- |
| 包名 | `bind` | `bind` | `bind9` |
| 主配置 | `/etc/named.conf` | `/etc/named.conf` | `/etc/bind/named.conf` + `named.conf.local` |
| 区域文件目录 | `/var/named/` | `/var/named/` | `/etc/bind/` |
| 服务名 | `named` | `named` | `named`（`bind9` 是兼容别名） |
| SELinux | 开启，要管上下文 | 开启 | 无（AppArmor 有 profile） |
| 防火墙 | `firewall-cmd --add-service=dns` | 同左 | `ufw allow 53` 或 `nft` |

> **EOL 坑**：CentOS 7 的 BIND 是 9.11，`named-checkconf -z` 与 9.18 行为有差别（9.18 默认开启 `qname-minimization`），老教程里的 `dnssec-enable`、`dnssec-validation` 写法在 9.18 会报错或被忽略。Ubuntu 22.04 是 9.18，配置写在 `named.conf.local` 里更稳妥。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一台 Linux | 能 `sudo`、能改防火墙 |
| 一个内网域名 | 本章用 `watcher.lan` |
| 客户端 | 同网段另一台机器或本机 |

```bash
ip -br a | grep -v "^lo"; named -v 2>/dev/null || echo "还没装 BIND"
# 预期：看到你的网卡与 IP（本章示例 10.10.0.10）
```

## 一、先弄懂：DNS 干的是"名字换地址"

### 两种角色，别混

| 角色 | 干什么 | 例子 |
| --- | --- | --- |
| 递归解析器 | 替客户端一路问到答案 | 8.8.8.8、公司出口 DNS、dnsmasq |
| 权威服务器 | 对自己管的域名给确定答案 | 你本章要建的 BIND |

> 一台 BIND 可以两种都干，但**生产上建议分开**：权威只答自己的域，递归只服务内网。

### 一次解析走的路

```text
客户端 → 递归解析器（缓存） → 根 → .lan？(不存在，只有 . 和顶级域)
内网域名 watcher.lan 不走公网：递归器直接问你的权威，或在权威上配转发
```

### 区域文件里那些字段

| 字段 | 含义 | 写错会怎样 |
| --- | --- | --- |
| `SOA` | 谁是主服务器、管理员邮箱、序列号 | 序列号不涨 → 从库不同步 |
| `NS` | 这个域由哪些服务器负责 | 缺了 → 解析被判"无权威" |
| `A` | 名字 → IPv4 | 手写错 → NXDOMAIN |
| `PTR` | IP → 名字（反向） | 反向区漏配 → 日志里都是 IP |
| `TTL` | 缓存多久 | 太长 → 改完半天不生效 |

> 序列号（Serial）只在"改了 zone 文件"时才需要加一，格式常用 `YYYYMMDDNN`。

## 二、动手 A：用 BIND 建一个权威区

### 第 1 步：装包并确认版本

```bash
# Rocky / CentOS
sudo dnf install -y bind bind-utils || sudo yum install -y bind bind-utils
# Ubuntu / Debian
# sudo apt update && sudo apt install -y bind9 bind9-utils bind9-dnsutils
named -v
# 预期：BIND 9.11.x（CentOS 7）或 9.16/9.18（Rocky、Ubuntu）
```

### 第 2 步：写主配置（按你的发行版选一段）

```bash
# ---- Rocky / CentOS：追加到 /etc/named.conf 末尾 ----
sudo tee -a /etc/named.conf >/dev/null <<'CONF'

zone "watcher.lan" IN {
    type master;
    file "/var/named/db.watcher.lan";
    allow-update { none; };
};
zone "0.10.10.in-addr.arpa" IN {
    type master;
    file "/var/named/db.10.10.0";
    allow-update { none; };
};
CONF

# ---- Ubuntu / Debian：写到 /etc/bind/named.conf.local ----
# sudo tee -a /etc/bind/named.conf.local >/dev/null <<'CONF'
# zone "watcher.lan" { type master; file "/etc/bind/db.watcher.lan"; };
# zone "0.10.10.in-addr.arpa" { type master; file "/etc/bind/db.10.10.0"; };
# CONF
echo ok
# 预期：ok
```

| 你写的 | 含义 |
| --- | --- |
| `zone "watcher.lan"` | 正向区：名字 → IP |
| `zone "0.10.10.in-addr.arpa"` | 反向区：`10.10.0.x` 的 IP → 名字（网段倒着写） |
| `allow-update { none; }` | 禁止动态更新，静态文件管理 |

### 第 3 步：写正向区文件

```bash
sudo tee /var/named/db.watcher.lan >/dev/null <<'ZONE'
$TTL 600
@   IN  SOA ns.watcher.lan. admin.watcher.lan. (
        2026121301 ; serial 改一次加一
        3600       ; refresh
        900        ; retry
        604800     ; expire
        600 )      ; minimum
    IN  NS  ns.watcher.lan.
ns      IN  A   10.10.0.10
www     IN  A   10.10.0.10
db      IN  A   10.10.0.21
@       IN  MX  10 mail.watcher.lan.
mail    IN  A   10.10.0.25
ZONE
sudo chown root:named /var/named/db.watcher.lan
sudo chmod 640 /var/named/db.watcher.lan
# Ubuntu 用：sudo chown root:bind /etc/bind/db.watcher.lan
# 预期：无输出即成功
```

### 第 4 步：写反向区文件

```bash
sudo tee /var/named/db.10.10.0 >/dev/null <<'ZONE'
$TTL 600
@   IN  SOA ns.watcher.lan. admin.watcher.lan. (
        2026121301 3600 900 604800 600 )
    IN  NS  ns.watcher.lan.
10  IN  PTR ns.watcher.lan.
10  IN  PTR www.watcher.lan.
21  IN  PTR db.watcher.lan.
ZONE
sudo chown root:named /var/named/db.10.10.0; sudo chmod 640 /var/named/db.10.10.0
# 预期：无输出
```

### 第 5 步：先查配置语法，再启动

```bash
sudo named-checkconf && echo "conf ok"
sudo named-checkzone watcher.lan /var/named/db.watcher.lan
sudo named-checkzone 0.10.10.in-addr.arpa /var/named/db.10.10.0
# 预期：conf ok；zone watcher.lan/IN: loaded serial 2026121301
```

> **先 check 再起服务**：配置语法错时 `systemctl start named` 只给一句 `failed`，看不出哪一行错，check 命令会直接指到行号。

### 第 6 步：启动、放行、验证

```bash
sudo systemctl enable --now named
sudo systemctl status named --no-pager | head -5
# Rocky/CentOS 放行：
sudo firewall-cmd --add-service=dns --permanent && sudo firewall-cmd --reload
# Ubuntu：sudo ufw allow 53/tcp && sudo ufw allow 53/udp
dig @127.0.0.1 www.watcher.lan +short
dig @127.0.0.1 -x 10.10.0.21 +short
# 预期：10.10.0.10 ；db.watcher.lan.
```

## 三、动手 B：让客户端用上它

### 第 1 步：临时指定（先验证再改配置）

```bash
dig @10.10.0.10 www.watcher.lan +short
# 预期：10.10.0.10（从别的机器测，能通说明防火墙与监听没问题）
```

### 第 2 步：改客户端 DNS（三种做法，挑一种）

| 客户端 | 做法 | 注意 |
| --- | --- | --- |
| 临时 | `echo 'nameserver 10.10.0.10' \| sudo tee /etc/resolv.conf` | 重启网络会被覆盖 |
| RHEL 系持久 | `nmcli con mod eth0 ipv4.dns 10.10.0.10` + `nmcli con up eth0` | CentOS 7/8、Rocky 通用 |
| Ubuntu（netplan） | 改 `/etc/netplan/*.yaml` 的 `nameservers.addresses` 后 `netplan apply` | 22.04 起默认 systemd-resolved |
| systemd-resolved | `resolvectl dns eth0 10.10.0.10` | `resolvectl status` 验证 |

```bash
resolvectl status 2>/dev/null | head -5 || cat /etc/resolv.conf
# 预期：能看到当前 DNS 服务器
```

### 第 3 步：验证"真的从你这里解析"

```bash
dig www.watcher.lan | grep -E "SERVER|ANSWER SECTION" -A1
# 预期：SERVER: 10.10.0.10#53，ANSWER SECTION 里有 10.10.0.10
```

## 四、动手 C：dnsmasq 轻量方案（5 分钟对照）

### 第 1 步：装并写 3 行配置

```bash
# Rocky: sudo dnf install -y dnsmasq ；Ubuntu: sudo apt install -y dnsmasq
sudo tee /etc/dnsmasq.d/watcher.conf >/dev/null <<'CONF'
domain-needed
bogus-priv
server=223.5.5.5
address=/www.watcher.lan/10.10.0.10
address=/db.watcher.lan/10.10.0.21
CONF
sudo systemctl enable --now dnsmasq
# 预期：无输出；若 53 端口被 named 占用，先 systemctl stop named
```

### 第 2 步：对比两者

```bash
dig @127.0.0.1 www.watcher.lan +short
# 预期：10.10.0.10
```

| 对比项 | BIND | dnsmasq |
| --- | --- | --- |
| 配置复杂度 | 高（zone 文件） | 低（一行一条） |
| 适用场景 | 权威域名、要给外部提供解析 | 内网小规模、缓存转发 |
| 反向解析 | 要自己写 PTR 区 | 不擅长 |
| 建议 | 正式域名用它 | 实验/小内网用它 |

### 第 3 步：看查询日志（排障必备）

```bash
sudo rndc querylog on 2>/dev/null || sudo kill -USR1 $(pidof named)
sudo tail -5 /var/log/messages 2>/dev/null || sudo journalctl -u named -n 10 --no-pager
# 预期：能看到 query: www.watcher.lan IN A + ...
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `connection timed out; no servers could be reached` | 没监听/防火墙挡 | `ss -lunp \| grep 53`、`firewall-cmd --list-all` |
| `SERVFAIL` | zone 文件语法错或权限不对 | `named-checkzone`、文件属主 |
| `NXDOMAIN` | 记录没写或域名拼错 | zone 文件里有没有这条 |
| 改了记录不生效 | TTL 未过或序列号没加 | `dig +noall +answer` 的 TTL、SOA serial |
| 反向解析失败 | 反向区网段写错 | `0.10.10.in-addr.arpa` 是否与 IP 对应 |
| 只有本机能解析 | 监听在 127.0.0.1 | `listen-on` 配置 |
| 启动即失败 | 端口被占（dnsmasq/systemd-resolved） | `ss -lunp \| grep :53` |

## 六、五个坑

1. **先起服务再 check 配置**
   现象：只看到 `Job for named.service failed`。
   怎么避免：`named-checkconf` + `named-checkzone` 先过一遍。

2. **zone 文件属主/权限不对**
   现象：SERVFAIL，日志里 `permission denied`。
   怎么避免：RHEL 系 `root:named 640`，Debian 系 `root:bind 640`。

3. **改了记录忘了加序列号**
   现象：客户端一直是旧 IP。
   怎么避免：每次改 zone 都把 serial 加一（用日期+序号）。

4. **反向区网段写反了顺序**
   现象：`dig -x` 查不到。
   怎么避免：`10.10.0.0/24` → `0.10.10.in-addr.arpa`，倒着写。

5. **systemd-resolved 与 BIND 抢 53 端口**
   现象：Ubuntu 上 named 起不来。
   怎么避免：`sudo ss -lunp | grep :53` 看谁占着，必要时 `systemctl disable --now systemd-resolved`。

## 七、本章要点与练习

**要点**

- 权威与递归是两种角色，内网自建通常是权威 + 转发；
- 正向区管"名字→IP"，反向区管"IP→名字"，网段要倒写；
- 改 zone 必加 serial，否则不生效；
- 四发行版的配置路径不同：RHEL 系 `/etc/named.conf` + `/var/named`，Debian 系 `/etc/bind` + `named.conf.local`；
- 小内网用 dnsmasq 更省事，正式域名用 BIND。

**练习**

1. 建 `watcher.lan` 正向区，加 `www`、`db`、`mail` 三条 A 记录，用 `dig` 验证。
2. 建反向区，让 `dig -x 10.10.0.21` 返回 `db.watcher.lan.`。
3. 把 `www` 的 IP 改掉并加 serial，观察多久生效（改 TTL 对比）。
4. 在另一台机器上把 DNS 指过来，用 `dig` 与 `curl` 各验证一次。
5. 用 dnsmasq 实现同样两条记录，比较配置行数。
