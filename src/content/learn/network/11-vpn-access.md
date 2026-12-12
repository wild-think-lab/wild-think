---
title: 第 11 章 · 远程接入：WireGuard 与 OpenVPN（手把手）
module: 熟练篇
summary: 从"人在外面要连回内网"讲起，先把 VPN 的三件事（隧道、路由、放行）讲清，再用 WireGuard 十分钟搭通一条点对点隧道并验证，最后给出 OpenVPN 的对比选型、NAT 与多客户端配置，以及"连上却访问不了内网"的四步排查。
minutes: 115
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`（**内核 3.10 自带 WireGuard? 没有**，需 `ELRepo` 的 `kmod-wireguard`），CentOS 8+/Rocky 8+ 用 `dnf install wireguard-tools`，Ubuntu 22.04 用 `apt install wireguard`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| 服务端 | 一台有公网 IP（或能被访问）的 Linux | 本章叫 `server` |
| 客户端 | 另一台 Linux | 本章叫 `client` |
| 端口 | UDP 51820 放行 | WireGuard 默认 |
| 权限 | root | 建接口、改路由 |

**没有公网 IP 怎么办**：两台机器在同一内网也能做（把"公网 IP"换成内网 IP），原理完全一样，先跑通再加公网。

### 第 0 步：装工具并确认内核支持

```bash
# Rocky / Alma / CentOS 8+
sudo dnf install -y wireguard-tools

# Ubuntu / Debian
sudo apt update && sudo apt install -y wireguard wireguard-tools

# CentOS 7（内核 3.10 无内置，需 ELRepo）
# sudo yum install -y https://www.elrepo.org/elrepo-release-7.el7.elrepo.noarch.rpm
# sudo yum install -y kmod-wireguard wireguard-tools

wg --version
# 预期：wireguard-tools v1.x
```

```bash
modprobe wireguard 2>/dev/null; lsmod | grep -w wireguard || echo "模块未加载（内核过老需装 kmod）"
ip link add wg-test type wireguard 2>&1 && ip link del wg-test && echo "内核支持 wireguard"
# 预期：内核支持 wireguard
```

## 一、先弄懂：VPN 只做三件事

| 事 | 含义 | 配错的表现 |
| --- | --- | --- |
| 隧道 | 两端加密通道 | 握手失败、ping 不通对端隧道 IP |
| 路由 | 哪些流量走隧道 | 隧道通但访问不了内网 |
| 放行 | 转发与防火墙 | 隧道通但一个包也过不去 |

### WireGuard 与 OpenVPN 的核心差别

| 维度 | WireGuard | OpenVPN |
| --- | --- | --- |
| 实现 | 内核模块，UDP | 用户态，UDP/TCP 443 可选 |
| 代码量 | 约 4 千行 | 十万行级 |
| 配置 | 一个 conf 文件 | 证书 + 服务端 conf + 客户端 ovpn |
| 握手 | NoiseIK，静默无响应 | TLS 握手 |
| 穿墙 | 纯 UDP，易被限速 | 可走 TCP 443 |
| 适用 | 点对点、站点互联 | 需要证书体系/审计的老环境 |

**WireGuard 没有"连接"概念**：配好密钥与 AllowedIPs 就通了，靠的是"谁先发包谁触发握手"。

### 密钥对与地址规划

```bash
# 生成私钥/公钥（每端各一份）
umask 077
wg genkey | tee server.key | wg pubkey > server.pub
wg genkey | tee client.key | wg pubkey > client.pub
cat server.pub client.pub
# 预期：两行 base64 公钥
```

| 角色 | 隧道地址 | 说明 |
| --- | --- | --- |
| server | `10.9.0.1/24` | 固定，客户端网关 |
| client | `10.9.0.2/32` | 每客户端一个 |
| 内网网段 | 例如 `192.168.56.0/24` | 要走隧道的目标 |

## 二、动手 A：十分钟搭通点对点

### 第 1 步：服务端配置

```bash
sudo mkdir -p /etc/wireguard && cd /etc/wireguard
sudo cp ~/server.key ~/server.pub ~/client.pub /etc/wireguard/ 2>/dev/null
sudo chmod 600 /etc/wireguard/server.key

sudo tee /etc/wireguard/wg0.conf >/dev/null <<EOF
[Interface]
Address = 10.9.0.1/24
ListenPort = 51820
PrivateKey = $(sudo cat /etc/wireguard/server.key)

[Peer]
# client
PublicKey = $(cat /etc/wireguard/client.pub)
AllowedIPs = 10.9.0.2/32
EOF

sudo chmod 600 /etc/wireguard/wg0.conf
```

### 第 2 步：客户端配置

```bash
sudo mkdir -p /etc/wireguard
sudo tee /etc/wireguard/wg0.conf >/dev/null <<EOF
[Interface]
Address = 10.9.0.2/32
PrivateKey = $(cat ~/client.key)
# 让内网 192.168.56.0/24 与隧道网段都走 VPN
# 想全局代理就写 0.0.0.0/0

[Peer]
PublicKey = $(cat ~/server.pub)
Endpoint = <server的公网或内网IP>:51820
AllowedIPs = 10.9.0.0/24, 192.168.56.0/24
PersistentKeepalive = 25
EOF

sudo chmod 600 /etc/wireguard/wg0.conf
```

**`AllowedIPs` 有三个含义**（最容易混）：

1. 我这个 peer 允许用哪些源地址发包（服务端侧）；
2. 哪些目标地址的流量要送进这条隧道（客户端侧路由）；
3. 反向路由查找的依据。

**`PersistentKeepalive = 25`** 只在客户端（NAT 后面那端）需要，用来保活。

### 第 3 步：两端起来

```bash
# server
sudo wg-quick up wg0
sudo wg show
# 预期：interface: wg0, listening port 51820, peer 公钥, 无 handshake 时 transfer 为 0

# client
sudo wg-quick up wg0
sudo wg show
# 预期：出现 peer，latest handshake 若干秒前
```

**`wg-quick up` 失败常见**：`wg0.conf` 权限不是 600、`Address` 写成了 `/32` 却在服务端、密钥贴错行。

### 第 4 步：验证通了

```bash
# client
ping -c 3 10.9.0.1
# 预期：3 received

sudo wg show
# 预期：transfer 有 received/sent 字节，latest handshake 几十秒内
```

**看不到 handshake**：方向反了（客户端 Endpoint 没写对）或端口没放行。

## 三、动手 B：让客户端访问服务端内网

### 第 1 步：开启转发

```bash
sudo sysctl -w net.ipv4.ip_forward=1
echo 'net.ipv4.ip_forward=1' | sudo tee /etc/sysctl.d/99-wg.conf
sudo sysctl --system
# 预期：net.ipv4.ip_forward = 1
```

### 第 2 步：NAT 出站（服务端侧）

```bash
IF=$(ip route | awk '/default/{print $5; exit}')
echo "出口网卡: $IF"
sudo iptables -t nat -A POSTROUTING -s 10.9.0.0/24 -o "$IF" -j MASQUERADE
sudo iptables -A FORWARD -i wg0 -j ACCEPT
sudo iptables -A FORWARD -o wg0 -j ACCEPT
```

**持久化**

```bash
# Rocky/CentOS（firewalld 环境）
sudo firewall-cmd --permanent --add-masquerade
sudo firewall-cmd --permanent --add-port=51820/udp
sudo firewall-cmd --reload

# Ubuntu（iptables-persistent）
sudo apt install -y iptables-persistent
sudo netfilter-persistent save
```

### 第 3 步：放行 VPN 端口

```bash
# firewalld
sudo firewall-cmd --permanent --add-port=51820/udp && sudo firewall-cmd --reload
# ufw
sudo ufw allow 51820/udp
# 云主机还要在安全组放行 UDP 51820
```

### 第 4 步：从客户端访问服务端内网

```bash
# client
ip route | grep -E '10.9.0|192.168.56'
# 预期：两条都指向 wg0

ping -c 2 192.168.56.20
# 预期：通（该地址是服务端内网另一台机器）
```

**通了但很慢/部分不通**：目标机器自己的防火墙没放行来自 `10.9.0.0/24` 的流量。

## 四、动手 C：多客户端与排障四步

### 第 1 步：加第二个客户端（服务端视角）

```bash
# 生成第二套密钥
umask 077; cd /etc/wireguard
wg genkey | tee c2.key | wg pubkey > c2.pub

sudo tee -a /etc/wireguard/wg0.conf >/dev/null <<EOF

[Peer]
# client2
PublicKey = $(cat /etc/wireguard/c2.pub)
AllowedIPs = 10.9.0.3/32
EOF

sudo wg syncconf wg0 <(wg-quick strip wg0)
sudo wg show
# 预期：两个 peer
```

**`wg syncconf` 热加载**，不断连接；直接 `wg-quick down/up` 会短暂中断所有客户端。

### 第 2 步：排障四步（固定顺序）

```bash
# ① 本端接口与监听
sudo wg show
ss -lunp | grep 51820
# 预期：监听 0.0.0.0:51820

# ② 对端握手
sudo wg show wg0 latest-handshakes
# 预期：非 0 的时间戳

# ③ 路由是否指向 wg0
ip route get 10.9.0.1
ip route get 192.168.56.20
# 预期：均 dev wg0

# ④ 是否真的转发（服务端抓两端）
sudo tcpdump -ni wg0 icmp -c 4 &
sudo tcpdump -ni "$IF" icmp -c 4
# 预期：wg0 有包、出口网卡有 NAT 后包
```

| 卡在哪 | 判据 | 处置 |
| --- | --- | --- |
| ① 无监听 | `ss` 没 51820 | 接口没起/端口被占 |
| ② 无 handshake | timestamp 为 0 | Endpoint/公钥/防火墙 |
| ③ 路由不对 | dev 不是 wg0 | AllowedIPs 缺网段 |
| ④ 只进不出 | 出口无包 | ip_forward 或 FORWARD 规则 |

### 第 3 步：OpenVPN 什么时候选它

| 场景 | 建议 |
| --- | --- |
| 点对点、站点互联、性能优先 | WireGuard |
| 只能开 443/TCP | OpenVPN（`proto tcp`） |
| 需要证书体系与成熟审计 | OpenVPN |
| 需要内置 LDAP/OTP 集成 | OpenVPN + 插件 |

```bash
# OpenVPN 最小验证（服务端已就绪时）
openvpn --config client.ovpn --verb 3
# 预期：Initialization Sequence Completed
```

**注意**：`--verb 3` 能看到 `TLS: Initial packet` 与 `PUSH_REPLY`，前者证明握手，后者证明拿到路由。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `wg-quick up` 报权限 | conf 非 600 | `ls -l` |
| 有接口无 handshake | Endpoint 写错/端口未放行 | `wg show`、`ss -lunp` |
| 隧道 IP 通、内网不通 | 缺 AllowedIPs 或没开转发 | `ip route get`、`sysctl ip_forward` |
| 单向通 | NAT/防火墙只放一向 | 两侧 tcpdump |
| 断线重连慢 | 无 Keepalive | 客户端加 `PersistentKeepalive=25` |
| 多客户端互相串 | AllowedIPs 重叠 | 每客户端 `/32` 唯一 |
| 手机连上不能上网 | 未配 DNS/未全局路由 | `AllowedIPs=0.0.0.0/0` + DNS |

## 六、五个坑

1. **两端 `AllowedIPs` 写反**
   现象：握手成功但不通。
   怎么避免：服务端写"对端隧道 IP/32"，客户端写"要走隧道的目标网段"。

2. **忘了 `ip_forward`**
   现象：能连服务端，访问不了服务端背后。
   怎么避免：`sysctl -w net.ipv4.ip_forward=1` 并持久化。

3. **只开 firewalld 不开云安全组**
   现象：本机 `ss` 有监听，外部连不上。
   怎么避免：两层都放行 UDP。

4. **`wg-quick down/up` 做日常改动**
   现象：全体掉线。
   怎么避免：`wg syncconf` 热加载。

5. **生产用 `0.0.0.0/0` 却没配 DNS**
   现象：全局代理后域名解析失败。
   怎么避免：`[Interface]` 里加 `DNS = 内网DNS`。

## 七、本章要点与练习

**要点**

- VPN 三件事：隧道、路由、放行，缺一不通；
- WireGuard 靠 `AllowedIPs` 同时表达"谁能来"和"去哪走隧道"；
- 服务端要 `ip_forward` + NAT + FORWARD 放行；
- `wg syncconf` 热加载，别用 down/up 改配置；
- 排障四步：监听 → 握手 → 路由 → 抓包。

**练习**

1. 在同一内网两台机器上搭通 WireGuard，`ping 10.9.0.1` 成功。
2. 让客户端访问服务端背后的一个内网地址，写出你加的三条规则。
3. 加第二个客户端，用 `wg syncconf` 热加载且不断开第一个。
4. 故意把 Endpoint 端口写错，记录 `wg show` 的表现。
5. 对比同环境下 WireGuard 与 OpenVPN 的握手与传输耗时。
