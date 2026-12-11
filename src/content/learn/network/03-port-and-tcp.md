---
title: 第 3 章 · 端口与 TCP：连接是怎么建立和断开的（手把手抓一次握手）
module: 入门篇
summary: 把端口当"门牌号"看懂 ss 每一列，用 tcpdump 抓一次三次握手与四次挥手，再用 TIME_WAIT、refused、timeout 三个现象反推根因。
minutes: 75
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

## 一、先弄懂：IP 定位机器，端口定位程序

一台机器只有一个 IP，但可以同时跑 nginx(80)、SSH(22)、MySQL(3306)。**端口是进程的门牌号**：

| 概念 | 说明 |
| --- | --- |
| 监听端口 | 服务端"开门等人"，如 `0.0.0.0:80` |
| 客户端端口 | 发起方随机分配（Linux 默认 32768–60999） |
| 五元组 | 源IP、源端口、目的IP、目的端口、协议 —— **唯一标识一条连接** |
| 常用端口 | 22 SSH、80 HTTP、443 HTTPS、3306 MySQL、6379 Redis、5432 PG |

**关键**：`ss` 里看到两条 `10.0.0.10:80` 与 `10.0.0.20:51234`，是因为五元组不同，一条服务端视角、一条客户端视角。

## 二、动手 A：读懂 ss 的每一列

```bash
ss -tan
# 预期：State  Local Address:Port  Peer Address:Port
ss -ltnp
# 预期：只有 LISTEN，带 users:(("nginx",pid=...))
ss -s
# 预期：TCP: 总连接数、各状态统计
```

常用状态与含义：

| 状态 | 含义 | 正常吗 |
| --- | --- | --- |
| `LISTEN` | 等待连接 | 服务端正常 |
| `ESTAB` | 已建立 | 正常 |
| `TIME-WAIT` | 主动关闭方等待 2MSL | **正常且必要** |
| `CLOSE-WAIT` | 对端已关，本端没关 | **应用没 close，多了要查** |
| `SYN-SENT` | 发了 SYN 没回应 | 对端不通/被丢 |
| `SYN-RECV` | 收到 SYN 回了 SYN-ACK | 半连接，SYN Flood 时暴增 |
| `FIN-WAIT-2` | 已关自己方向，等对端 FIN | 长期停留说明对端没关 |

**两张表要分清**：`TIME-WAIT` 多是主动关闭的客户端（正常）；`CLOSE-WAIT` 多是应用没正确关闭 socket（代码问题）。

## 三、动手 B：抓一次三次握手

```bash
# 终端 1
sudo tcpdump -i any -n 'tcp port 80 and host 127.0.0.1' -c 10
# 终端 2
curl -s -o /dev/null http://127.0.0.1/
```

预期看到（简写）：

```
IP .51234 > .80: Flags [S],   seq 100      # 1 客户端发 SYN
IP .80 > .51234: Flags [S.],  seq 200 ack 101  # 2 服务端 SYN+ACK
IP .51234 > .80: Flags [.],   ack 201      # 3 客户端 ACK
IP .51234 > .80: Flags [P.],  length 78    # 开始传数据
```

**为什么三次不是两次**：两次无法让双方都确认"对方能收也能发"。第三次 ACK 让服务端确认客户端收到了自己的 SYN。

## 四、动手 C：抓一次四次挥手

```bash
sudo tcpdump -i any -n 'tcp port 80' -c 12 &
curl -s -o /dev/null http://127.0.0.1/
```

```
Flags [F.]   # 一方 FIN
Flags [.]    # 对方 ACK
Flags [F.]   # 对方也 FIN
Flags [.]    # 最后 ACK
```

**TIME_WAIT 就出现在主动关闭方**，等 2MSL（Linux 约 60 秒）后才释放端口。所以短连接高并发时，客户端会出现大量 TIME_WAIT —— 这是正常的，**不是故障**。

## 五、动手 D：三个现象反推根因

### 现象 1：`Connection refused`

```bash
curl -sS http://127.0.0.1:9999/
# 预期：Failed to connect ... Connection refused
```

含义：**包到了主机，但该端口没人监听**，内核直接回 RST。

```bash
ss -ltnp | grep 9999    # 空
```

### 现象 2：`Connection timed out`

```bash
timeout 5 curl -sS http://10.0.0.99:80/
# 预期：超时
```

含义：**包被丢弃，没有任何回应**。常见于防火墙 DROP、路由不通、对端宕机。

### 现象 3：连上但很慢

```bash
curl -sS -o /dev/null -w 'connect=%{time_connect} tls=%{time_appconnect} total=%{time_total}\n' https://example.com
```

`connect` 高 → TCP 层（网络质量/丢包）；`tls` 高 → 握手/证书/MTU；`total` 高但前两者正常 → 服务端处理慢。

### 现象 4：大量 CLOSE-WAIT

```bash
ss -tan state close-wait | wc -l
# 预期：超过几十就要查应用
```

修：应用层正确 `close()`/用连接池；不是调内核参数能解决的。

## 六、动手 E：端口占用与释放

```bash
sudo ss -ltnp | grep :8080
# 预期：users:(("java",pid=1234,...))
# 确认后可停服务
sudo kill -TERM 1234
ss -ltnp | grep :8080    # 应消失
```

**TIME_WAIT 占端口**时不要急着调 `tcp_tw_reuse`，先分清是服务端还是客户端、是不是大量短连接。

## 七、判据表

| 现象 | 层 | 证据 | 处理 |
| --- | --- | --- | --- |
| `refused` | 端口 | `ss -ltnp` 无对应监听 | 启服务/改端口 |
| `timeout` | 网络/防火墙 | `tcpdump` 只见 SYN 无回包 | 放行/查路由 |
| 握手成功但无响应 | 应用 | `ESTAB` 存在、日志无请求 | 查应用线程/后端 |
| 大量 `TIME-WAIT` | 正常 | 集中在客户端侧 | 用连接池，别无脑调参 |
| 大量 `CLOSE-WAIT` | 应用 | 本端未 close | 修代码 |
| 端口冲突 | 本机 | `Address already in use` | 换端口或停旧进程 |

## 八、五个坑

1. **把 `refused` 当防火墙**
   现象：改防火墙无效。
   怎么避免：refused 是"到了没人听"，timeout 才是"被丢"。

2. **一见 TIME_WAIT 就调内核**
   现象：掩盖真实问题甚至引发连接异常。
   怎么避免：先确认是正常主动关闭，再用长连接/连接池。

3. **忽略 CLOSE-WAIT**
   现象：文件描述符耗尽，服务假死。
   怎么避免：监控该状态数量，查应用 close 逻辑。

4. **只看 `netstat` 不看 `ss`**
   现象：高并发下 netstat 卡顿。
   怎么避免：用 `ss`，它直接读内核。

5. **只开监听不看监听地址**
   现象：`127.0.0.1:80` 外部访问不到。
   怎么避免：`ss -ltnp` 看是 `0.0.0.0` 还是 `127.0.0.1`。

## 九、本章要点与练习

**要点**

- IP 定位机器、端口定位程序、五元组标识连接。
- 状态要能背：LISTEN/ESTAB/TIME-WAIT/CLOSE-WAIT/SYN-SENT。
- 三次握手为了双向确认，四次挥手因为 TCP 全双工。
- `refused` = 没人听；`timeout` = 包被丢。
- TIME_WAIT 多在客户端、属正常；CLOSE-WAIT 多属应用 bug。

**练习**

1. 用 `ss -ltnp` 列出本机所有监听端口与进程，标出哪些是必要的。
2. 用 tcpdump 抓一次握手，标出 SYN / SYN-ACK / ACK 三个包。
3. 分别造出 `refused` 与 `timeout`，写出判断依据。
4. 用 `curl -w` 三段耗时定位一次慢请求，说明瓶颈在哪一层。
