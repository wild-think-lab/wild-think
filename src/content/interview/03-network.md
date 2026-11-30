---
title: 网络与协议
en: NETWORK & PROTOCOLS
desc: 从握手到 DNS 再到抓包，把网络问题一层层拆开，既答得出机制也定得了现场。
order: 3
icon: network
accent: '#5eb0ff'
---

## TCP 三次握手和四次挥手为什么这么设计

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">基础</span></p>

一句话：**握手是为了确认双方收发能力并同步初始序号；挥手要四次，是因为全双工两个方向必须分别关闭。**

```
握手：客户端              服务器
  | --- SYN, seq=x ------> |
  | <-- SYN, seq=y, ACK -- |
  | --- ACK, ack=y+1 ----> |

挥手：主动关闭方          被动方
  | --- FIN -------------> |
  | <-- ACK -------------- |
  | <-- FIN -------------- |
  | --- ACK -------------> |
```

握手不能压成两次：第二次要同时带 SYN 和 ACK，且两次握手无法确认客户端的接收能力，也挡不住历史连接误用。挥手是四次：被动方收到 FIN 后可能还有数据要发，ACK 和 FIN 不能立刻合并。

```bash
ss -ant state established
tcpdump -i eth0 'tcp[tcpflags] & tcp-syn != 0'
```

**速记**：握手三次确认收发与序号；挥手四次是全双工各关各的。

## 服务器上出现大量 TIME_WAIT 怎么处理

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">排障</span></p>

一句话：**TIME_WAIT 是主动关闭方在 2MSL 内保留的状态，先判断是正常短连接还是异常堆积，再谈调参。**

| 要点 | 说明 |
| --- | --- |
| 谁进入 | 主动发起关闭的一方，不是服务端必然的问题 |
| 停留时长 | 2MSL，给对端最后一个 ACK 留重传窗口 |
| 作用 | 防止旧连接的迟到报文污染新连接 |

```bash
ss -ant state time-wait | wc -l
ss -ant state time-wait | awk '{print $4}' | sort | uniq -c | sort -rn
sysctl net.ipv4.tcp_tw_reuse
```

处理顺序：短连接业务先改长连接或上连接池；`tcp_tw_reuse=1` 只用于出站连接复用，前提是两端时间戳开启、内核较新；不要为了清 TIME_WAIT 去关时间戳这类有副作用的老建议。

**速记**：TIME_WAIT 属主动关闭方，2MSL 防旧包；先看是不是短连接，再谈复用与长连接。

## TCP 和 UDP 分别该用在什么场景

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">对比</span></p>

一句话：**要可靠、有序、流式选 TCP；要低延迟、能容忍丢包、自己控制语义选 UDP。**

| 维度 | TCP | UDP |
| --- | --- | --- |
| 连接 | 面向连接，三次握手 | 无连接，直接发 |
| 可靠性 | 确认、重传、排序、流控 | 不保证，丢了不管 |
| 开销 | 头部较大，有握手挥手 | 头部 8 字节，轻量 |
| 典型场景 | 文件传输、HTTP、远程登录、数据库 | DNS 查询、音视频、游戏、QUIC、心跳探测 |

```bash
ss -tlnp    # 查看 TCP 监听
ss -ulnp    # 查看 UDP 监听
```

注意：QUIC 跑在 UDP 上；DNS 报文超过截断长度会转 TCP 传输。

**速记**：可靠有序选 TCP；轻量低延迟、丢包可重来选 UDP。

## HTTP/1.1、HTTP/2、HTTP/3 的关键差别

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">对比</span></p>

一句话：**1.1 是文本串行、存在请求级队头阻塞；2 在 TCP 上做二进制分帧与多路复用；3 基于 QUIC（UDP 443），把可靠性搬到应用层并支持 0-RTT。**

| 版本 | 传输 | 形态 | 多路复用 | 特点与问题 |
| --- | --- | --- | --- | --- |
| HTTP/1.1 | TCP | 文本 | 靠长连接，请求级队头阻塞 | 头部冗余，管线化几乎不启用 |
| HTTP/2 | TCP | 二进制分帧 | 单连接多 stream | 仍有 TCP 层队头阻塞；HPACK 压头；有流优先级 |
| HTTP/3 | QUIC over UDP 443 | 帧与流 | 多流独立，丢包不连坐 | 0-RTT、连接迁移、绕开 TCP 队头阻塞 |

注意：0-RTT 有重放风险，只应在幂等请求上使用。

**速记**：1.1 文本串行，2 二进制分帧多路复用，3 QUIC over UDP 443 去 TCP 队头阻塞。

## 从输入域名到页面打开中间发生了什么

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">原理</span></p>

一句话：**链路是 DNS 解析 → 建立 TCP/TLS → 发 HTTP 请求 → 服务端处理 → 浏览器渲染，任何一段都可能是慢的来源。**

```
应用层：浏览器缓存 → DNS 缓存 → 递归解析 → 拿到 IP
传输层：TCP 握手，HTTPS 再走 TLS 握手
会话层：发送请求，携带 Cookie 与头部
服务端：网关 → 应用 → 数据库/缓存 → 返回响应
浏览器：解析 HTML → 下载资源 → 解析 CSS/JS → 渲染绘制
```

```bash
dig 目标域名
traceroute -n 目标 IP
curl -o /dev/null -w 'DNS:%{time_namelookup} TCP:%{time_connect} TTFB:%{time_starttransfer}\n' 目标URL
```

**速记**：DNS → TCP/TLS → 请求 → 服务端 → 渲染，分段定位慢在哪一段。

## DNS 解析慢或解析失败怎么排查

<p class="q-tags"><span class="q-tag">进阶</span></p>

一句话：**按"本地缓存 → 配置文件 → 上游递归 → 权威链"四层缩小，先分清是解析失败还是解析慢。**

```bash
dig 目标域名                      # 看 answer 段与 query time
dig 目标域名 @指定DNS服务器         # 对比不同上游
cat /etc/resolv.conf              # 看 nameserver 与 search 域
getent hosts 目标域名
traceroute -n 递归DNS服务器IP      # 到上游的链路
```

| 现象 | 先看 |
| --- | --- |
| 全部域名都失败 | resolv.conf、本机网络与出口 |
| 仅某域名失败 | 上游递归、权威记录、TTL、调度配置 |
| 慢但最终成功 | 上游超时重试、IPv6 优先回退、TTL 过短 |

注意 search 域拼接会产生多余查询；AAAA 记录阻塞可临时对比 A 记录判断。

**速记**：本机缓存与配置 → 上游递归 → 权威链；失败查通不通，慢查超时与重试。

## 子网划分和 VLSM 怎么算

<p class="q-tags"><span class="q-tag">进阶</span></p>

一句话：**常规按固定掩码等分；VLSM 按各网段主机数从大到小借位、逐段分配，避免地址浪费。**

以 `10.0.0.0/24` 拆 3 个网段为例，需求分别为 60 台、30 台、12 台：

| 网段 | 掩码 | 网络地址 | 可用主机范围 | 可用数 | 广播地址 |
| --- | --- | --- | --- | --- | --- |
| 一 | /26 | 10.0.0.0 | 10.0.0.1 – 10.0.0.62 | 62 | 10.0.0.63 |
| 二 | /27 | 10.0.0.64 | 10.0.0.65 – 10.0.0.94 | 30 | 10.0.0.95 |
| 三 | /28 | 10.0.0.96 | 10.0.0.97 – 10.0.0.110 | 14 | 10.0.0.111 |

计算口径：可用主机数 = `2^h − 2`，去掉网络地址与广播地址；60 台需 6 位主机位（62），30 台需 5 位（30），12 台需 4 位（14）。

**速记**：主机位按需求位数取，从大到小排；可用 = 2^h − 2。

## VLAN 和二层转发解决什么问题

<p class="q-tags"><span class="q-tag">原理</span></p>

一句话：**二层转发靠 MAC 地址表在同一广播域内送达；VLAN 把一台物理交换机逻辑切成多个广播域，隔离广播与访问。**

```
交换机 MAC 地址表：MAC ── 端口
收到帧：查目的 MAC
  命中端口 → 单播转发
  未命中   → 泛洪到同 VLAN 的其他端口
```

| 概念 | 作用 |
| --- | --- |
| 广播域 | 同一 VLAN 内未知单播与广播的泛洪范围 |
| Access 口 | 接终端，只属于一个 VLAN |
| Trunk 口 | 连交换机，带 802.1Q 标签透传多个 VLAN |

注意：VLAN 间互通必须经过三层设备；VLAN 只切广播域，不替代三层访问控制。

**速记**：二层靠 MAC 表转发，VLAN 切广播域；跨 VLAN 走三层。

## NAT 有哪几种类型，各自解决什么问题

<p class="q-tags"><span class="q-tag">原理</span></p>

一句话：**NAT 在私网与公网之间做地址转换，按方向和映射方式分静态一对一、SNAT、PAT、DNAT。**

| 类型 | 方向与映射 | 解决的问题 | 典型场景 |
| --- | --- | --- | --- |
| 静态一对一 | 公网地址固定映射私网地址 | 长期固定映射 | 服务器出口固定 IP |
| SNAT | 私网到公网，转换源地址 | 内网主机共享公网出口 | 内网主机上网 |
| PAT（NAPT/端口复用） | 源地址加端口转换 | 少量公网 IP 带大量内网主机 | 家用路由器、网关 masquerade |
| DNAT | 公网到私网，转换目的地址 | 把外部访问引到内网服务 | 端口映射、发布内网服务 |

注意：masquerade 是 SNAT 的动态形式，出口地址可随拨号变化；PAT 是 SNAT 的端口级实现。

**速记**：SNAT 改源、DNAT 改目的；静态一对一固定映射，PAT 靠端口复用省地址。

## 用抓包定位一次慢请求

<p class="q-tags"><span class="q-tag">场景</span></p>

一句话：**先分层确认慢在哪一段（建连、TLS、首包、传输），再用抓包看时间差，而不是只盯应用日志。**

```bash
tcpdump -i eth0 host 10.0.0.10 and port 443 -w slow.pcap
tcpdump -nn -r slow.pcap
ss -antp | grep 10.0.0.10
curl -o /dev/null -w 'TCP:%{time_connect} TLS:%{time_appconnect} TTFB:%{time_starttransfer}\n' 目标URL
```

| 阶段 | 时间差异常指向 |
| --- | --- |
| 建连慢 | 网络丢包、SYN 重传、对端 backlog 满 |
| TLS 慢 | 证书链、握手往返、OCSP 查询 |
| TTFB 慢 | 服务端处理、下游依赖 |
| 首包后慢 | 带宽、拥塞、对端限速 |

**速记**：先分段计时，再抓包看重传与时间戳；握手慢、首包慢、传输慢分开归因。

## CDN 的命中与回源怎么判断

<p class="q-tags"><span class="q-tag">场景</span></p>

一句话：**看响应头里的缓存标识、Age 与 X-Cache 类字段：命中走边缘节点，未命中则回源拉取并缓存。**

```bash
curl -I 目标URL
# 关注字段：Age（已缓存秒数）、X-Cache 类状态、Via、ETag、Last-Modified
```

| 现象 | 含义 |
| --- | --- |
| 带 Age 且状态为 HIT | 边缘命中，未回源 |
| MISS 或 Age 为 0 | 回源，响应后按规则缓存 |
| 多次请求仍 MISS | 缓存规则未覆盖、URL 带随机参数、头或 Cookie 导致不缓存 |

注意：回源量看源站带宽与 5xx；静态资源配长缓存加版本号，动态接口走不缓存或短 TTL。

**速记**：看 X-Cache/Age/Via 判命中；MISS 查缓存规则、参数与缓存头。

## 长连接为什么要心跳，怎么保活

<p class="q-tags"><span class="q-tag">场景</span></p>

一句话：**长连接空闲时中间设备（NAT、防火墙、负载均衡）会静默清表，心跳用来探活、保活连接，并及时发现半开连接。**

```
为什么需要心跳：
  ① NAT/会话表有空闲超时，到期无报文就丢弃映射
  ② 对端宕机或网络断开时，TCP 不会立刻报错（半开连接）
  ③ 负载均衡需要判断后端连接是否可用
怎么保活：
  ① TCP keepalive：内核层定时探测
  ② 应用层心跳：定时发轻量报文，超时判定断线并重连
  ③ 连接池：空闲连接定期检测，失败即摘除重建
```

```bash
sysctl net.ipv4.tcp_keepalive_time net.ipv4.tcp_keepalive_intvl net.ipv4.tcp_keepalive_probes
ss -ant state established
```

避坑：心跳间隔必须小于中间设备空闲超时；心跳报文要轻量，避免把长连接打成短连接开销。

**速记**：心跳防表项老化与半开连接；TCP keepalive 加应用心跳，间隔小于设备超时。
