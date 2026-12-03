---
title: TCP 十一种状态：卡在哪一步能看出来
description: TCP 状态与 CLOSE_WAIT/TIME_WAIT 处置，ss/netstat 计数判读，半连接队列溢出。
date: 2025-01-11
tags: [网络,排障,并发]
---

### 起因：一堆 ESTABLISHED 却发不出数据，连接卡在哪个状态

线上服务吞吐突然掉下来，监控显示连接数不少，但请求响应很慢。登录后用 `ss` 一看，部分连接停在异常状态，有的被动关闭方一直没回收，有的半连接堆在握手阶段。很多排障一上来就抓包，其实先看 TCP 状态分布更快：卡在哪个状态，直接指向问题所在。TCP 状态机的十一个状态、两类高频堆积（CLOSE_WAIT、TIME_WAIT）的真实处置，以及半连接队列溢出的判读，是网络排障的基本功。

### 状态机：十一个状态的转换路径

一条连接从建立到拆除，状态沿固定路径流转。服务端先 `LISTEN`；客户端发 SYN 后进入 `SYN_SENT`；服务端回 SYN/ACK 后是 `SYN_RCVD`；握手完成双方进入 `ESTABLISHED`。

关闭分两个方向：主动关闭方走 `FIN_WAIT1` → `FIN_WAIT2` → `TIME_WAIT` → `CLOSED`；被动关闭方走 `CLOSE_WAIT` → `LAST_ACK` → `CLOSED`。其余 `CLOSED`、`LISTEN` 是起点与终点态。

```text
主动关闭：ESTABLISHED → FIN_WAIT1 → FIN_WAIT2 → TIME_WAIT → CLOSED
被动关闭：ESTABLISHED → CLOSE_WAIT → LAST_ACK → CLOSED
握手：    LISTEN ← SYN_SENT ← SYN_RCVD → ESTABLISHED
```

判断时先分清谁主动关、谁被动关，状态含义才不会读反。`ESTABLISHED` 只代表握手完成，不代表数据链路健康；后面会看到，NAT 会话丢失后连接仍显示 ESTABLISHED 却发不出数据。

### ss 与 netstat -s 怎么读计数

`ss` 是常用查看工具：`-tan` 列所有 TCP 连接，`-ltnp` 看监听端口与进程，按状态过滤 `state time-wait`、`state close-wait`、`state syn-recv`，`-s` 给汇总统计，`-ti` 看单连接的 rtt、retrans、cwnd 细节。

```bash
ss -tan                                  # 全部 TCP 连接
ss -ltnp                                 # 监听端口与对应进程
ss -tan state close-wait                 # 过滤被动关闭未回收连接
ss -tan state time-wait | wc -l          # TIME_WAIT 数量
ss -ti dst 10.0.0.5                      # 单连接 rtt/retrans/cwnd
```

`ss -ti` 输出重点看：`rtt` 往返延迟；`retrans` 重传次数，大于零说明有丢包；`cwnd` 拥塞窗口，偏小说明被限速。`netstat -s` 给协议层累计计数，重传、半连接丢弃、队列溢出这类计数器要对比增量看：

```text
$ netstat -s | grep -E 'retrans|SYN|listen|overflow'
Tcp: 342102 active connections openings
      1204 segments retransmitted
      89 SYN packets received with no available port
      231 listen queue overflows
```

`listen queue overflows` 持续增长说明半连接或全连接队列不够用，accept 速度跟不上；`retrans` 升高指向链路丢包或对端处理慢。计数器是累计值，需要隔一段时间再取一次算增量，单次读数说明不了趋势。

### CLOSE_WAIT 堆积：应用没关连接

大量 `CLOSE_WAIT` 是被动关闭方收到 FIN 却没有调用 `close()`，属于应用层连接泄漏，不是内核问题。常见于连接用完没释放、异常分支跳过关闭、连接池回收逻辑有漏洞。

| 异常状态 | 指向的问题 | 处置方向 |
| --- | --- | --- |
| CLOSE_WAIT 持续增长 | 应用收到 FIN 后未关闭连接，连接泄漏 | 修代码补 close，检查连接池回收与异常分支 |
| SYN_RCVD 堆积 | 半连接队列满或应用 accept 慢，可能 SYN 攻击 | 调大 backlog/somaxconn，排查 accept 耗时与攻击 |
| TIME_WAIT 大量 | 高并发短连接主动关闭后的正常等待 | 优先长连接/连接池，必要时开 tw_reuse |
| FIN_WAIT2 卡住 | 对端没回 FIN，应用层未关 | 等 tcp_fin_timeout 回收，检查对端关闭逻辑 |
| ESTABLISHED 空闲多 | 连接池过大或 keepalive 太短，空闲连接占资源 | 调池大小与保活，核对是否真有流量 |

`CLOSE_WAIT` 不会被内核自动清理，会一直挂到进程退出；堆积到文件描述符耗尽，新连接无法建立。处置根因在应用侧：补全关闭路径、修复连接池，而不是调内核参数。

### TIME_WAIT 与短连接处置

`TIME_WAIT` 是主动关闭方等待 2×MSL（默认约 60 秒）的状态，高并发短连接必然出现，多数时候是现象而不是故障。是否需要调要看场景：首选长连接和连接池，复用连接后根本不产生 TIME_WAIT；对出向连接可开 `tcp_tw_reuse=1` 复用处于 TIME_WAIT 的端口。

不要用 `tcp_tw_recycle`，它在 NAT 环境下有害，内核中已被移除。判断"端口不够用"：扩 `ip_local_port_range`，但更根本的是把短连接改成长连接。TIME_WAIT 占用的是本地端口和少量内核资源，只要数量在端口范围内、没有伴随重传或队列溢出，不必为它专门优化。

### 半连接队列溢出与内核参数

握手阶段的队列分两层：半连接队列（SYN 收到未完成握手）和全连接队列（握手完成等待 accept）。`somaxconn` 与应用 `listen()` backlog 决定全连接队列上限，`tcp_max_syn_backlog` 影响半连接队列。队列溢出时新 SYN 被丢弃，客户端重传，表现为连接建立慢或失败。

```conf
# 高并发短连接参考参数（按实际压测调整）
net.core.somaxconn = 65535
net.ipv4.tcp_max_syn_backlog = 65535
net.ipv4.ip_local_port_range = 1024 65535
net.ipv4.tcp_tw_reuse = 1

# 保活，穿透 NAT 会话超时
net.ipv4.tcp_keepalive_time = 600
net.ipv4.tcp_keepalive_intvl = 30
net.ipv4.tcp_keepalive_probes = 3
```

保活间隔必须小于 NAT/防火墙会话超时，否则中间设备删掉表项后，两端以为连接还在，出现"ESTABLISHED 但发不出数据"。排查流程：先 `ss -s` 看哪类状态异常，按状态对应查原因，再 `ss -ti` 看 rtt/retrans/cwnd，必要时抓包确认握手与重传；先看状态分布，比直接抓包快。

队列参数要与应用 accept 能力匹配：单纯调大 backlog 不能解决 accept 线程阻塞或慢查询导致的排队，队列只是缓冲。全连接队列溢出计数在 `netstat -s` 的 listen overflows，半连接队列溢出在 SYN 相关计数；两者增长趋势不同，前者多为应用消费慢，后者可能是连接洪泛或 backlog 不足。高并发服务还要核对文件描述符上限，连接数逼近上限时同样表现为新连接拒绝。

### 本章要点

- 主动关闭方走 FIN_WAIT1/2/TIME_WAIT，被动关闭方走 CLOSE_WAIT/LAST_ACK，判读前先分清方向
- `ss` 按状态过滤、`-ti` 看 rtt/retrans/cwnd，`netstat -s` 计数器算增量判断重传与队列溢出
- CLOSE_WAIT 堆积是应用未关闭连接的泄漏，内核不回收，根因在代码与连接池
- TIME_WAIT 是短连接正常等待，优先长连接复用，可用 tw_reuse，禁用已淘汰的 tw_recycle
- 半连接/全连接队列溢出表现为 SYN 丢弃与重传，调 backlog、somaxconn、syn_backlog 并核对 accept 速度
- keepalive 要小于 NAT 会话超时，避免中间设备删表后假 ESTABLISHED 连接
