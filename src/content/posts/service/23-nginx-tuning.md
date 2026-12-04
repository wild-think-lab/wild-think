---
title: Nginx 配置调优：从默认参数到"能扛住一次秒杀"
description: worker 进程与连接数上限算法、长连接池、sendfile 与缓冲、限流保护和静态文件缓存。
date: 2024-09-29
tags: [Nginx,性能,并发]
---

### 起因：默认参数能跑，但高峰连接数与缓冲先成为瓶颈

Nginx 默认 worker 数、连接数与缓冲都按保守值设定，低流量无感，到活动高峰就会连接拒绝、响应堆积或静态文件反复打开。调优不是一味调大数值，而是先按峰值连接量算清上限，再逐层对齐描述符、连接池、缓冲与限流。本文聚焦连接模型、keepalive、内核发送、缓冲、限流与文件缓存；代理骨架与 502 追凶另见专文。

### worker_processes 与连接数上限算法

`worker_processes auto` 按 CPU 核数拉起 worker，避免默认单进程浪费多核；`worker_rlimit_nofile` 给 worker 放开文件描述符上限。`worker_connections` 是单个 worker 的最大连接数，理论最大并发约等于 `worker_processes × worker_connections`，但还要扣掉与上游、日志和其他客户端占用的连接。系统层面 `ulimit -n`、`somaxconn` 必须同步抬高，否则 Nginx 配置里写得再大，进程仍被系统描述符或队列卡住。预期峰值连接按 1.2 倍冗余估算，不要用历史均值代替高峰。

```nginx
worker_processes auto;
worker_rlimit_nofile 65535;
events {
    worker_connections 65535;
    multi_accept on;
    use epoll;
}
```

```bash
ulimit -n
sysctl -n net.core.somaxconn
```

### keepalive：客户端长连接与上游连接池

客户端侧 `keepalive_timeout` 控制空闲长连接保留时长，复用 TCP 握手、降低延迟，但每条空闲连接都占一个 worker 连接数，过长会在高并发下挤占名额。上游侧用 `keepalive` 配置连接池数量，让 Nginx 到后端的连接复用，避免每次请求重新建连；`keepalive_timeout` 要小于上游或中间防火墙的空闲超时，否则复用了已被对端关闭的死连接。上游连接池大小按后端并发能力定，不是越大越好。

```nginx
http {
    keepalive_timeout 65s;
    upstream backend {
        server 10.0.0.1:8080;
        keepalive 32;
        keepalive_timeout 60s;
        keepalive_requests 1000;
    }
}
```

### sendfile、tcp_nopush 与内核发送路径

`sendfile on` 走内核零拷贝发送静态文件，减少用户态拷贝；`tcp_nopush on` 配合 sendfile，在积累足够数据后再发 TCP 段，减少小包。`tcp_nodelay on` 则针对长连接小包降低延迟，三者按场景搭配：静态文件下发受益于 sendfile 与 nopush，实时流式响应关注 nodelay。这组参数主要降低内核与拷贝开销，开启前确认内核支持，不要把它当成解决上游慢的手段。

### 缓冲：client_body_buffer_size 与 proxy_buffers

缓冲分客户端请求与上游响应两段。客户端侧 `client_body_buffer_size` 缓存放请求体，放不下会落临时文件；`client_header_buffer_size` 与 `large_client_header_buffers` 应对大请求头。上游侧 `proxy_buffer_size` 存响应头，`proxy_buffers` 存响应体，`proxy_busy_buffers_size` 控制正在向客户端发送的缓冲。默认 `proxy_buffering on` 先收完上游响应再下发，让上游尽快释放；SSE、WebSocket、大文件流式下载需要关闭 buffering，否则数据被攒着不发，客户端看起来像卡住。

```nginx
client_body_buffer_size 16k;
client_header_buffer_size 4k;
proxy_buffer_size 8k;
proxy_buffers 8 16k;
proxy_busy_buffers_size 32k;

location /events {
    proxy_buffering off;
}
```

| 调优点 | 配置 | 取舍依据 |
| --- | --- | --- |
| 连接上限 | worker_connections × worker 数 | 对齐 ulimit 与 somaxconn，留峰值冗余 |
| 客户端长连接 | keepalive_timeout | 复用握手但不长期占用连接名额 |
| 上游连接池 | keepalive、keepalive_timeout | 池化复用，超时小于对端空闲阈值 |
| 请求/响应缓冲 | client_body_buffer、proxy_buffers | 大响应缓存，流式场景关 buffering |
| 限流保护 | limit_req、limit_conn | 按速率与并发两层挡住突发 |

### limit_req、limit_conn 与 open_file_cache

限流分两层：`limit_req` 按速率限制请求，`zone` 定义内存区域与速率，`burst` 允许突发排队，`nodelay` 表示突发立即处理、超出直接拒绝；`limit_conn` 限制同一来源的并发连接数。秒杀等场景适合快速拒绝而不是排队堆积，避免请求在网关侧积压拖垮上游。静态资源用 `open_file_cache` 缓存打开的文件描述符、元数据与校验结果，减少高频访问下的 open/stat 系统调用；`open_file_cache_valid` 控制条目有效期，`open_file_cache_min_uses` 只缓存被多次访问的文件，避免冷文件占满缓存。

```nginx
limit_req_zone $binary_remote_addr zone=api:10m rate=10r/s;
limit_conn_zone $binary_remote_addr zone=conn:10m;

location /api/ {
    limit_req zone=api burst=20 nodelay;
    limit_conn conn 20;
}

location ~* \.(css|js|png|jpg)$ {
    open_file_cache max=10000 inactive=20s;
    open_file_cache_valid 30s;
    open_file_cache_min_uses 2;
}
```

### 调优基线与回归

调参前先用压测工具记下基线 QPS、延迟与错误率，改动后同一负载复测对比；没有基线的参数调整只是猜测。逐项核对：连接数上限与系统描述符、队列是否对齐，keepalive 两端超时是否匹配，缓冲大小是否匹配典型响应体，限流阈值是否挡住恶意突发而不误伤正常用户，文件缓存命中率是否上升。关注 Nginx 错误日志里的 too many open files、队列溢出与缓冲落盘记录，这些是参数仍有缺口的信号；改一项测一项，避免多个参数同时变动后无法归因。worker 数与连接数调整后也要确认系统服务管理器对进程的描述符限制已重载生效。

### 本章要点

- worker_processes auto 多核利用，并发上限按进程数乘连接数算，并对齐 ulimit 与 somaxconn。
- 客户端 keepalive 复用握手但占连接名额，上游 keepalive 池化连接且超时小于对端阈值。
- sendfile 零拷贝、tcp_nopush 攒段，流式场景再考虑 nodelay 与关 buffering。
- 请求体与响应缓冲分开配，SSE/WebSocket/流式下载关闭 proxy_buffering。
- limit_req 控速率、limit_conn 控并发，秒杀快速拒绝；open_file_cache 减静态文件 open/stat。
- 先压测基线再逐项调参回归，错误日志的描述符、队列与落盘记录作为缺口信号。
