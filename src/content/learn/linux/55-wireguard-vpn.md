---
title: 第 55 章 · WireGuard VPN：十分钟建一条加密隧道（手把手）
module: 进阶篇
summary: 先讲清 WireGuard 的"公钥即身份"与 AllowedIPs 的路由语义，再一步一步生成密钥、写服务端与客户端配置、开转发与 NAT、拉起隧道并用 ping 验证；然后做分流（只走内网）与全量（0.0.0.0/0）两种模式，最后用 wg show 与 tcpdump 排查"握手成功但不通"。
minutes: 100
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker**：WireGuard 是内核模块 + `wg` 工具；两台机器（或一台机器两个 netns）即可。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky / Alma / CentOS 8+） | `sudo dnf install -y wireguard-tools` | 推荐（内核 5.6+ 内置） |
| yum（CentOS 7） | `sudo yum install -y epel-release && sudo yum install -y wireguard-tools kmod-wireguard` | 内核 3.10 需 DKMS 模块 |
| apt（Ubuntu / Debian） | `sudo apt update && sudo apt install -y wireguard` | 推荐 |
| 图形客户端 | 各平台官方客户端，导入配置即可 | 终端用户 |

```bash
modprobe wireguard 2>/dev/null && lsmod | grep wireguard || echo "无 wireguard 模块"
wg --version 2>/dev/null; uname -r
# 预期：模块加载成功（或提示需装 kmod）；打印 wg 版本与内核版本
```

### 四发行版差异

| 项目 | CentOS 7 | Rocky 9 / CentOS 8+ | Ubuntu / Debian |
| --- | --- | --- | --- |
| 内核支持 | 3.10，需 `kmod-wireguard` | 5.14，内置 | 5.15+，内置 |
| 工具包 | `wireguard-tools`（EPEL） | `wireguard-tools` | `wireguard`（含工具） |
| 配置目录 | `/etc/wireguard/` | 同左 | 同左 |
| 服务 | `wg-quick@wg0` | 同左 | 同左 |
| 防火墙 | firewalld + masquerade | 同左 | ufw/nftables |
| 转发参数 | `net.ipv4.ip_forward=1` | 同左 | 同左 |

> **EOL 坑**：CentOS 7 内核 3.10 没有 WireGuard，必须装 `kmod-wireguard`（DKMS 编译），内核一升级模块就要重编，容易在重启后失效——装完务必 `dkms status` 确认，并测试重启。它的 `wg-quick` 依赖 `resolvconf`，没装时 `DNS=` 会报错，可以删掉该行。Ubuntu 的 `wireguard` 包会自动带上 `wg-quick`，不需要单独装 tools。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 两台机器（或一台 + 手机） | 本章用服务端 `10.50.0.1/24`，客户端 `10.50.0.2/32` |
| UDP 端口 | 51820（默认） |
| 一个公网/可达地址 | 实验可用 127.0.0.1 两个 netns 模拟 |

```bash
ip -4 -o addr show | awk '{print $2,$4}'
sudo ss -lunp | grep 51820 || echo "51820 空闲"
# 预期：列出地址；端口空闲
```

## 一、先弄懂：公钥即身份，AllowedIPs 即路由

### 三个事实

```text
1) 没有"服务端/客户端"角色，只有"谁先发起"；默认谁先发包谁就是发起方
2) 身份 = 公钥；对端用你的公钥认你，没有用户名密码
3) AllowedIPs 有两层含义：
   - 发：去往这些网段的包走这个对端（路由）
   - 收：只接受源地址在这些网段内的包（ACL）
```

很多人"握手成功但不通"，就是 `AllowedIPs` 写得太窄（比如只写了对端隧道 IP，却没写它背后的内网段）。

### 隧道与端口

| 项 | 值 | 说明 |
| --- | --- | --- |
| 传输协议 | UDP | 无 TCP 握手，天然抗丢包 |
| 默认端口 | 51820 | 可改，需同步客户端 |
| 加密 | Noise_IK（Curve25519 + ChaCha20-Poly1305） | 现代、快 |
| 握手 | 每 2 分钟重协商 | `wg show` 里的 latest handshake |

## 二、动手 A：两台机器建隧道

### 第 1 步：生成密钥对（两端各做）

```bash
sudo mkdir -p /etc/wireguard && sudo chmod 700 /etc/wireguard
cd /etc/wireguard
umask 077
wg genkey | sudo tee server.key | wg pubkey | sudo tee server.pub
wg genkey | sudo tee client.key | wg pubkey | sudo tee client.pub
sudo cat server.pub client.pub
# 预期：两对密钥；pub 是可公开的，key 必须 600
```

### 第 2 步：写服务端配置

```bash
sudo tee /etc/wireguard/wg0.conf >/dev/null <<EOF
[Interface]
Address = 10.50.0.1/24
ListenPort = 51820
PrivateKey = $(sudo cat /etc/wireguard/server.key)

[Peer]
PublicKey = $(sudo cat /etc/wireguard/client.pub)
AllowedIPs = 10.50.0.2/32
EOF
sudo chmod 600 /etc/wireguard/wg0.conf
sudo wg-quick up wg0 2>&1 | tail -3
sudo wg show
# 预期：接口 wg0 起来，listen port 51820；peer 已列出（暂无握手）
```

### 第 3 步：开转发（要让客户端访问服务端背后网段才需要）

```bash
echo 'net.ipv4.ip_forward = 1' | sudo tee /etc/sysctl.d/99-wg.conf >/dev/null
sudo sysctl --system >/dev/null; sysctl -n net.ipv4.ip_forward
# 预期：输出 1
```

### 第 4 步：写客户端配置（在客户端机器）

```bash
sudo tee /etc/wireguard/wg0.conf >/dev/null <<EOF
[Interface]
Address = 10.50.0.2/24
PrivateKey = $(sudo cat /etc/wireguard/client.key)

[Peer]
PublicKey = $(sudo cat /etc/wireguard/server.pub)
Endpoint = 服务端公网IP:51820
AllowedIPs = 10.50.0.0/24
PersistentKeepalive = 25
EOF
sudo wg-quick up wg0 2>&1 | tail -3
sudo wg show
# 预期：客户端接口起来；latest handshake 在几秒内出现
```

单机演练（无第二台机器）时，用两个 netns 分别装 `wg0`，`Endpoint` 写 `10.99.0.1:51820`，效果一样。

### 第 5 步：验证连通

```bash
ping -c 3 10.50.0.1 2>/dev/null || ping -c 3 10.50.0.2
sudo wg show wg0 latest-handshakes
# 预期：ping 通；握手时间戳为最近 2 分钟内
```

### 第 6 步：NAT（让客户端借服务端出网，可选）

```bash
sudo firewall-cmd --permanent --add-masquerade 2>/dev/null
sudo firewall-cmd --permanent --add-port=51820/udp 2>/dev/null
sudo firewall-cmd --reload 2>/dev/null
# nftables 等价：
# nft add rule ip nat POSTROUTING oifname "eth0" masquerade
# ufw：ufw route allow in on wg0 out on eth0 && ufw allow 51820/udp
sudo firewall-cmd --list-all 2>/dev/null | grep -E 'masquerade|51820'
# 预期：masquerade yes，51820/udp 已放行
```

## 三、动手 B：分流、全量与排错

### 第 7 步：分流模式（只走内网，其余走本地网络）

```bash
# 客户端：把 AllowedIPs 改成只包含内网段
sudo sed -i 's#^AllowedIPs = .*#AllowedIPs = 10.50.0.0/24, 192.168.10.0/24#' /etc/wireguard/wg0.conf
sudo wg-quick down wg0 >/dev/null 2>&1; sudo wg-quick up wg0
ip route | grep wg0
# 预期：只有 10.50.0.0/24 与 192.168.10.0/24 走 wg0，默认路由不变
```

### 第 8 步：全量模式（所有流量走 VPN）

```bash
sudo sed -i 's#^AllowedIPs = .*#AllowedIPs = 0.0.0.0/0, ::/0#' /etc/wireguard/wg0.conf
sudo wg-quick down wg0 >/dev/null 2>&1; sudo wg-quick up wg0
ip route | head -3
curl -s --max-time 5 https://ifconfig.me 2>/dev/null || echo "出口 IP 查询失败（可能无外网）"
# 预期：默认路由指向 wg0；出口 IP 变为服务端出口（即 VPN 生效）
```

### 第 9 步：做成开机自启

```bash
sudo systemctl enable wg-quick@wg0
systemctl is-enabled wg-quick@wg0
sudo systemctl restart wg-quick@wg0 && sudo wg show | head -6
# 预期：enabled；重启后隧道自动建立
```

### 第 10 步：排"握手成功但不通"

```bash
sudo wg show
sudo tcpdump -ni any udp port 51820 -c 6 2>/dev/null | tail -4
ip route get 10.50.0.2 2>/dev/null || ip route get 10.50.0.1
sudo nft list ruleset 2>/dev/null | grep -E 'wg0|51820' | head -4 || sudo iptables -S | grep -E 'wg0|51820' | head -4
# 预期：能看出包是否进出、路由是否指向 wg0、防火墙是否放行 FORWARD/INPUT
```

三个检查点：**握手有没有、路由走不走 wg0、防火墙放不放**。缺一个就"ping 不通"。

## 四、判据表（做完逐条对）

| 判据 | 命令 | 通过标准 |
| --- | --- | --- |
| 模块加载 | `lsmod \| grep wireguard` | 有模块 |
| 接口起来 | `ip link show wg0` | UP |
| 端口监听 | `ss -lunp \| grep 51820` | 有监听 |
| 握手成功 | `wg show latest-handshakes` | 时间戳新鲜 |
| 隧道通 | `ping 10.50.0.x` | 有回包 |
| 分流正确 | `ip route \| grep wg0` | 只含目标网段 |
| 全量正确 | `ip route` | default 指 wg0 |
| 自启 | `systemctl is-enabled wg-quick@wg0` | enabled |

## 五、五个坑（现象 → 原因 → 处置）

1. **`wg-quick up` 报 `Operation not supported`**
   现象：接口起不来。
   原因：内核无 WireGuard（CentOS 7 未装 kmod），或容器内无权限。
   处置：装 `kmod-wireguard` 并 `dkms status` 确认；容器里需 `--privileged` 或宿主加载模块。

2. **握手成功，但 ping 对端隧道 IP 不通**
   现象：`wg show` 有 handshake，ping 100% 丢包。
   原因：`AllowedIPs` 不含对端 IP；或防火墙没放行 wg0 的 INPUT。
   处置：两端 `AllowedIPs` 都要包含对方隧道 IP；`firewall-cmd --add-interface=wg0 --zone=trusted`。

3. **能 ping 隧道 IP，但访问不了对端内网**
   现象：10.50.0.1 通，192.168.10.5 不通。
   原因：服务端没开 `ip_forward`、没做 NAT、或 `AllowedIPs` 没写内网段。
   处置：开转发；加 masquerade；客户端 `AllowedIPs` 加 `192.168.10.0/24`。

4. **全量模式下 SSH 掉线**
   现象：切到 `0.0.0.0/0` 后远程连接断。
   原因：默认路由被 wg0 接管，回包走了隧道但服务端没 NAT 回来。
   处置：本地操作或带外；服务端配 masquerade；或用 `Table = off` + 手工路由做分流。

5. **重启后隧道没起来 / 内核升级后失效**
   现象：重启后 `wg show` 为空。
   原因：没 `enable wg-quick@wg0`；CentOS 7 的 DKMS 模块未随新内核重编。
   处置：`systemctl enable wg-quick@wg0`；升级内核后 `dkms autoinstall`；必要时换支持内置模块的系统。

## 六、本章要点与练习

要点：

- WireGuard 没有服务端/客户端之分，只有"谁先发包"；身份就是公钥。
- `AllowedIPs` 同时是路由与 ACL，写窄了就不通。
- 分流用具体网段，全量用 `0.0.0.0/0` 且服务端要 NAT。
- 排障三连：握手、路由、防火墙。

练习：

1. 加第二个客户端（10.50.0.3），两端互相能通（`AllowedIPs` 互加）。
2. 用 `Table = off` 手工加路由，实现"只有某个域名/IP 走 VPN"。
3. 抓一次握手包，解释 initiator/responder 的四个消息。
4. 对比 WireGuard 与 OpenVPN/IPSec：配置量、性能、客户端兼容性各写 3 条。
