---
title: 网络排障命令速查
summary: 从链路、地址、路由、DNS、端口到抓包的分层排障手势，含接口计数判断、连接状态解读、分段耗时定位与五个常见误判。
group: 网络
order: 3
tags: [网络, 排障, tcpdump, DNS]
---

### 先按层走，别乱猜

排障从上到下分层收敛：物理链路先通不通，再看二层地址解析，然后三层路由，四层端口，最后才是应用和 DNS。跳层直接看应用日志，往往在错误的层次上浪费时间。

```text
L1 网线/光模块 → ip link：有没有 UP，有没有 CRC 错误
L2 ARP/MAC     → ip neigh：地址解析是否完整
L3 IP/路由     → ip addr、ip route、traceroute、mtr
L4 端口        → ss -lntp、nc、/dev/tcp
L7 应用/DNS    → dig、curl -v
```

### 基础命令

```bash
ip -br link                    # 一眼看所有网卡与 UP/DOWN 状态
ip -br addr                    # 简洁版地址表，看 IP 与掩码
ip -s link show eth0           # 收发包、错误、丢包计数
ethtool eth0                   # 速率、双工、链路状态
ethtool -S eth0 | grep -i err  # 硬件级错误计数器
ip route                       # 路由表
ip route get 8.8.8.8           # 目标走哪条路由、从哪个源地址出去
ip neigh                       # ARP 表；incomplete 说明二层不通
```

接口计数里 `errors` 和 `dropped` 持续增长，先查物理层、网线、光模块和交换机端口，不要急着在应用层找原因。`ip route get` 是排查"多网卡走错出口"最好用的一条：它直接给出选出来的出接口和源 IP。

### 常用组合

```bash
# ① 主机到目标不通：按链路 → 路由 → 端口 → DNS 逐层往下
ip -br addr
ip route get 10.0.0.5
mtr -n -c 20 10.0.0.5          # 看丢包发生在哪一跳
nc -vz 10.0.0.5 443
curl -v --connect-timeout 3 https://10.0.0.5/

# ② 网页打不开但 IP 能通：优先怀疑 DNS
dig +short example.com
dig @223.5.5.5 example.com A +norecurse
dig -x 10.0.0.5                # 反查
cat /etc/resolv.conf           # 看当前生效的 DNS 与搜索域

# ③ 端口不通：区分是没监听、被防火墙拦，还是路由不可达
ss -lntp | grep 443            # 本机是否在监听
nc -vz host 443                # 客户端到服务端端口
tcpdump -i any -nn 'tcp port 443'   # 看包到底到没到

# ④ 短连接堆积：统计 TIME_WAIT 落在哪个对端
ss -s
ss -tn state time-wait | awk '{print $4}' | cut -d: -f2 | sort | uniq -c | sort -rn | head

# ⑤ 抓包判断是被拒绝还是被丢弃
tcpdump -i any -nn -c 50 'host 10.0.0.5 and port 8080'
tcpdump -i eth0 -nn -s0 -w /tmp/x.pcap 'tcp port 443'
tshark -r x.pcap -q -z conv,tcp
```

### 输出怎么读

`ip -s link` 三段计数：接收与发送的包数、错误包、丢弃包。`errors` 通常对应物理层或帧损坏，`dropped` 多是队列满或内核策略丢弃；计数器只增不减，结合间隔前后差值判断是否正在恶化。

`ss -s` 汇总各类连接状态数量：`ESTAB` 是在用连接，`TIME-WAIT` 是主动关闭方留下的等待连接，数量级在几百到几千属正常，持续上万说明短连接过多、缺少连接池。`ss -lntp` 里 `State` 为 `LISTEN` 才是在监听，`Recv-Q`/`Send-Q` 异常堆积要结合对端判断。

`mtr` 逐跳显示丢包率与延迟：某一跳开始丢包、之后每一跳都丢，问题在那一跳及其之后；中间跳丢包但终点正常，往往是中间设备限速 ICMP，不代表真实业务丢包。

`curl -w` 把耗时拆成几段：`time_namelookup` 是 DNS，`time_connect` 是 TCP 建连，`time_appconnect` 是 TLS，`time_starttransfer` 是首字节。哪一段占比高，就往对应的层次继续查，不要把"慢"笼统归给后端。

### DNS 与路由

```bash
dig example.com ANY +noall +answer    # 只看回答段
dig +trace example.com                 # 从根开始看委派链
nslookup -type=SRV _ldap._tcp.corp.local
traceroute -n 8.8.8.8
```

常见"IP 能通、域名打不开"有三类：解析返回错误地址；解析到 IPv6 但本机没有 IPv6 出口；`/etc/resolv.conf` 被 NetworkManager 覆盖。`/etc/nsswitch.conf` 的 `hosts:` 顺序也会影响解析快慢，写成冗余的本地解析项可能拖慢每次查询。

### 抓包判读

```bash
tcpdump -i any -nn -A 'port 3306' | head -100    # 看明文内容，仅内网调试
tcpdump -i any -nn 'tcp[tcpflags] & (tcp-syn|tcp-rst) != 0'
tshark -r x.pcap -Y 'http.request' -T fields -e http.host -e http.request.uri
```

抓到 `RST` 说明对端明确拒绝：端口没开，或防火墙以 reject 方式回包；只有 `SYN` 没有任何回应，通常是 DROP（防火墙丢弃或路由不可达）。两者处理方向不同：RST 往服务和本地拒绝策略查，SYN 无回应往路由和丢弃规则查。

### 防火墙规则核对

```bash
iptables -S                     # 规则全貌，命令形式，适合贴给同事复现
iptables -L -n -v --line-numbers
iptables -t nat -L -n -v
nft list ruleset                # nftables 环境
firewall-cmd --list-all
```

`iptables -S` 比 `-L` 更接近可复现的命令形式；`-L -n -v` 带每条规则的包计数，能看出规则有没有被命中。排查端口不通时，本机监听、本机防火墙、上游安全组三层都要核：服务绑在 `127.0.0.1` 上时，防火墙再放行外部也访问不到。

### 带宽与延迟

```bash
iperf3 -s                                # 服务端
iperf3 -c 10.0.0.5 -t 10 -P 4            # 4 并发流测吞吐
ping -c 100 -i 0.2 host | tail -3        # 长ping看抖动与丢包
curl -o /dev/null -s -w 'dns:%{time_namelookup} tcp:%{time_connect} tls:%{time_appconnect} ttfb:%{time_starttransfer} total:%{time_total}\n' https://host/
```

带宽不足时先用 iperf3 打满网络，区分是链路上限还是应用瓶颈；延迟抖动看长 ping 的丢包率和往返时间波动。`curl -w` 那段是定位"慢在哪一段"的最快办法：DNS 慢不等于 TCP 慢，TCP 慢也不等于后端慢，分段耗时能把问题收敛到对应层次。跨网段排查时同时比对源地址、出接口和中间设备的 ACL，避免在对端服务上空转。

日常排障留一条固定顺序：先 `ip -br addr` 和 `ethtool` 确认链路与地址，再 `ip route get` 定出口，`mtr` 看路径，`ss` 和 `nc` 验端口，最后 `dig` 与 `curl -v` 查应用层。每一步只回答一个层次的问题，证据不足时不要跳到应用结论。抓包文件存到 `/tmp`，排查结束及时清理，避免在生产主机上长期留存明文流量。

### 五个坑

1. **只 ping 通就以为网络正常**：ICMP 被放行不代表业务端口通，防火墙可能只放了 ICMP；端口可用性要用 `nc` 或 `curl` 实测，不能用 ping 代替。
2. **忽略 IPv6 优先**：域名同时解析 A 和 AAAA，本机无 IPv6 出口时客户端先试 IPv6 超时再回退，表现为"慢半拍"；排障时先看返回的是哪条记录。
3. **把 ICMP 限速当丢包**：中间路由器常对 ICMP 限速，`mtr` 中间跳显示丢包但终点正常；以终点连通性和业务端口为准，不要只凭一跳丢包下结论。
4. **抓包没指定接口**：`-i any` 能抓所有接口，但定位单链路问题时要落到具体网卡；多网卡环境包可能从另一个接口进出，笼统抓不到会误判不通。
5. **改了 DNS 没生效**：本地缓存或 systemd-resolved 仍持有旧记录；排障时先 `dig @直连DNS` 绕开本地缓存，确认配置是否被覆盖，再谈服务端解析问题。
