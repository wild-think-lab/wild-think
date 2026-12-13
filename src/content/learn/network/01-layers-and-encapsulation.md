---
title: 第 1 章 · 网络到底在传什么：分层与封装（手把手看懂一个包）
module: 入门篇
summary: 用四层模型解释"一个请求怎么被一层层包起来"，再用 network namespace 造两台虚拟主机，亲手 ping 通、抓包看到 Ethernet/IP/ICMP 三层头，最后测出真实 MTU。全程不需要外网、不需要 Docker。
minutes: 190
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker、不需要第二台机器、不需要外网**：本章用 Linux 自带的 `ip netns` 在**一台机器内**造两台"虚拟主机"，用 `veth` 连线，抓包、改 MTU、断线都能复现。

### 装法：四条路线，按你的系统选一条

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky/Alma/CentOS 8+） | `sudo dnf install -y tcpdump traceroute ipcalc` | 推荐 |
| yum（CentOS 7） | `sudo yum install -y tcpdump traceroute ipcalc` | 已 EOL，源要换 vault |
| apt（Ubuntu/Debian） | `sudo apt update && sudo apt install -y tcpdump traceroute ipcalc` | 推荐 |
| 二进制（无法装包时） | 拷 `tcpdump` 静态包解压到 `/usr/local/bin` | 离线/受限环境 |

### 四发行版差异（本章会踩到的点）

| 操作 | CentOS 7 | CentOS 8+/Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装包 | `yum` | `dnf` | `apt` | `apt` |
| ping 包名 | `iputils` | `iputils` | `iputils-ping` | `iputils-ping` |
| dig 包名 | `bind-utils` | `bind-utils` | `dnsutils` | `dnsutils` |
| 默认防火墙 | firewalld | firewalld | ufw | 无（nftables） |
| 注意 | 源已进 vault，需换 baseurl | 正常 | 正常 | 正常 |

> CentOS 7 已于 2024-06-30 EOL，`yum install` 报 `Cannot find a valid baseurl` 时，把 `/etc/yum.repos.d/CentOS-Base.repo` 的 `mirrorlist` 换成 `baseurl=https://vault.centos.org/7.9.2009/os/$basearch/`。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Linux 主机 | 能 `sudo`，内核 ≥3.10（netns 可用） |
| 至少一个网卡 | 只用于对照，实验本身不需要联网 |
| 4 个包 | tcpdump / traceroute / ipcalc / iproute2 |

```bash
ip -V; tcpdump --version | head -1; which ipcalc traceroute
sudo ip netns list
# 预期：打印版本；netns 列表为空（还没建）
```

## 一、先弄懂：分层是为了"各管一段"

### 四层各管什么

| 层 | 干什么 | 典型协议 | 排错时看什么 |
| --- | --- | --- | --- |
| 应用层 | 业务语义 | HTTP、DNS、SSH | 请求什么、返回什么 |
| 传输层 | 端到端、端口 | TCP、UDP | 端口、可靠性、顺序 |
| 网络层 | 跨网寻址与路由 | IP、ICMP | IP 地址、路由、TTL |
| 链路层 | 同一段链路上传输 | Ethernet、ARP | MAC、MTU |

### 封装：一层套一层

```text
[ Ethernet 头 | IP 头 | TCP/UDP 头 | 应用数据 | Ethernet 尾 ]
    链路层        网络层    传输层        应用层
```

- 每层只加自己的头，接收端逐层拆；
- **交换机看 MAC，路由器看 IP，服务端看端口** —— 谁看哪层，就决定了谁能挡你；
- 一帧能装多少由 **MTU** 定，以太网默认 1500 字节，超了要么分片要么丢。

### 一个必背换算

```text
ping -s 1472  + 8 字节 ICMP 头 + 20 字节 IP 头 = 1500
所以"1472 通、1473 不通"就是标准 1500 MTU 的证据
```

## 二、动手 A：先造两台虚拟主机并 ping 通

### 第 1 步：建两个 namespace 和一根网线

```bash
sudo ip netns add moon
sudo ip netns add mars
sudo ip link add veth-moon type veth peer name veth-mars
sudo ip link set veth-moon netns moon
sudo ip link set veth-mars netns mars
# 预期：无输出即成功
```

| 命令 | 做了什么 |
| --- | --- |
| `ip netns add` | 造一个独立的网络栈（相当于一台主机） |
| `ip link add ... type veth` | 造一对"虚拟网线"，两头各插一个口 |
| `ip link set ... netns` | 把网线一头插进对应主机 |

### 第 2 步：配地址并起链路

```bash
sudo ip netns exec moon ip addr add 10.99.0.1/24 dev veth-moon
sudo ip netns exec mars ip addr add 10.99.0.2/24 dev veth-mars
sudo ip netns exec moon ip link set veth-moon up
sudo ip netns exec mars ip link set veth-mars up
sudo ip netns exec moon ip link set lo up
sudo ip netns exec mars ip link set lo up
sudo ip netns exec moon ip -br a
# 预期：veth-moon  UP  10.99.0.1/24；lo UP 127.0.0.1/8
```

> 忘了起 `lo` 是常见坑：后面抓包看到 `127.0.0.1` 不通，就是 lo 没 up。

### 第 3 步：ping 通并读三个字段

```bash
sudo ip netns exec moon ping -c4 10.99.0.2
# 预期：
# 64 bytes from 10.99.0.2: icmp_seq=1 ttl=64 time=0.045 ms
# 4 packets transmitted, 4 received, 0% packet loss
```

| 字段 | 含义 | 异常说明什么 |
| --- | --- | --- |
| `icmp_seq` | 序号 | 跳号 = 丢包 |
| `ttl` | 还能过几个路由器 | 同网段直连是 64；递减说明经过了路由 |
| `time` | 往返时延 | 同机 veth 应 <1ms，偏大说明有排队 |

### 第 4 步：看 ARP，理解"同网段靠 MAC"

```bash
sudo ip netns exec moon ip neigh
# 预期：10.99.0.2 dev veth-moon lladdr 5e:... REACHABLE
sudo ip netns exec moon ping -c1 10.99.0.3
# 预期：Destination Host Unreachable（同网段没这个地址，ARP 无人应答）
```

| 报错 | 层 | 说明 |
| --- | --- | --- |
| `Destination Host Unreachable` | 链路/ARP | 同网段对端不存在 |
| `Network is unreachable` | 网络层 | 没有路由/地址 |

## 三、动手 B：抓包看见三层头

### 第 1 步：一边抓、一边 ping

```bash
sudo ip netns exec mars tcpdump -i veth-mars -n -c 4 icmp &
sleep 1
sudo ip netns exec moon ping -c2 10.99.0.2
# 预期：
# IP 10.99.0.1 > 10.99.0.2: ICMP echo request, id 1234, seq 1, length 64
# IP 10.99.0.2 > 10.99.0.1: ICMP echo reply,   id 1234, seq 1, length 64
```

### 第 2 步：加 `-e` 看链路层

```bash
sudo ip netns exec mars tcpdump -i veth-mars -n -e -c 2 icmp &
sleep 1
sudo ip netns exec moon ping -c1 10.99.0.2
# 预期：每行开头多出 "5e:xx:xx:xx:xx:xx > 6a:xx:xx:xx:xx:xx, ethertype IPv4 (0x0800), length 98"
```

| 抓到的部分 | 属于哪层 |
| --- | --- |
| `5e:.. > 6a:.., ethertype IPv4` | 链路层（Ethernet 头） |
| `IP 10.99.0.1 > 10.99.0.2` | 网络层（IP 头） |
| `ICMP echo request, length 64` | 传输/应用侧语义 |

### 第 3 步：看到 98 字节怎么来的

```bash
# 98 = 14（以太网头）+ 20（IP 头）+ 8（ICMP 头）+ 56（ICMP 数据）
python3 -c "print(14+20+8+56)"
# 预期：98
```

> 能对上这个数字，说明你真的看懂了封装，而不是背概念。

## 四、动手 C：测 MTU 与分片

### 第 1 步：先看当前 MTU

```bash
sudo ip netns exec moon ip link show veth-moon | head -1
# 预期：... mtu 1500 ...
```

### 第 2 步：不许分片，找上限

```bash
sudo ip netns exec moon ping -c2 -M do -s 1472 10.99.0.2
# 预期：通（1472+8+20=1500）
sudo ip netns exec moon ping -c2 -M do -s 1473 10.99.0.2
# 预期：ping: local error: message too long, mtu=1500
```

### 第 3 步：把 MTU 改小，复现"小包通大包不通"

```bash
sudo ip netns exec moon ip link set veth-moon mtu 1400
sudo ip netns exec mars ip link set veth-mars mtu 1400
sudo ip netns exec moon ping -c2 -M do -s 1372 10.99.0.2
# 预期：通（1372+8+20=1400）
sudo ip netns exec moon ping -c2 -M do -s 1472 10.99.0.2
# 预期：local error: message too long, mtu=1400
```

| 现象 | 真实场景对应 |
| --- | --- |
| SSH 能登录，传大文件卡死 | MTU 不匹配（隧道/VPN 常见） |
| 网页首屏打不开，API 正常 | PMTU 黑洞 |
| 小包 ping 通，大包不通 | 中间设备 MTU 更小 |

### 第 4 步：清理

```bash
sudo ip netns del moon; sudo ip netns del mars
sudo ip netns list
# 预期：无输出（清干净了）
```

## 五、判据表

| 现象 | 层 | 先看什么 |
| --- | --- | --- |
| `Network is unreachable` | 网络层 | `ip route` 有没有默认路由 |
| `Destination Host Unreachable` | 链路/ARP | 同网段对端在不在、`ip neigh` |
| `Connection refused` | 传输层 | 主机可达但端口没监听 |
| `Connection timed out` | 传输/防火墙 | 包被丢，端口无响应 |
| 小包通大包不通 | 链路 MTU | `ping -M do -s` |
| ttl 不是 64 | 网络层 | 经过了 N 个路由器 |
| 抓包看不到包 | 抓错接口 | `ip -br a` 确认接口名 |

## 六、五个坑

1. **ping 不通就断定"网络挂了"**
   现象：对端禁 ICMP，服务其实正常。
   怎么避免：用端口探测 `timeout 3 bash -c 'cat < /dev/null > /dev/tcp/10.99.0.2/80'`。

2. **忘记起 lo**
   现象：本机回环都不通，抓包看到 127.0.0.1 失败。
   怎么避免：建完 netns 立刻 `ip link set lo up`。

3. **抓包不带过滤**
   现象：刷屏，关键包被冲掉。
   怎么避免：`-c` 限条数 + `icmp`/`host`/`port` 过滤。

4. **把 refused 当防火墙**
   现象：改完防火墙还是不通。
   怎么避免：refused = 到了但没人听；timeout 才是被丢。

5. **改 MTU 只改一头**
   现象：还是不通，或只有单向通。
   怎么避免：链路两端都改，且用 `-M do` 验证。

## 七、本章要点与练习

**要点**

- 四层各管一段，排错从下往上，每层一条命令证伪；
- 封装是逐层加头，98 字节 = 14+20+8+56；
- 同网段靠 ARP/MAC，跨网段靠路由/IP；
- `ping -M do -s` 是测 MTU 的唯一可靠办法；
- tcpdump 加 `-e` 才能同时看到链路层与网络层。

**练习**

1. 造一对 netns，配 `10.99.0.1/24` 与 `10.99.0.2/24`，ping 通并记录 TTL。
2. 用 `tcpdump -e` 抓 2 个包，指出 Ethernet 头、IP 头、ICMP 头各占多少字节。
3. 把 MTU 改成 1400，测出最大可通 `-s` 值，写出换算。
4. 造一个 `Destination Host Unreachable`，说明它和 `timeout` 的区别。
5. 清掉 netns，用 `ip netns list` 确认无残留。
