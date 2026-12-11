---
title: 第 18 章 · 内网基础服务：BIND 做 DNS、dnsmasq 发地址（手把手）
module: 熟练篇
summary: 一步一步用 BIND 搭内网域名解析、用 dnsmasq 发 DHCP，客户端改 DNS 后逐项验证；附 SERVFAIL/NXDOMAIN/超时的判断顺序。
minutes: 75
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

## 一、先弄懂：内网为什么需要自己的 DNS 和 DHCP

**DNS 是电话簿**：把 `gitlab.lab.local` 翻成 `10.0.0.20`。没有它，你就得让每个人记住 IP；IP 一变，所有配置全崩。

**DHCP 是前台发房卡**：新机器插上网线，自动拿到 IP、网关、DNS。手工配 50 台机器，早晚会撞 IP。

**NTP 是对表**：所有机器时间一致，日志才能对齐、证书才不会"尚未生效"。对时细节在第 30 章，本章只讲它和 DNS/DHCP 怎么串起来。

**一条链路要记住**：

```text
新机器插网线 → DHCP 发 IP + 网关 + DNS 地址 → 机器用这个 DNS 解析内网域名 → 各服务用 NTP 对齐时间
```

任何一环错，表现都像"网络坏了"，所以排障要按链路顺序查，不能一上来就怀疑网线。

**BIND 的三个文件**（记住这三个就够用）：

| 文件 | 作用 |
| --- | --- |
| `/etc/named.conf` | 总配置：监听、允许查询的网段、转发器、zone 声明 |
| `/var/named/lab.local.zone` | 正向区文件：域名 → IP |
| `/var/named/10.0.0.zone` | 反向区文件：IP → 域名（可选但建议） |

## 二、动手 A：BIND 搭内网 DNS

### 第 1 步：装包并确认服务名

```bash
dnf install -y bind bind-utils
rpm -q bind
# 预期：bind-9.x.x
systemctl enable --now named
systemctl status named --no-pager | head -5
# 预期：active (running)
```

服务名是 `named` 不是 `bind`，这是新手第一个卡点。

### 第 2 步：先备份再改主配置

```bash
cp /etc/named.conf /etc/named.conf.bak.$(date +%F)
```

把 `options` 段改成（`/etc/named.conf`）：

```text
options {
    listen-on port 53 { 127.0.0.1; 10.0.0.10; };
    listen-on-v6 { none; };
    directory       "/var/named";
    allow-query     { localhost; 10.0.0.0/24; };
    recursion yes;
    forwarders { 223.5.5.5; 119.29.29.29; };
    dnssec-validation no;
};
```

逐项说明：`listen-on` 只监听内网网卡，别对公网开 53；`allow-query` 限制谁能查，避免被当开放解析器（会被拿去做 DNS 放大攻击）；`forwarders` 让外网域名转给上游；实验环境关 DNSSEC 校验，减少"查不到"的干扰。

### 第 3 步：写正向区文件

```bash
cat > /var/named/lab.local.zone <<'EOF'
$TTL 600
@   IN  SOA ns.lab.local. admin.lab.local. (
        2026121001 ; serial，每次改都必须加一
        3600       ; refresh
        600        ; retry
        86400      ; expire
        600 )      ; minimum
    IN  NS  ns.lab.local.
ns      IN  A   10.0.0.10
gitlab  IN  A   10.0.0.20
wiki    IN  A   10.0.0.21
EOF
chown root:named /var/named/lab.local.zone
chmod 640 /var/named/lab.local.zone
```

**serial 必须递增**，否则从库（或缓存）不会更新；末尾那个点 `ns.lab.local.` 不能省，省了会被拼成 `ns.lab.local.lab.local`。

### 第 4 步：在 named.conf 里声明这个区

```bash
cat >> /etc/named.conf <<'EOF'

zone "lab.local" IN {
    type master;
    file "lab.local.zone";
    allow-update { none; };
};
EOF
```

### 第 5 步：校验语法（这一步必须做）

```bash
named-checkconf
# 预期：无输出
named-checkzone lab.local /var/named/lab.local.zone
# 预期：zone lab.local/IN: loaded serial 2026121001
# 报错怎么办：会指出行号与具体记录，按提示改；最常见是少了末尾的点或 SOA 括号不配对
systemctl restart named
```

### 第 6 步：放行防火墙并本机验证

```bash
firewall-cmd --permanent --add-service=dns && firewall-cmd --reload
dig @127.0.0.1 gitlab.lab.local +short
# 预期：10.0.0.20
dig @127.0.0.1 www.aliyun.com +short
# 预期：返回公网 IP，说明转发器工作正常
ss -lunp | grep ':53'
# 预期：10.0.0.10:53 与 127.0.0.1:53
```

### 第 7 步：客户端改用这台 DNS

```bash
# 客户端 10.0.0.11
nmcli con mod "ens160" ipv4.dns "10.0.0.10" ipv4.ignore-auto-dns yes
nmcli con up "ens160"
cat /etc/resolv.conf
# 预期：nameserver 10.0.0.10
getent hosts gitlab.lab.local
# 预期：10.0.0.20  gitlab.lab.local
```

`getent hosts` 比 `ping` 更能说明"解析是否真的生效"，因为它走的就是系统解析链路。

## 三、动手 B：dnsmasq 发 DHCP（比 BIND 轻，够用）

> RHEL 9 已移除老的 `dhcp` 包，实验环境用 `dnsmasq` 最省事；它同时能做 DNS 转发与 DHCP。

### 第 1 步：装包并只开 DHCP 部分

```bash
dnf install -y dnsmasq
cat > /etc/dnsmasq.d/lan.conf <<'EOF'
interface=ens160
bind-interfaces
dhcp-range=10.0.0.100,10.0.0.200,12h
dhcp-option=option:router,10.0.0.1
dhcp-option=option:dns-server,10.0.0.10
dhcp-option=option:ntp-server,10.0.0.10
dhcp-authoritative
EOF
dnsmasq --test
# 预期：dnsmasq: syntax check OK.
systemctl enable --now dnsmasq
```

三个 `dhcp-option` 就是把"网关、DNS、NTP"随地址一起发给客户端，这就是本章开头那条链路的接线处。

### 第 2 步：放行 DHCP 并看租约

```bash
firewall-cmd --permanent --add-service=dhcp && firewall-cmd --reload
cat /var/lib/dnsmasq/dnsmasq.leases
# 预期：每行一台已租出的机器，含 MAC、IP、主机名、到期时间
journalctl -u dnsmasq -n 30 --no-pager | grep -i dhcp
# 预期：能看到 DHCPDISCOVER / DHCPOFFER / DHCPREQUEST / DHCPACK 四步握手
```

看到 `DHCPACK` 才叫"发成功"。只有 DISCOVER 没有 OFFER，通常是网段配错或接口名写错。

### 第 3 步：给打印机之类设备固定 IP

```bash
cat >> /etc/dnsmasq.d/lan.conf <<'EOF'
dhcp-host=aa:bb:cc:dd:ee:ff,10.0.0.50,printer,12h
EOF
systemctl restart dnsmasq
```

## 四、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `dig` 超时 | 53 未放行 / named 未监听该网卡 | `ss -lunp \| grep :53`、`firewall-cmd --list-services` |
| `SERVFAIL` | 区文件语法错、serial 没变、转发器不可达 | `named-checkzone`、`/var/log/messages` 里 named 报错 |
| `NXDOMAIN` | 域名拼错、区里没有这条记录、缺末尾的点 | `dig @127.0.0.1 名字` 直接问权威 |
| 内网域名能查、公网查不到 | `forwarders` 错或 `recursion no` | `named.conf` 的 forwarders、`dig @127.0.0.1 www.qq.com` |
| 客户端改了 DNS 不生效 | 连接配置里 `ignore-auto-dns` 没开或没重连 | `nmcli con show`、`resolvectl status` |
| DHCP 只发 DISCOVER 不 ACK | 接口名错、地址池与网段不匹配 | `ip a`、`/etc/dnsmasq.d/lan.conf` |
| 出现 IP 冲突 | 池里混进了手工配的静态 IP | 把静态 IP 排除出池，或用 `dhcp-host` 绑定 |
| 时间差导致认证失败 | NTP 未随 DHCP 下发或 chrony 未对时 | 本章第 3 步的 ntp-server 选项、第 30 章 |

## 五、五个坑

1. **把 53 端口对公网开放**
   现象：机器变成开放解析器，被利用做放大攻击，流量异常。
   原因：`allow-query { any; }` + 防火墙放行所有人。
   怎么避免：只监听内网网卡，`allow-query` 限定网段。

2. **改完区文件不改 serial**
   现象：本机查得到，别的机器一直拿旧记录。
   原因：缓存按 serial 判断是否更新。
   怎么避免：每次改 zone 必加一（建议用日期+序号）。

3. **域名记录末尾漏点**
   现象：`ns.lab.local` 变成 `ns.lab.local.lab.local`，解析全错。
   怎么避免：FQDN 一律写完整并带结尾点，改完 `named-checkzone`。

4. **DHCP 地址池和静态 IP 重叠**
   现象：两台机器抢同一 IP，时通时断。
   怎么避免：静态段（.2–.99）与池（.100–.200）分开。

5. **只改 `/etc/resolv.conf`**
   现象：重启或重连网络后又变回旧 DNS。
   原因：NetworkManager 会覆盖它。
   怎么避免：用 `nmcli` 改连接配置，`resolv.conf` 只当结果看。

## 六、本章要点与练习

**要点**

- BIND 三件套：`named.conf` + 正向区文件 + 反向区（可选），改完必 `named-checkconf` / `named-checkzone`。
- 53 只对内网开放，`allow-query` 是防止被当开放解析器的关键。
- DHCP 的价值是把网关、DNS、NTP 一起下发，形成完整链路。
- 排障按"监听 → 防火墙 → 区文件 → 客户端配置"顺序查。

**练习**

1. 给 `lab.local` 加一条 `nas IN A 10.0.0.30`，改 serial 后验证能解析。
2. 故意把 `allow-query` 改成只允许 `127.0.0.1`，从客户端查询，记录超时表现并解释。
3. 用 `dhcp-host` 给一台测试机绑定固定 IP，重启它的网卡，从租约文件确认拿到的是绑定的地址。
