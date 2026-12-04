---
title: Wireshark 显示过滤速查
summary: 抓包与显示过滤表达式、TCP 握手挥手、重传零窗口乱序判读、流追踪与 HTTPS 解密，附现场抓包组合与坑。
group: 网络
order: 4
tags: [tcpdump, Wireshark, 抓包]
---

### 基础命令

```bash
tcpdump -i eth0 host 10.0.0.5          # 只抓与该主机相关的包
tcpdump -i eth0 port 8080                # 按端口抓
tcpdump -i any port 443 -n              # any 抓所有网卡，-n 不做域名解析
tcpdump -i eth0 -s 0 -w cap.pcap port 8080   # -s 0 抓完整包，写入 pcap
tcpdump -i eth0 -C 100 -W 5 -w cap.pcap      # 每 100MB 滚动，共留 5 个
tcpdump -i eth0 'tcp[tcpflags] & (tcp-syn|tcp-fin) != 0'  # 只看 SYN/FIN
```

```bash
# 离线包用 tshark 做显示过滤与统计
tshark -r cap.pcap -Y "tcp.analysis.retransmission"   # 列出重传包
tshark -r cap.pcap -Y "http.request.method == POST"  # 显示过滤
tshark -r cap.pcap -T fields -e ip.src -e tcp.stream | head
```

抓包前先分清两层过滤器：BPF 写在 tcpdump 命令行，决定**抓什么**；Wireshark/tshark 的显示过滤在抓完后筛选，决定**看什么**。先抓对范围，再谈看得懂。

### 显示过滤表达式

```
ip.addr == 10.0.0.5                 # 源或目的是该 IP
tcp.port == 8080                    # 源或目的端口
http.request.method == "POST"       # HTTP 请求方法
http.response.code >= 500           # 响应码区间
dns.qry.name contains "example"     # 域名包含片段
tls.handshake.type == 1             # ClientHello
tcp.analysis.retransmission         # 重传标记
tcp.analysis.zero_window            # 接收方通告零窗口
tcp.flags.syn == 1 and tcp.flags.ack == 0   # 纯 SYN
tcp.stream eq 3                     # 只看第 3 条 TCP 流
```

组合用 `and / or / not`；地址与端口字段用 `==`，模糊匹配用 `contains`、`matches`。一条表达式先在小范围内验证能出包，再放大条件。

### 常用组合

```bash
# ① 服务端抓包复现：先粗抓主机与端口，保留 20–60 秒再停
tcpdump -i any -n -s 0 -w /tmp/cap.pcap host 10.0.0.5 and port 8080

# ② 连不上：看有没有 SYN，再看回 SYN,ACK 还是 RST
tshark -r cap.pcap -Y "tcp.flags.syn == 1" -T fields -e ip.src -e ip.dst -e tcp.flags

# ③ 算重传率：重传包数除以 TCP 总包数
tshark -r cap.pcap -Y "tcp.analysis.retransmission" | wc -l
tshark -r cap.pcap -Y "tcp" | wc -l

# ④ 定位到一条完整对话：按流编号追踪，再回包看请求与响应
tshark -r cap.pcap -Y "tcp.stream eq 3" -T fields -e frame.number -e tcp.len

# ⑤ HTTPS 解密：浏览器导出密钥日志，Wireshark 载入后看明文
export SSLKEYLOGFILE=/tmp/sslkey.log
# 抓包后在 Preferences → Protocols → TLS → (Pre)-Master-Secret log 选该文件

# ⑥ 按会话统计 Top 通信对端与包量，先把范围收窄到可疑主机
tshark -r cap.pcap -q -z conv,tcp | head -20
```

### 输出怎么读

```
三次握手：SYN → SYN,ACK → ACK
四次挥手：FIN → ACK → FIN → ACK
```

- 只有 SYN、没有任何响应：对端没监听或防火墙静默丢包。
- SYN 后回 RST：端口没开或服务主动拒绝。
- SYN 后回 ICMP unreachable：路由不可达。
- `tcp.analysis.retransmission`：同一段数据被发多次，多半是丢包或对端没及时回 ACK；配合 `tcp.analysis.ack_lost_segment` 判断是网络丢包还是对端慢。
- `zero_window`：接收方缓冲区满、通告窗口为 0，指向应用读得慢，不是网络问题。
- `out-of-order`：序号不连续，常见于多路径或负载均衡不同链路；只要最终都到达、重传不增加，通常无害。
- 握手耗时：SYN 与 SYN,ACK 的时间差约等于一次 RTT；首字节时间看请求发出到响应头返回的间隔。

### 握手与连接状态

```
SYN_SENT   本机发了 SYN 等待应答
SYN_RCVD   收到 SYN 回了 SYN,ACK 等待 ACK
ESTABLISHED  握手完成
FIN_WAIT / CLOSE_WAIT  挥手过程中
TIME_WAIT  主动关闭方停留，端口未释放
```

`TIME_WAIT` 大量堆积会占端口，偶发连接耗尽时要结合连接数与短连接频次判断。看到对端先发 FIN 说明是对方主动关闭，本机被动关闭对应 `CLOSE_WAIT`；长期停在 `CLOSE_WAIT` 通常是应用没正确关连接。

| 包现象 | 初步判断 | 下一步 |
| --- | --- | --- |
| 只有 SYN 无响应 | 未监听或被防火墙静默丢弃 | 查端口监听与安全组策略 |
| SYN → RST | 端口关闭或服务拒绝 | 确认服务进程与端口绑定 |
| SYN → ICMP unreachable | 路由不可达 | 查网关与回程路由 |
| 重传持续增长 | 丢包或对端 ACK 慢 | 分清网络丢包与后端处理慢 |
| zero_window | 接收应用读不动 | 查后端缓冲与处理速度 |

### HTTPS 与 HTTP/2 限制

- HTTPS 默认抓不到明文：浏览器可经 `SSLKEYLOGFILE` 导出密钥供 Wireshark 解密；服务端私钥只对 RSA 密钥交换可行，ECDHE 前向保密场景拿私钥解不开。
- HTTP/2 是二进制帧，要 Wireshark 解析，tcpdump 裸看是乱码；过滤器用 `http2`，看 streams、HEADERS 帧与 RST_STREAM（对端取消）。
- 解密失败先确认密钥日志在握手前就已导出、时间线覆盖了目标连接，再怀疑协议版本不支持。

性能问题按四段定位：延迟高先看握手耗时与首字节时间；吞吐低看窗口大小与丢包；连接多统计 `TIME_WAIT` 数量与端口耗尽；偶发失败对准重传与 RST 出现的时间点和目标主机。先在 IO 图看整体抖动时段，再回到对应会话逐包看，比在整包里翻要快。

### 五个坑

1. **生产抓包不限量**：tcpdump 不设 `-C/-W` 会把磁盘写满，CPU 与磁盘都被抓包吃掉；现场先给滚动文件与数量上限。
2. **在错误的网络命名空间抓**：容器流量要进对应 netns（`nsenter` 或 `--net=container`），在宿主网卡抓不到容器内部流量。
3. **抓 `any` 看到重复包**：进出各计一次，统计流量或连接数时要按方向去重，不能直接把包数当请求数。
4. **把零窗口当网络丢包**：zero window 是接收方应用读不动，根因在后端处理速度，去调网络链路不会改善。
5. **ECDHE 场景拿私钥强解**：前向保密下会话密钥由临时握手生成，私钥只能解历史静态 RSA 会话；解不开就走密钥日志方案，不要反复换私钥尝试。
