---
title: 第 1 章 · 网络到底在传什么：分层与封装（手把手看懂一个包）
module: 入门篇
summary: 用四层模型解释"一个网页请求怎么被一层层包起来"，再用 ping、traceroute、tcpdump 亲手看见封装、TTL 与时延，最后把现象对应到层。
minutes: 70
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **主机**：一台 Linux（虚拟机即可），能 `sudo`
- **网络**：至少一块网卡、一个网关；想练双机互通可再开一台虚拟机
- **工具**：`iproute2`（`ip`/`ss` 自带）、`tcpdump`、`dig`（`bind-utils`/`dnsutils`）、`ipcalc`
- **前置章节**：[第 1 章](/wild-think/learn/network/01-layers-and-encapsulation/) 已跑过 ping 与抓包

**装工具**：`sudo dnf install -y tcpdump bind-utils ipcalc` 或 `sudo apt install -y tcpdump dnsutils ipcalc`。

> 抓包需要 root；在容器里抓包要加 `--cap-add=NET_ADMIN --net=host`，否则看不到宿主流量。

## 一、先弄懂：分层是为了"各管一段"

TCP/IP 四层，从上到下：

| 层 | 干什么 | 典型协议 | 关注的东西 |
| --- | --- | --- | --- |
| 应用层 | 业务语义 | HTTP、DNS、SSH | 请求什么、返回什么 |
| 传输层 | 端到端、端口 | TCP、UDP | 端口、可靠性、顺序 |
| 网络层 | 跨网寻址与路由 | IP、ICMP | IP 地址、路由、TTL |
| 链路层 | 同一段链路上传输 | Ethernet、ARP | MAC 地址、MTU |

**为什么分层能帮你排错**：每层有独立的证据。网页打不开时，先确认链路通不通（ping）、再看端口通不通（TCP）、再看应用返回什么（HTTP）——**从下往上查，每层都能证伪**。

## 二、先弄懂：封装（encapsulation）

发一个 HTTP 请求，数据是这样一层层套起来的：

```
[ Ethernet 头 | IP 头 | TCP 头 | HTTP 数据 | Ethernet 尾 ]
      链路层      网络层   传输层     应用层
```

- 每层加自己的头（header），接收端逐层拆开（解封装）；
- **每层的头只给自己的对端看**：交换机看 MAC，路由器看 IP，服务端看端口；
- **MTU（最大传输单元）** 通常是 1500 字节，超过就要分片 —— 这就是"小包通、大包不通"的根源。

一个必背的换算：`ping -s 1472` + 8 字节 ICMP 头 + 20 字节 IP 头 = 1500。

## 三、动手 A：用 ping 看网络层

```bash
ping -c4 223.5.5.5
# 预期：
# 64 bytes from 223.5.5.5: icmp_seq=1 ttl=115 time=12.3 ms
# 4 packets transmitted, 4 received, 0% packet loss
```

三个字段的读法：

| 字段 | 含义 | 异常说明什么 |
| --- | --- | --- |
| `icmp_seq` | 序号 | 有跳号 = 丢包 |
| `ttl` | 还能经过几个路由器 | 从 64/128/255 递减，可粗略推跳数 |
| `time` | 往返时延 | 波动大 = 链路拥塞；稳定偏高 = 物理距离 |

```bash
# 看完整路由路径
traceroute -n 223.5.5.5 2>/dev/null || tracepath -n 223.5.5.5
# 预期：逐跳 IP 与三段时延；某跳后全是 * 说明被过滤或断了
```

## 四、动手 B：用 tcpdump 亲眼看见封装

```bash
sudo tcpdump -i any -n -c 5 icmp
# 另一个终端 ping 一下
# 预期：每行 IP 223.5.5.5 > x.x.x.x: ICMP echo request, id ..., seq 1, length 64
```

看一个 DNS 查询（应用层 + UDP）：

```bash
sudo tcpdump -i any -n -c 5 udp port 53
# 另开终端：dig www.baidu.com
# 预期：能看到 A? www.baidu.com. 的查询与应答
```

看 TCP 三次握手：

```bash
sudo tcpdump -i any -n -c 10 'tcp port 80 and host example.com'
curl -sI http://example.com >/dev/null
# 预期：先看到 [S] → [S.] → [.]，这就是 SYN / SYN-ACK / ACK
```

**能看懂这三个抓包，网络排障就有了"眼睛"**，不再靠猜。

## 五、动手 C：把现象对应到层

```bash
# 1 链路/本机地址
ip -br a
# 2 网关与路由（网络层）
ip route
ping -c2 <网关>
# 3 端口（传输层）
timeout 3 bash -c 'cat < /dev/null > /dev/tcp/example.com/80' && echo tcp-open
# 4 应用层
curl -sS -o /dev/null -w '%{http_code} %{time_connect} %{time_total}\n' http://example.com
```

四个命令依次给出"我有没有地址、能不能出网、端口开不开、应用给不给数据"。

## 六、动手 D：MTU 与分片

```bash
# 不许分片，测最大可通包
ping -c2 -M do -s 1472 223.5.5.5
# 通 = 链路 1500
ping -c2 -M do -s 1400 223.5.5.5
# 若 1472 不通、1400 通，说明实际 MTU 在 1400~1500 之间
```

现象特征：**SSH 能登录但一执行大命令就卡、网页首屏打不开、VPN 里传大文件失败**，几乎都是 MTU。

## 七、判据表

| 现象 | 层 | 证据 |
| --- | --- | --- |
| `Network is unreachable` | 网络层 | `ip route` 无默认网关 |
| `Destination Host Unreachable` | 链路/ARP | 同网段对端不在线 |
| `Connection refused` | 传输层 | 端口没监听，但主机可达 |
| `Connection timed out` | 传输层/防火墙 | 包被丢，端口无响应 |
| `Could not resolve host` | 应用层（DNS） | `dig` 无应答 |
| 小包通大包不通 | 链路层 MTU | `ping -M do -s` |
| 时延高但 0 丢包 | 链路质量 | `mtr` 看逐跳 |

## 八、五个坑

1. **ping 不通就断定"网络挂了"**
   现象：对端禁 ICMP，但服务正常。
   怎么避免：用端口探测（`/dev/tcp`、`nc -zv`）代替。

2. **忽略 TTL 推断跳数的局限**
   现象：算错路径长度。
   怎么避免：用 `traceroute`/`mtr` 实测。

3. **认为分片是"自动就好了"**
   现象：大包被丢，应用超时。
   怎么避免：测 MTU，必要时调小接口 MTU。

4. **抓包不带过滤条件**
   现象：输出刷屏，抓不到关键包。
   怎么避免：`-c` 限数量 + `host/port` 过滤。

5. **把 `Connection refused` 当成防火墙**
   现象：改了防火墙还是不通。
   怎么避免：refused 是"到了但没人听"，timeout 才是"包被丢"。

## 九、本章要点与练习

**要点**

- 四层各管一段：应用语义、端口与可靠性、IP 与路由、链路与 MTU。
- 封装是逐层加头，MTU 1500 决定何时分片。
- ping 看 seq/TTL/time 三个字段；traceroute 看逐跳。
- tcpdump 能看见 SYN、DNS 查询这些"证据"。
- 排错从下往上，每层用一条命令证伪。

**练习**

1. 用 `ping -c4` 记录 seq、TTL、time，解释 TTL 为什么不是 64。
2. 用 tcpdump 抓一次 DNS 查询和一次 TCP 握手，标出各层的头。
3. 用 `ping -M do -s` 找出你链路的真实 MTU，并解释 1472 的来历。
4. 造一个 `Connection refused` 与一个 `timeout`，写出两者的区别与排查路径。
