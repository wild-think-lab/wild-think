---
title: Nginx 反向代理：配置骨架、缓冲调优与 502/504 排查
description: 一个能直接上线的 proxy 配置骨架、upstream 健康检查与重试、buffer 与超时参数怎么定、TLS 参数基线，以及 502/504/499 各自该往哪儿查。
date: 2022-04-19
tags: [Nginx,TLS,排障,运维]
---

### 起因：反向代理从零手搓，最容易漏连接池、真实 IP 头和超时缓冲

从零配反向代理常见三坑：keepalive 池没配、`X-Forwarded-*` 漏配拿不到真实 IP、超时缓冲凭感觉填切成 504。下面固定骨架、超时、502 排查与 TLS/限流基线。

```nginx
upstream app_pool {
    least_conn;                       # 长连接场景比轮询更均衡
    server 10.0.0.11:8080 max_fails=3 fail_timeout=10s;
    server 10.0.0.12:8080 max_fails=3 fail_timeout=10s;
    keepalive 32;                     # 到后端的连接池，必须配
    keepalive_requests 1000;
    keepalive_timeout 60s;
}

server {
    listen 443 ssl;
    listen [::]:443 ssl;
    http2 on;
    server_name app.example.com;

    ssl_certificate     /etc/nginx/ssl/fullchain.pem;
    ssl_certificate_key /etc/nginx/ssl/key.pem;

    client_max_body_size 32m;
    client_body_timeout  20s;
    client_header_timeout 20s;

    add_header X-Request-Id $request_id always;
    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;

    location / {
        proxy_pass http://app_pool;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Request-Id      $request_id;

        proxy_connect_timeout 5s;
        proxy_send_timeout    60s;
        proxy_read_timeout    60s;

        proxy_buffering on;
        proxy_buffers 8 16k;
        proxy_buffer_size 16k;
        proxy_busy_buffers_size 32k;

        proxy_next_upstream error timeout http_502 http_503;
        proxy_next_upstream_tries 2;
    }
}
```

`Connection ""` 不清空则 keepalive 失效；`http_version 1.1` 与 keepalive 成对；`X-Forwarded-*` 缺一则拿不到 IP。

### 超时与缓冲参数

| 参数 | 含义 | 建议 |
| --- | --- | --- |
| `proxy_connect_timeout` | 连后端 | 3–5s，同机房不该超过 1s |
| `proxy_send_timeout` | 往后端写 | 60s，大文件上传适当放大 |
| `proxy_read_timeout` | 等后端响应 | 后端 P99 的 1.5 倍，报表接口单独 `location` 放长 |

`read_timeout` 按后端 P99 定；`buffers` 定块数，`buffer_size` 收头，`busy_buffers_size` 限缓冲。

### 502 / 504 / 499 分别是什么

- **502**：连不上或响应非法：`ss -lntp | grep 8080` 查端口，`connect() failed (111)` 进程崩，`upstream sent invalid header` 非法头。
- **504**：超 `proxy_read_timeout`。后端慢看慢日志/`EXPLAIN`，排队查 keepalive，DNS 慢走 `resolver`。
- **499**：客户端先断。

```bash
tail -f /var/log/nginx/error.log            # 先看有没有 upstream 报错
awk '{print $9}' access.log | sort | uniq -c | sort -rn | head   # 状态码分布
grep -c ' 502 ' access.log
ss -s                                        # 连接数是否异常
```

### TLS 基线

开 TLS 1.0/1.1 会被扫描器标红。一个够用且兼容性尚可的配置：

```nginx
ssl_protocols TLSv1.2 TLSv1.3;
ssl_prefer_server_ciphers off;      # TLS1.3 时代交给客户端选更高效
ssl_ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305;
ssl_session_cache shared:SSL:10m;
ssl_session_timeout 1d;
ssl_session_tickets off;            # 会话票据有前向安全争议，可关
ssl_stapling on;
ssl_stapling_verify on;
resolver 223.5.5.5 119.29.29.29 valid=300s;
```

证书链必须含中间证书（`fullchain.pem`），只给叶子证书部分客户端判无效。

### 日志口径与限流

**日志口径**：记 `rt`/`uct`/`urt`/`ua`/`rid`；`urt` 大问题在后端，`rt` 大 `urt` 小在 Nginx。

简单防刷在 Nginx 按 IP 做 `limit_req` 与 `limit_conn`：

```nginx
limit_req_zone $binary_remote_addr zone=api:10m rate=20r/s;
limit_req zone=api burst=40 nodelay;
limit_conn_zone $binary_remote_addr zone=conn:10m;
limit_conn conn 20;
```

`burst` 是突发量，`nodelay` 直接放行；用户维度限流只能放应用层。

### 上线自查

```bash
nginx -t                      # 语法
nginx -T | grep -n proxy_pass # 确认改动生效
curl -I https://app.example.com/ -H 'Host: app.example.com'
openssl s_client -connect app.example.com:443 -servername app.example.com </dev/null | openssl x509 -noout -dates
```

改完别急着 reload，观察 5 分钟 5xx 再收工。

### 本章要点

- 骨架配 keepalive 池与 X-Forwarded-* 头，否则拿不到真实 IP、连接池失效
- 超时跟后端对齐：connect 3–5s、send 按上传放大、read 取 P99 的 1.5 倍，报表接口单独放长
- 502 是连不上或响应非法，504 是等后端超时，499 是客户端先断；先看 error.log 与状态码分布
- TLS 只留 1.2/1.3 并带全证书链；日志记 rt/uct/urt，用 urt 区分耗时在 Nginx 还是后端
- 简单防刷在 Nginx 做 limit_req/limit_conn，用户维度限流放应用层；上线前验语法、proxy_pass、证书
