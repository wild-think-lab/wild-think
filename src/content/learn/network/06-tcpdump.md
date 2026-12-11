---
title: 第 6 章 · 抓包：用 tcpdump 证明包到没到（手把手）
module: 熟练篇
summary: 从"到底是没发出还是没收到"讲起，装 tcpdump、选对网卡、用过滤表达式只看目标流量，再逐段读懂 SYN/ACK/RST 与重传，最后把抓包结果存成文件交给别人分析。
minutes: 100
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；**包名也不同**：`tcpdump` 在各发行版同名，但 Ubuntu 的 `wireshark` 是图形化，`tshark` 才是命令行。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| 权限 | root 或 `CAP_NET_RAW` | 抓包要原始套接字 |
| 工具 | `tcpdump`、`ss`、`curl` | 前者抓，后两者造流量 |
| 网卡 | 知道名字（`ens160`/`eth0`） | 选错网卡什么都抓不到 |
| 磁盘 | 少量空间 | `-w` 写文件会变大 |

```bash
sudo dnf install -y tcpdump 2>/dev/null || sudo apt install -y tcpdump
tcpdump --version 2>&1 | head -1
# 预期：tcpdump version 4.99.x
```

```bash
ip -br a
# 预期：列出网卡与 IP，例如 ens160 UP 192.168.56.10/24
```

**记下对外通信的网卡名**，下面用 `ens160` 举例，你的可能是 `eth0`。

## 一、先弄懂：抓包解决的是"证据"问题

日常排查靠猜：是不是防火墙挡了？是不是服务没起？是不是路由不通？

抓包把问题变成**可判定的证据**：

| 抓到的现象 | 结论 |
| --- | --- |
| 只有 SYN，没有 SYN-ACK | 请求出去了，回不来（防火墙/路由/服务没监听） |
| SYN 收到后回 RST | 对端没有进程在监听该端口 |
| 有请求有响应但应用仍超时 | 应用层问题（不是网络） |
| 大量重传（retransmission） | 丢包/链路质量差 |
| 三次握手正常但立刻 FIN | 对端主动关闭（可能是健康检查） |

**核心判断法**：在**客户端和服务端同时抓**，对比"发出的"和"收到的"。

### 过滤器是 tcpdump 的灵魂

不写过滤 = 抓到一堆无关流量，几百兆里找一条。

| 表达式 | 含义 |
| --- | --- |
| `host 1.2.3.4` | 与该 IP 双向通信 |
| `port 80` | 端口 80（TCP 或 UDP） |
| `tcp port 443` | 明确 TCP |
| `src host 1.2.3.4 and dst port 80` | 精确到方向 |
| `net 192.168.56.0/24` | 整个网段 |
| `not port 22` | 排除 SSH（避免抓到自己） |
| `tcp[tcpflags] & tcp-syn != 0` | 只要 SYN 包 |

**`-n` 不解析域名**（否则每行都要等 DNS，卡顿明显）；**`-nn`** 连端口也不解析。

## 二、动手 A：抓一次 HTTP 请求

### 第 1 步：起一个测试服务

```bash
docker run -d --name web -p 8080:80 nginx:1.27-alpine 2>/dev/null || true
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/
# 预期：200
```

### 第 2 步：最小可用命令

```bash
sudo tcpdump -i lo -nn 'tcp port 8080' -c 10
# 另一个终端执行：curl -sS -o /dev/null http://127.0.0.1:8080/
# 预期：10 行，能看到 127.0.0.1.xxxxx > 127.0.0.1.8080 ... Flags [S]
```

参数含义：

| 参数 | 作用 |
| --- | --- |
| `-i lo` | 指定网卡（本机回环用 `lo`） |
| `-nn` | 不解析域名和端口名 |
| `-c 10` | 抓 10 个包就停 |
| `-A` | 以 ASCII 显示内容（看 HTTP 明文） |
| `-X` | 十六进制 + ASCII |
| `-w f.pcap` | 写文件 |
| `-r f.pcap` | 读文件 |
| `-s 0` | 抓完整包（默认已足够大） |

### 第 3 步：看清三次握手

```bash
sudo tcpdump -i lo -nn -S 'tcp port 8080' -c 30 > /tmp/hs.txt &
sleep 1
curl -sS -o /dev/null http://127.0.0.1:8080/
sleep 1
cat /tmp/hs.txt
# 预期顺序：
# Flags [S]       客户端 → 服务端（SYN，seq 随机）
# Flags [S.]      服务端 → 客户端（SYN-ACK，ack=seq+1）
# Flags [.]       客户端 → 服务端（ACK）
# Flags [P.]      请求数据
# Flags [P.]      响应数据
# Flags [F.]      关闭
```

**`[S]` 是 SYN，`[.]` 是 ACK，`[P.]` 是 PSH+ACK，`[F.]` 是 FIN，`[R]` 是 RST。**

### 第 4 步：看到 RST 长什么样

```bash
sudo tcpdump -i lo -nn 'tcp port 9999' -c 5 &
sleep 1
curl -sS --max-time 2 http://127.0.0.1:9999/ || true
sleep 1
# 预期：SYN 之后立刻 Flags [R.] —— 端口没进程监听
```

**RST 的含义是"这个端口没人接"**，与"防火墙丢弃（DROP）"完全不同的表现：DROP 是**没有响应**，只有 SYN 重传。

## 三、动手 B：跨机抓包定位"到底通不通"

### 第 1 步：两端同时抓

服务端（假设 192.168.56.20）：

```bash
sudo tcpdump -i ens160 -nn 'tcp port 8080' -c 20
```

客户端（192.168.56.10）：

```bash
sudo tcpdump -i ens160 -nn 'tcp port 8080' -c 20
# 同时执行
curl -sS --max-time 5 http://192.168.56.20:8080/ -o /dev/null -w '%{http_code}\n'
```

### 第 2 步：按现象判定

| 客户端看到 | 服务端看到 | 结论 |
| --- | --- | --- |
| SYN 发出 | 什么都没收到 | 包没到（路由/防火墙 DROP/中间设备） |
| SYN 发出 | SYN 收到并回 SYN-ACK | 服务端正常，问题在回程 |
| SYN 发、收到 RST | 无（或 RST 由中间设备伪造） | 端口没监听 / 被拦截 |
| 握手正常、请求超时 | 无请求 | 应用层没收（如 backlog 满） |

### 第 3 步：看丢包与重传

```bash
sudo tcpdump -i ens160 -nn 'host 192.168.56.20 and tcp port 8080' -c 100 > /tmp/retrans.txt &
ping -c 20 -s 1400 192.168.56.20 > /dev/null 2>&1 || true
sleep 2
grep -c "retransmission" /tmp/retrans.txt || echo "无重传记录"
# 预期：重传数为 0 或很少；持续出现说明链路丢包
```

```bash
# 看 TCP 重传统计（更可靠）
nstat -az TcpRetransSegs
# 预期：一个累计值；过一段时间再看是否快速增长
```

### 第 4 步：静默丢弃 vs 拒绝

```bash
# 服务端临时 DROP 掉 8080
sudo iptables -I INPUT -p tcp --dport 8080 -j DROP
curl -sS --max-time 3 http://192.168.56.20:8080/ -o /dev/null; echo "rc=$?"
# 预期：rc=28（超时），没有任何响应

sudo iptables -D INPUT -p tcp --dport 8080 -j DROP

# 改成 REJECT
sudo iptables -I INPUT -p tcp --dport 8080 -j REJECT
curl -sS --max-time 3 http://192.168.56.20:8080/ -o /dev/null; echo "rc=$?"
# 预期：rc=7（连接被拒），立即返回
sudo iptables -D INPUT -p tcp --dport 8080 -j REJECT
```

**这就是"卡住"和"秒失败"的差别**：DROP 导致超时重试，REJECT 立即 RST。

## 四、动手 C：存文件与后续分析

### 第 1 步：写 pcap 再离线分析

```bash
sudo tcpdump -i lo -nn -w /tmp/http.pcap 'tcp port 8080' -c 50 &
sleep 1
curl -sS -o /dev/null http://127.0.0.1:8080/
sleep 1

sudo tcpdump -r /tmp/http.pcap -nn | head -5
# 预期：能回放抓到的包

ls -lh /tmp/http.pcap
# 预期：文件存在，几十 KB
```

**pcap 是标准格式**，可以拷走用 Wireshark/tshark 分析，这是"交给网络组"的正确方式。

### 第 2 步：用 tshark 看内容（可选）

```bash
sudo dnf install -y wireshark-cli 2>/dev/null || sudo apt install -y tshark
tshark -r /tmp/http.pcap -Y "http" -T fields -e http.request.method -e http.request.uri -e http.response.code 2>/dev/null | head -5
# 预期：GET  /  200
```

### 第 3 步：限制文件大小（长时间抓包必备）

```bash
sudo timeout 10 tcpdump -i lo -nn -w /tmp/rot.pcap -C 10 -W 3 'tcp port 8080'
ls -lh /tmp/rot.pcap*
# 预期：rot.pcap0/1/2，每个不超过 10MB，循环覆盖
```

| 参数 | 含义 |
| --- | --- |
| `-C 10` | 每个文件 10MB 就切 |
| `-W 3` | 最多 3 个文件（循环） |
| `-G 60` | 每 60 秒切一个 |

**生产上长时间抓包必须限制**，否则磁盘几小时打满。

### 第 4 步：抓 UDP 与 DNS

```bash
sudo tcpdump -i ens160 -nn 'udp port 53' -c 10 &
sleep 1
dig example.com > /dev/null
sleep 1
# 预期：能看到 client > dns 的查询与响应
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 抓不到任何包 | 网卡选错 / 无权限 | `ip -br a`、`sudo` |
| 只有 SYN 无响应 | 防火墙 DROP / 路由不通 | 服务端同步抓包 |
| SYN 后立刻 RST | 端口没监听 | `ss -lntp` |
| 大量 retransmission | 丢包 / 链路拥塞 | `nstat -az TcpRetransSegs` |
| 抓到流量但应用超时 | 应用层 / TLS / 证书 | `-A` 看明文、查应用日志 |
| pcap 巨大 | 没过滤、没限制 | `-c`/`-C`/`-W` |
| `tcpdump: permission denied` | 非 root 且无 capability | `sudo` 或 `setcap` |

## 六、五个坑

1. **不加过滤就抓**
   现象：文件几百兆，找一条包十分钟。
   怎么避免：`host`/`port` 精确到目标。

2. **只在一端抓**
   现象：看到发出没看到收到，却无法判断丢在哪。
   怎么避免：两端同时抓对比。

3. **以为"抓不到"就等于"没发"**
   现象：网卡错、容器网络命名空间不同。
   怎么避免：先 `ip -br a` 确认网卡，容器里进 netns 抓。

4. **长时间抓包不限大小**
   现象：磁盘满，服务挂。
   怎么避免：`-C` + `-W` + `timeout`。

5. **忘了 `-n` 导致卡顿**
   现象：每行都等反向解析，抓包像卡死。
   怎么避免：`-nn` 常开。

## 七、本章要点与练习

**要点**

- 抓包给的是"证据"，不是猜测；
- 过滤器决定可用性，`host`/`port`/`net` 三件套；
- SYN 无响应=丢；SYN 后 RST=没人听；有请求无响应=应用层；
- 两端同时抓才能定位丢在哪一段；
- 长抓必须限大小，pcap 可离线分析。

**练习**

1. 抓一次本机 HTTP 请求，标出三次握手的三个包。
2. 对未监听端口发请求，抓出 RST 并解释与 DROP 的区别。
3. 用 iptables DROP/REJECT 各造一次，比较 curl 退出码与耗时。
4. 用 `-C 10 -W 3` 抓 10 秒，观察文件轮转。
5. 把 pcap 拷到另一台机器用 tshark 统计 HTTP 状态码分布。
