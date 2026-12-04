---
title: 一次 502 的完整追凶：从上游超时到内核 backlog
description: 单案例追 502：日志关联、全挂与超时分叉、Recv-Q 与 backlog、FPM 队列、超时取舍和回归验证。
date: 2024-08-04
tags: [Nginx,排障,网络]
---

### 起因：早高峰出现一批 502，先界定影响面而不是直接改配置

早高峰前端间歇性返回 502，部分接口打不开，刷新有时恢复。排障先界定影响面：哪些路径、哪些上游、持续多久，是全挂还是偶发失败。502 表示网关没拿到上游完整合法响应，成因可能在进程、队列、超时或内核 backlog，凭现象直接调超时常治标不治本。本文按案例追凶顺序展开：日志关联、分叉、队列、超时取舍与回归验证；代理骨架与通用归因另见专文。

### 现象与日志关联：access.log 找请求，error.log 看措辞

先在 Nginx 访问日志按状态码过滤，圈出 502 的路径、状态分布与时间窗，确认是集中在个别接口还是全站受影响，对照上游节点 upstream 字段看是否指向同一台后端。再到错误日志按同一时间窗检索 upstream 相关措辞：`connect() failed` 偏连接建立失败，`upstream timed out` 偏读响应超时，`prematurely closed` 或 `connection reset` 偏上游处理中断开。access.log 告诉我们"哪些请求受害"，error.log 告诉我们"卡在哪一段"，两者按时间与上游地址关联，才能避免只看单一日志误判。若访问日志里上游地址字段缺失，可先按时间窗与路径反查 upstream 配置，再逐台后端核对进程与端口。

```bash
# 访问日志：统计 502 路径与上游
awk '$9==502 {print $7, $NF}' /var/log/nginx/access.log | sort | uniq -c | sort -rn | head

# 错误日志：同一时间窗的 upstream 措辞
grep "2026:09:" /var/log/nginx/error.log | grep -E "upstream|connect|recv" | tail -100
```

### 分叉：上游全挂还是偶发超时

日志措辞先把问题分成两大类。全挂特征：`no live upstreams`、`connect() failed (111: Connection refused)` 集中出现，多台后端都连不上，通常是上游进程没起、端口没监听或安全组拦截；偶发超时特征：大部分请求正常，少数慢接口报 `upstream timed out`，错误集中在耗时长的路径，多为上游处理慢或超时阈值偏紧。两类处置方向不同：全挂先恢复进程与监听，偶发超时再看容量、队列与超时配置。本例错误日志以 reset 与队列满为主，夹杂少量读超时，属于偶发但随高峰放大的类型。

### 连接队列：ss -lnt 看 Recv-Q，对齐 somaxconn 与 backlog

判断连接是否在队列层溢出。`ss -lnt` 看监听套接字的 `Recv-Q` 与 `Send-Q`：`Send-Q` 是监听 backlog 上限，`Recv-Q` 是当前全连接队列积压；`Recv-Q` 长期逼近 `Send-Q` 说明队列接近打满。再看内核参数 `net.core.somaxconn` 与 `net.ipv4.tcp_max_syn_backlog`：前者约束全连接队列上限，后者约束半连接队列；应用 listen 的 backlog 不能超过 somaxconn，否则被内核截断。`ss -s` 与 `netstat -s` 关注 SYN 丢弃、listen 溢出计数，计数持续增长即确认队列丢包。

```bash
ss -lnt
ss -s
sysctl net.core.somaxconn net.ipv4.tcp_max_syn_backlog
netstat -s | grep -E "listen|SYNs to LISTEN|dropped"
```

### PHP-FPM：listen.backlog 与 pm.max_children

本例上游是 PHP-FPM。两个容量点要一起看：`listen.backlog` 决定 FPM 套接字全连接队列大小，`pm.max_children` 决定同时能跑多少 worker。高峰时请求先排进 listen 队列，worker 不足则队列堆积、新连接被拒或 reset。查 FPM 状态页关注 active processes、listen queue 与 max children reached：队列持续增长且达到子进程上限，说明 max_children 不足；按可用内存除以单进程平均占用估算上限，再配合 start_servers、spare 数量调整。`request_terminate_timeout` 到点会杀掉慢 worker，也会表现为连接中断，需与应用慢日志对照。

```ini
; php-fpm.d/www.conf
pm = dynamic
pm.max_children = 50
pm.start_servers = 10
pm.min_spare_servers = 5
pm.max_spare_servers = 20
listen.backlog = 511
request_terminate_timeout = 60s
```

| 观测点 | 命令/配置 | 判断与处置 |
| --- | --- | --- |
| 全连接积压 | `ss -lnt` 看 Recv-Q/Send-Q | 逼近上限则调大 backlog 与 somaxconn |
| 半连接溢出 | `netstat -s` SYN dropped | 增长则调 tcp_max_syn_backlog |
| FPM 在飞进程 | 状态页 active、max children reached | 达到上限按内存核算 max_children |
| FPM 队列 | listen queue 与 listen.backlog | 队列堆积则扩队列与 worker |
| 读超时 | `upstream timed out` 措辞 | 慢接口单独放宽，先确认上游真慢 |

### proxy_read_timeout 的取舍：放宽还是修上游

读到超时分支时，`proxy_read_timeout` 不是越大越好。调大阈值能让慢接口等到响应，但会占用网关连接与上游 worker，高峰时反而放大积压；过短则正常慢接口被提前掐断。取舍顺序：先确认是接口本身慢（看上游处理耗时、慢查询、下游调用）还是阈值误杀；业务必须长耗时的接口单独在 location 放宽读写超时，通用阈值保持紧凑。客户端、负载均衡与云网关各层超时要对齐，链路取最短值生效，只改 Nginx 一层不能解决整体超时。本例根因是 FPM 子进程不足叠加 backlog 偏小，超时只是伴随现象，优先扩容量而非盲目放大超时。

### 根因定位与回归验证

汇总证据：高峰 FPM 达到 max_children，listen 队列堆积，部分连接在内核与 FPM 队列被拒，网关表现为 502；慢接口超时为次要因素。处置按容量对齐：核算并上调 max_children，调大 listen.backlog 与 somaxconn，必要时补 tcp_max_syn_backlog；慢接口单独评估超时。改动后回归：压测或观察下一高峰，看 access.log 502 比例是否归零，FPM 状态页 active 与 listen queue 回落至水位内，`ss -s` 丢弃计数不再增长；保留改动前后的日志与状态截图，确认没有引入新的连接拒绝或超时。若高峰仍复现，回到队列与内存占用继续定位，而不是重复重试网关配置。

### 本章要点

- 先按路径、上游节点与时间窗界定影响面，access.log 找受害请求，error.log 看卡点措辞。
- 全挂看 refused/no live upstreams，偶发超时看 timed out，两类成因处置方向不同。
- ss -lnt 看 Recv-Q 与 Send-Q，somaxconn、tcp_max_syn_backlog 与应用 backlog 要对齐。
- PHP-FPM 同时看 listen.backlog 队列与 pm.max_children 容量，状态页核对在飞进程与队列。
- 超时先分辨上游真慢还是阈值误杀，长耗时接口单独放宽，各层超时取最短生效。
- 根因确认后回归 502 比例、FPM 队列与内核丢弃计数，保留前后证据再收尾。
