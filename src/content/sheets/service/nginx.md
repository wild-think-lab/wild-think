---
title: Nginx 配置速查
summary: 端口/虚拟主机/反代/负载均衡/TLS/限流/日志常用片段，502/504 定位思路与改完怎么验证，照抄即用。
group: 中间件与服务
order: 1
tags: [nginx, 反代, 配置]
---

### 改配置流程与目录

```bash
nginx -t                    # 先校验语法（必做）
nginx -s reload             # 平滑重载（不中断在处理的请求）
nginx -s quit               # 优雅停止
nginx -V                    # 看编译参数与已编入模块
```

`nginx -t` 通过才 reload；语法错误时 reload 会失败但老进程继续跑，看起来像"改了没生效"。

```
/etc/nginx/nginx.conf          主配置（含 include）
/etc/nginx/conf.d/*.conf       server 块（推荐放这里）
/etc/nginx/sites-enabled/      Debian 系（符号链接到 sites-available）
/etc/nginx/ssl/                证书
/var/log/nginx/access.log       访问日志
/var/log/nginx/error.log        错误日志
```

### 静态站点与反向代理

```nginx
# 静态站点最小可用
server {
    listen 80;
    server_name example.com www.example.com;
    root /var/www/example;
    index index.html;
    location / { try_files $uri $uri/ =404; }
}
```

```nginx
upstream app {
    server 10.0.0.1:8080;
    server 10.0.0.2:8080;
    keepalive 32;
    keepalive_timeout 60s;
}

server {
    listen 443 ssl;
    http2 on;
    server_name app.example.com;

    ssl_certificate     /etc/nginx/ssl/app.crt;
    ssl_certificate_key /etc/nginx/ssl/app.key;
    client_max_body_size 100m;

    location / {
        proxy_pass http://app;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Request-Id $request_id;

        proxy_connect_timeout 5s;
        proxy_read_timeout 60s;
        proxy_send_timeout 60s;
    }
}
```

### 负载均衡与 location

```nginx
upstream app {
    server 10.0.0.1:8080 weight=3;   # 权重，机器配置不同时用
    server 10.0.0.2:8080 weight=1;
    least_conn;                       # 最少连接（长请求）
    ip_hash;                          # IP 哈希会话保持（不推荐，粘性=单点）
    hash $request_uri consistent;     # 一致性哈希（缓存场景）
    server 10.0.0.3:8080 max_fails=3 fail_timeout=30s;
}
```

| 策略 | 适用 |
| --- | --- |
| 轮询（默认） | 无状态服务 |
| `weight` | 机器配置不同 |
| `least_conn` | 请求耗时差异大 |
| `ip_hash` | 会话粘性（不推荐） |
| `hash consistent` | 缓存命中率 |

```nginx
location = /exact      { }     # 精确匹配（优先级最高）
location ^~ /static/  { }     # 前缀匹配且不再走正则
location ~ \.php$      { }     # 正则（区分大小写）
location ~* \.(jpg|png)$ { }  # 正则（不区分）
location /             { }     # 普通前缀
```

优先级：`=` > `^~` > `~`/`~*` > 普通前缀。

### 常用组合

```bash
# ① 502/504 定位：先翻 error.log 关键字，再对照日志里的各段耗时
tail -f /var/log/nginx/error.log
# 502 多为上游不可达/进程崩；504 多为 proxy_read_timeout 内没等到响应

# ② 改完验证：语法 → 重载 → 带 Host 头探活 → 看监听
nginx -t && nginx -s reload
curl -I https://example.com/
curl -H 'Host: app.example.com' http://127.0.0.1/
ss -lntp | grep nginx
```

```nginx
# ③ 限流片段：按 IP 限速 + 限连接
limit_req_zone $binary_remote_addr zone=api:10m rate=100r/s;
limit_conn_zone $binary_remote_addr zone=conn:10m;

server {
    location /api/ {
        limit_req zone=api burst=200 nodelay;
        limit_conn conn 50;
        limit_req_status 429;
    }
}
```

`nodelay` 让突发请求立即处理（不排队）但不超 `burst`；不写 `nodelay` 请求会排队，增加延迟。

### 输出怎么读

日志格式把各段耗时都打出来：

```nginx
log_format main '$remote_addr - $remote_user [$time_local] '
  '"$request" $status $body_bytes_sent '
  'rt=$request_time uct=$upstream_connect_time '
  'uht=$upstream_header_time urt=$upstream_response_time rid=$request_id';
access_log /var/log/nginx/access.log main;
```

- **`$request_time`**：整条请求从读到首字节到发完响应体的总耗时；它最大。
- **`$upstream_connect_time`**：与上游建连耗时；偏高说明网络或上游 backlog 紧张。
- **`$upstream_response_time`**：上游返回响应体耗时；`request_time - upstream_response_time` 大，多为响应体大或客户端慢。
- **状态码**：413 是 `client_max_body_size` 太小；502 上游不可达/超时/进程崩；504 `proxy_read_timeout` 太短；499 客户端主动断开（通常上游太慢把客户端等走）；403 目录权限或 `autoindex off`。

### TLS 与性能参数

```nginx
ssl_protocols TLSv1.2 TLSv1.3;
ssl_session_cache shared:SSL:10m;
ssl_session_timeout 1d;

worker_processes auto;
worker_connections 10240;
worker_rlimit_nofile 65535;
sendfile on;
tcp_nopush on;
keepalive_timeout 65;
keepalive_requests 1000;

gzip on;
gzip_comp_level 5;
gzip_min_length 1024;
gzip_types text/plain text/css application/json application/javascript;
```

### 判据表

| 现象 | 先看什么 | 结论 |
| --- | --- | --- |
| 502 Bad Gateway | error.log + upstream_connect_time | 上游不可达、进程崩或连接被拒 |
| 504 Gateway Timeout | `proxy_read_timeout` + upstream_response_time | 上游处理慢或超时阈值太短 |
| 413 上传被拒 | `client_max_body_size` | 阈值小于上传体大小 |
| 403 静态目录 | 目录权限与 `autoindex` | 权限不足或目录无索引文件 |
| 改配置不生效 | `nginx -t` 结果与 include 路径 | 语法错 reload 失败，或 server 块没被 include |

### 五个坑

1. **只改主配置不 reload**：`nginx -t` 校验的是磁盘文件，运行进程仍用旧配置；改完必须 `reload`，且先确认 `-t` 通过。
2. **`proxy_pass` 路径尾部斜杠写错**：带不带 `/` 决定 location 前缀是否被替换；拼错会把上游路径多拼或少拼一段，返回 404 或错误页面。
3. **后端真实 IP 丢失**：没配 `X-Forwarded-For`/`X-Real-IP`，上游拿到的是 Nginx 地址；日志与风控都会失真。
4. **worker 打开文件数超限**：并发高时 `worker_rlimit_nofile` 或系统 `ulimit` 太小，报 `too many open files`；要同时调 Nginx 与系统上限。
5. **`return 301` 被浏览器缓存**：强制跳转用 `return 301` 优于 `rewrite`；但 301 会被长期缓存，调试期改用 `302`，避免改回来浏览器还跳旧地址。
