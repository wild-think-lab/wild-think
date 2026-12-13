---
title: 第 3 章 · 端口与 TCP：连接是怎么建立和断开的（手把手抓一次握手）
module: 入门篇
summary: 把端口当"门牌号"看懂 ss 每一列，用 netns 造一对主机抓一次完整的三次握手与四次挥手，再用 TIME_WAIT、refused、timeout 三个现象反推根因。不需要外网、不需要 Docker。
minutes: 200
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker、不需要外网**：服务端用 `nc` 或 Python 在 netns 里起，客户端在同机另一个 netns 里连，抓包全在本地完成。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky/Alma/CentOS 8+） | `sudo dnf install -y tcpdump nmap-ncat iproute` | 推荐 |
| yum（CentOS 7） | `sudo yum install -y tcpdump nc iproute` | 已 EOL，源需换 vault |
| apt（Ubuntu/Debian） | `sudo apt update && sudo apt install -y tcpdump netcat-openbsd iproute2` | 推荐 |
| 不装 nc | 用 Python 的 `socket` 起服务与客户端 | 任何系统 |

### 四发行版差异

| 操作 | CentOS 7 | CentOS 8+/Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装包 | `yum` | `dnf` | `apt` | `apt` |
| nc 包名 | `nc`（nmap-ncat） | `nmap-ncat` | `netcat-openbsd` | `netcat-openbsd` |
| nc 监听参数 | `nc -l 8080` | `nc -l 8080` | `nc -l 8080` | `nc -l -p 8080`（部分版本） |
| 看连接 | `ss -tanp` | `ss -tanp` | `ss -tanp` | `ss -tanp` |
| 防火墙 | firewalld | firewalld | ufw | nftables |

> 不同发行版的 `nc` 参数不一致（尤其 Debian 系老版本要 `-p`）。**本章统一用 Python 起服务**，避开这个坑。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Linux 主机 | 能 `sudo`、能 `tcpdump` |
| Python 3 | 起服务与客户端 |

```bash
ss -V 2>/dev/null || echo "ss 来自 iproute2，一般自带"; python3 -V
# 预期：打印版本
```

## 一、先弄懂：端口是门牌号，TCP 是挂号信

### 端口与连接

| 概念 | 说明 |
| --- | --- |
| 端口 | 一台主机上区分不同服务的编号（0–65535） |
| 监听（LISTEN） | 服务在某个端口等人来连 |
| 连接（ESTABLISHED） | 双方已握手，可以传数据 |
| 五元组 | 源 IP、源端口、目的 IP、目的端口、协议 —— 唯一标识一条连接 |

### 三次握手与四次挥手

```text
握手：客户端 --SYN--> 服务端
      客户端 <--SYN+ACK-- 服务端
      客户端 --ACK--> 服务端           → ESTABLISHED

挥手：主动方 --FIN--> 对方
      对方 --ACK-->
      对方 --FIN-->
      主动方 --ACK-->                  → 主动方进 TIME_WAIT
```

### 三个状态决定你该查什么

| 状态 | 含义 | 典型原因 |
| --- | --- | --- |
| `LISTEN` | 有人在等 | 正常 |
| `ESTABLISHED` | 已连通 | 正常 |
| `TIME_WAIT` | 主动关闭方等 2MSL | 短连接太多，端口耗尽 |
| `SYN-SENT` 长期停留 | 对面不回 | 防火墙丢包/路由不通 |

## 二、动手 A：造一对主机并起服务

### 第 1 步：建 netns 与链路

```bash
sudo ip netns add srv
sudo ip netns add cli
sudo ip link add vs type veth peer name vc
sudo ip link set vs netns srv
sudo ip link set vc netns cli
sudo ip netns exec srv ip addr add 10.88.0.1/24 dev vs
sudo ip netns exec cli ip addr add 10.88.0.2/24 dev vc
sudo ip netns exec srv ip link set vs up
sudo ip netns exec cli ip link set vc up
sudo ip netns exec srv ip link set lo up
sudo ip netns exec cli ip link set lo up
sudo ip netns exec srv ip -br a
# 预期：vs UP 10.88.0.1/24
```

### 第 2 步：用 Python 起一个只接一次的 TCP 服务

```bash
cat > oneshot.py <<'PY'
import socket
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(('10.88.0.1', 9000))
s.listen(1)
print('listening 10.88.0.1:9000')
c, addr = s.accept()
print('accepted from', addr)
data = c.recv(1024)
print('got', data)
c.sendall(b'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')
c.close(); s.close()
print('closed')
PY
sudo ip netns exec srv python3 oneshot.py &
sleep 1
sudo ip netns exec srv ss -tanp | grep 9000
# 预期：LISTEN 0 1 10.88.0.1:9000 ... users:(("python3",...))
```

| ss 列 | 含义 |
| --- | --- |
| `State` | LISTEN / ESTABLISHED / TIME-WAIT |
| `Recv-Q` | 已到但应用没读的字节 |
| `Send-Q` | 已发但未被确认的字节（LISTEN 时是 backlog 上限） |
| `Local Address:Port` | 本端 |
| `Peer Address:Port` | 对端 |

### 第 3 步：客户端连上去并抓包

```bash
sudo ip netns exec cli tcpdump -i vc -n -c 20 'tcp port 9000' &
sleep 1
sudo ip netns exec cli python3 - <<'PY'
import socket
s = socket.socket(); s.connect(('10.88.0.1', 9000))
s.sendall(b'GET / HTTP/1.0\r\n\r\n')
print(s.recv(1024))
s.close()
PY
# 预期：抓到 [S] → [S.] → [.] → [P.] → [.] → [F.] → [.] → [F.] → [.]
```

### 第 4 步：读出握手与挥手

| 抓到的标志 | 是什么 |
| --- | --- |
| `Flags [S]` | SYN，客户端发起 |
| `Flags [S.]` | SYN+ACK，服务端同意 |
| `Flags [.]` | 纯 ACK |
| `Flags [P.]` | 带数据的 ACK |
| `Flags [F.]` | FIN，开始关闭 |

```bash
sudo ip netns exec cli ss -tan | grep 9000
# 预期：可能出现 TIME-WAIT（客户端主动关闭后）
```

## 三、动手 B：用三个现象反推根因

### 第 1 步：Connection refused（到了但没人听）

```bash
sudo ip netns exec cli python3 -c "import socket;socket.create_connection(('10.88.0.1',9001),timeout=2)" 2>&1 | tail -1
# 预期：ConnectionRefusedError: [Errno 111] Connection refused
sudo ip netns exec srv ss -tan | grep 9001 || echo "9001 没有监听"
# 预期：9001 没有监听
```

> refused 说明包到了、内核回了 RST。**查服务有没有起、有没有绑对地址**，不是查防火墙。

### 第 2 步：timeout（包被丢）

```bash
sudo ip netns exec srv iptables -A INPUT -p tcp --dport 9000 -j DROP 2>/dev/null || \
sudo ip netns exec srv nft add rule inet filter input tcp dport 9000 drop
timeout 4 sudo ip netns exec cli python3 -c "import socket;socket.create_connection(('10.88.0.1',9000),timeout=3)" 2>&1 | tail -1
# 预期：TimeoutError（等满 3 秒）
```

| 现象 | 说明 | 查什么 |
| --- | --- | --- |
| refused | 到达但对端拒绝 | 服务/监听地址 |
| timeout | 包被丢/路由不通 | 防火墙、路由、安全组 |

### 第 3 步：清理掉丢包规则

```bash
sudo ip netns exec srv iptables -D INPUT -p tcp --dport 9000 -j DROP 2>/dev/null
sudo ip netns exec srv iptables -L INPUT -n 2>/dev/null | head -3
# 预期：规则已无 DROP 9000（或用 nft 删除对应 rule）
```

### 第 4 步：造 TIME_WAIT 并观察

```bash
sudo ip netns exec srv python3 - <<'PY' &
import socket
s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(('10.88.0.1', 9100)); s.listen(50)
for _ in range(20):
    c, _a = s.accept(); c.close()
s.close()
PY
sleep 1
sudo ip netns exec cli python3 - <<'PY'
import socket
for _ in range(20):
    s = socket.create_connection(('10.88.0.1', 9100)); s.close()
print('done')
PY
sleep 1
sudo ip netns exec cli ss -tan state time-wait | wc -l
# 预期：约 20 —— 客户端主动关闭，留下 TIME_WAIT
```

| 结论 | 说明 |
| --- | --- |
| TIME_WAIT 在主动关闭方 | 谁先 close 谁等 2MSL |
| 大量 TIME_WAIT | 短连接太多，考虑连接池/长连接 |
| 不要盲目调 `tcp_tw_reuse` | 先改架构，再谈内核参数 |

## 四、动手 C：端口与连接一览

### 第 1 步：看清端口占用

```bash
sudo ss -tlnp | head -5
# 预期：列出所有监听端口与进程
sudo ss -tan state established | wc -l
# 预期：当前已建立连接数
```

### 第 2 步：端口范围与耗尽的判断

```bash
cat /proc/sys/net/ipv4/ip_local_port_range
# 预期：32768 60999（约 2.8 万个可用本地端口）
sudo ip netns exec cli ss -tan state time-wait | wc -l
# 若接近 2.8 万 → 短连接把本地端口耗尽了
```

| 指标 | 阈值 | 含义 |
| --- | --- | --- |
| TIME_WAIT 数 | > 2 万 | 短连接过多 |
| ESTABLISHED 数 | 接近 `somaxconn` | 连接堆积 |
| `Recv-Q` 持续涨 | > 0 且不降 | 应用读得慢 |

### 第 3 步：清理

```bash
sudo ip netns del srv; sudo ip netns del cli
sudo ip link del vs 2>/dev/null
sudo ip netns list
# 预期：无输出
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| refused | 服务没起/绑错地址 | `ss -tlnp` 有无该端口 |
| timeout | 防火墙丢包/路由不通 | 抓包有无 SYN、有无回包 |
| 连上就断 | 应用主动关或超时配置 | 应用日志、`ss` 状态 |
| TIME_WAIT 暴涨 | 短连接过多 | `ss -tan state time-wait` |
| 半开连接多 | 对端不回 FIN | `ss -tan state fin-wait-1` |
| 端口耗尽 | 本地端口用尽 | `/proc/sys/net/ipv4/ip_local_port_range` |
| `Recv-Q` 不降 | 应用处理慢 | 应用 CPU/线程 |

## 六、五个坑

1. **把 refused 当防火墙**
   现象：改完防火墙还是不通。
   怎么避免：refused = 到了没人听；timeout 才是被丢。

2. **只抓一端**
   现象：看不到回包，误判"对方没回"。
   怎么避免：两端都抓，或在中间设备抓。

3. **TIME_WAIT 一多就改内核参数**
   现象：掩盖了短连接问题。
   怎么避免：先上连接池，再看参数。

4. **服务绑 127.0.0.1**
   现象：本机通，外部不通。
   怎么避免：`ss -tlnp` 确认绑的是 `0.0.0.0` 或实际网卡地址。

5. **忘记 `-n` 导致解析卡顿**
   现象：抓包输出慢半拍。
   怎么避免：`tcpdump -n`、`ss -n`。

## 七、本章要点与练习

**要点**

- 五元组唯一标识一条连接；
- 握手 SYN/SYN-ACK/ACK，挥手 FIN/ACK/FIN/ACK；
- refused 是"到了没人听"，timeout 是"包被丢"；
- TIME_WAIT 在主动关闭方，暴涨说明短连接多；
- 判断端口问题先 `ss -tlnp`，再抓包。

**练习**

1. 造两个 netns，用 `oneshot.py` 起服务，抓出三次握手三个包。
2. 分别造一个 refused 与一个 timeout，写出排查路径差异。
3. 起 20 个短连接，用 `ss` 数 TIME_WAIT，解释它在哪一端。
4. 查 `/proc/sys/net/ipv4/ip_local_port_range`，算出你机器最多能开多少并发短连接。
5. 清理 netns，用 `ip netns list` 确认。
