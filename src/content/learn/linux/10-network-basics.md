---
title: 第 10 章 · 网络基础与配置：这台机器到底通不通（手把手四层排查）
module: 入门篇
summary: 从 IP、掩码、网关、DNS 四个概念讲起，用 ip/ss/ping/dig 一层层验证，最后动手改成静态 IP 并定位"能 ping 通 IP 但打不开网页"。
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

## 一、先弄懂：一台机器上网需要四样东西

| 要素 | 作用 | 缺了会怎样 |
| --- | --- | --- |
| IP 地址 | 我是谁 | 没地址，谁都找不你 |
| 子网掩码 | 哪些地址在"同一个局域网"内，能直接通 | 判断错，同网段也走网关绕路 |
| 默认网关 | 出本网段找谁 | 只能同网段通信，出不去 |
| DNS | 域名换成 IP | 能 ping IP，打不开网页 |

**"能 ping 通 8.8.8.8 但打不开 www.baidu.com"** 就是 DNS 问题，这一条经验能省半小时。

另外两个常用概念：**监听地址**（服务只听 `127.0.0.1` 还是 `0.0.0.0`）和**防火墙**（包到了门口让不让进）。

## 二、动手 A：五条命令看清现状

### 第 1 步：地址与网卡

```bash
ip -br a
# 预期：每行 网卡名 状态 IP/掩码，如 eth0 UP 10.0.0.10/24
```

`ip -br a` 比 `ifconfig` 更清晰，且现代系统默认有。

### 第 2 步：路由与网关

```bash
ip route
# 预期：default via 10.0.0.1 dev eth0 ...
```

有 `default via` 才有默认网关。

### 第 3 步：DNS

```bash
cat /etc/resolv.conf
# 预期：nameserver 223.5.5.5 之类
resolvectl status 2>/dev/null | head -15
```

**注意**：装了 NetworkManager 或 systemd-resolved 时，`/etc/resolv.conf` 可能是个软链或会被覆盖，改完重启就没了 —— 要改上游配置而不是改这个文件。

### 第 4 步：谁在监听

```bash
ss -ltnp
# 预期：Local Address:Port 与进程名
ss -lunp | head
# 预期：UDP 监听（DNS 53 等）
```

`0.0.0.0:80` 表示所有网卡都听；`127.0.0.1:80` 只有本机能连。

### 第 5 步：连通性三段测

```bash
ping -c2 10.0.0.1        # 网关通不通
ping -c2 223.5.5.5       # 出网通不通
dig +short www.baidu.com # 解析是否正常
curl -sS -o /dev/null -w '%{http_code}\n' https://www.baidu.com
```

四步从近到远，**哪一步断，问题就在那一层**。

## 三、动手 B：改成静态 IP（两种方式）

### 方式 1：NetworkManager（RHEL / 新版 Ubuntu 常见）

```bash
sudo nmcli con show
# 预期：列出连接名，如 "Wired connection 1"
sudo nmcli con mod "Wired connection 1" \
  ipv4.method manual \
  ipv4.addresses 10.0.0.10/24 \
  ipv4.gateway 10.0.0.1 \
  ipv4.dns "223.5.5.5 119.29.29.29"
sudo nmcli con up "Wired connection 1"
ip -br a show eth0
# 预期：10.0.0.10/24
```

### 方式 2：netplan（Ubuntu Server 17.10+）

```bash
ls /etc/netplan/
sudo tee /etc/netplan/01-static.yaml >/dev/null <<'EOF'
network:
  version: 2
  ethernets:
    eth0:
      dhcp4: false
      addresses: [10.0.0.10/24]
      routes:
        - to: default
          via: 10.0.0.1
      nameservers:
        addresses: [223.5.5.5, 119.29.29.29]
EOF
sudo netplan try        # 有 120 秒确认窗口，敲回车保留，不操作自动回滚
sudo netplan apply
```

**`netplan try` 是保命功能**：配错会自动回滚，比 `apply` 直接断网安全。

**红线**：远程改网络前，先确认有带外控制台（云控制台 VNC），否则改错就失联。

## 四、动手 C：定位"能 ping 通但打不开网页"

```bash
# 1 IP 通不通
ping -c2 223.5.5.5
# 2 解析通不通
dig +short www.baidu.com
# 3 端口通不通（443）
timeout 5 bash -c 'cat < /dev/null > /dev/tcp/www.baidu.com/443' && echo open || echo closed
# 4 应用层能不能拿数据
curl -sS -o /dev/null -w '%{http_code} %{time_total}\n' https://www.baidu.com
# 5 代理是否干扰
env | grep -i proxy
```

判据：第 1 步通、第 2 步空 → DNS；第 2 步有 IP、第 3 步 closed → 防火墙/中间设备拦截；前三步都通、第 4 步超时 → TLS/MTU/代理。

```bash
# MTU 排查（VPN、容器网络常见）
ping -c2 -M do -s 1472 223.5.5.5
# 失败则尝试 1400，能通说明链路 MTU 小于 1500
```

## 五、动手 D：防火墙最小放行

```bash
# firewalld
sudo firewall-cmd --list-all
sudo firewall-cmd --permanent --add-service=http
sudo firewall-cmd --reload

# ufw
sudo ufw status verbose
sudo ufw allow 80/tcp
```

**原则**：只开业务端口，管理端口（22）限制来源 IP，不要 `firewall-cmd --panic-off` 或直接 `systemctl stop firewalld` 图省事。

## 六、判据表

| 现象 | 层 | 一条命令 |
| --- | --- | --- |
| 无 IP | 链路/DHCP | `ip -br a`、`journalctl -u NetworkManager` |
| 同网段不通 | 掩码/交换机 | `ip route get <对端IP>` |
| 出网不通 | 网关/路由 | `ip route`、`traceroute 223.5.5.5` |
| 域名解析失败 | DNS | `dig @223.5.5.5 www.baidu.com` |
| 端口连不上 | 监听/防火墙 | `ss -ltnp`、`firewall-cmd --list-all` |
| 小包通大包不通 | MTU | `ping -M do -s 1472` |

## 七、五个坑

1. **改 `/etc/resolv.conf` 当永久配置**
   现象：重启后 DNS 又变回去。
   怎么避免：改 NetworkManager/netplan/systemd-resolved 的上游配置。

2. **`0.0.0.0` 与 `127.0.0.1` 混为一谈**
   现象：本机能访问，外部 502/拒绝。
   怎么避免：`ss -ltnp` 看监听地址，服务配置里明确 `bind 0.0.0.0`。

3. **远程直接 `netplan apply`**
   现象：配错即失联。
   怎么避免：`netplan try`，并确保有控制台。

4. **ping 通就认为服务正常**
   现象：ICMP 通但 TCP 端口被防火墙拦。
   怎么避免：测端口用 `/dev/tcp` 或 `nc -zv`。

5. **忽略 MTU**
   现象：网页打不开、SSH 卡在认证、上传大文件失败。
   怎么避免：小包通大包不通时立刻测 MTU。

## 八、本章要点与练习

**要点**

- 上网四要素：IP、掩码、网关、DNS，缺一不可。
- 排查顺序：本机地址 → 网关 → 出网 → 解析 → 端口 → 应用。
- `ip -br a`、`ip route`、`ss -ltnp` 是现代三件套。
- 静态 IP 用 nmcli 或 netplan，远程改网要留后路。
- "ping 通打不开网页"先想 DNS 与 MTU。

**练习**

1. 用五条命令给自己的机器出一份网络体检报告。
2. 用 nmcli 或 netplan 改成静态 IP，再用 `netplan try` 体验回滚。
3. 造一个"只监听 127.0.0.1"的服务，验证外部访问失败并修复。
4. 用 `ping -M do -s` 测出你所在链路的真实 MTU。
