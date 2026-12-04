---
title: Nginx 反向代理：配置骨架、缓冲调优与 502/504 排查
description: proxy_pass 路径拼接，必设转发头部，缓冲超时分组，502/504/499 归因顺序，上游健康检查定位。
date: 2022-04-19
tags: [Nginx,TLS,排障,运维]
---

### 起因：反向代理搭起来后，路径对不上、超时高发，502 和 504 分不清先查谁

Nginx 做反向代理是常见入口，但配置细节直接影响转发正确性与排障效率：`proxy_pass` 带不带 URI 会改变路径拼接，头部少传了后端拿不到真实信息，缓冲与超时不当会在长请求上出错，出问题时 502、504、499 各有归属。本篇给一套能上线的代理骨架，讲路径拼接、必设头部、缓冲超时、三类错误归因顺序、上游健康检查与日志定位；聚焦反向代理转发，不展开静态站点与 TLS 基线全套。

### 配置骨架：proxy_pass 与路径拼接差异

`proxy_pass` 末尾带不带 URI 是最容易写错的地方。不带路径（`http://backend`）时，Nginx 把原始请求 URI 完整转发给上游；带路径（`http://backend/api/`）时，会用该路径替换匹配 location 的那一段。规则记不住就容易出现后端收到重复前缀或路径被截断。先画清 location 匹配段与替换段，再决定 proxy_pass 写法。

```nginx
# 不带 URI：原始路径原样转发
location /app/ {
    proxy_pass http://10.0.0.20:8080;
}

# 带 URI：/app/ 被替换为 /api/，如 /app/x → /api/x
location /internal/ {
    proxy_pass http://10.0.0.20:8080/api/;
}
```

验证路径最直接的方式是看后端访问日志里收到的 URI，或抓转发请求。rewrite 与 proxy_pass 组合时尤其要确认替换结果，避免一层匹配一层改写导致路径错位。上游地址用域名时留意解析缓存，变更后端 IP 后确认 Nginx 取到新地址；多后端放 upstream 块统一管理，避免散落在各 location。

### proxy_set_header 必设四项

代理后默认只传少量头部，后端拿不到真实客户端与原始协议信息。必设四项：`Host`（原始主机名）、`X-Real-IP`（真实客户端 IP）、`X-Forwarded-For`（逐级追加客户端链）、`X-Forwarded-Proto`（原始协议 http/https）。缺这些，后端日志与鉴权会把请求当成来自代理机器，HTTPS 判断也会失效。

```nginx
location / {
    proxy_pass http://backend;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

`X-Forwarded-For` 用 `$proxy_add_x_forwarded_for` 在已有链上追加，而不是覆盖；后端可信地读取最右侧可信任段，防止伪造头部。WebSocket、SSE 等长连接还要单独传 Upgrade 与 Connection 头部，普通 HTTP 转发不涉及。头部约定在代理与后端之间统一，避免两侧对真实 IP 的理解不一致。

### 缓冲、超时与长请求

`proxy_buffering` 决定后端响应是否先缓冲到 Nginx 再返回客户端：开启缓冲，后端快速释放，响应体存盘或内存；关闭缓冲，响应边收边发，适合大文件流式下载与 SSE。`proxy_read_timeout` 是两次读之间的等待超时，后端处理慢、长时间不出数据会触发 504；`proxy_send_timeout` 控制向上游发请求体的时限。长请求（上传、报表生成、轮询）要单独评估缓冲与超时，别用全局默认套所有接口。

```nginx
# 大文件流式：关闭缓冲，加长读超时
location /download/ {
    proxy_pass http://backend;
    proxy_buffering off;
    proxy_read_timeout 300s;
}

# 普通接口缓冲开启，超时按业务设
location /api/ {
    proxy_pass http://backend;
    proxy_buffering on;
    proxy_read_timeout 30s;
}
```

缓冲开太大，响应体堆在 Nginx 内存或临时目录，占磁盘与连接；缓冲关太快又让长连接长时间占用上游。上传接口关注 `client_max_body_size` 与发送超时，避免请求体到一半被断。超时设置按接口分组，把慢接口和普通接口分开，不要为了一个报表接口把全局读超时拉到几分钟。

### 502、504、499 归因顺序

三类错误先分清：502 是代理收到上游无效响应或连接被拒，偏向后端进程、端口、崩溃或协议不匹配；504 是等待上游响应超时，偏向后端处理慢、阻塞或超时设短；499 是客户端在代理响应前主动断开，多见于前端超时取消、用户离开或请求过大。归因顺序：先看上游是否存活与端口监听，再看后端处理耗时与错误日志，最后看客户端侧超时与取消。

| 错误码 | 含义 | 先查方向 |
| --- | --- | --- |
| 502 | 上游无效响应或连接被拒 | 后端进程/端口、崩溃重启、协议匹配 |
| 504 | 等待上游响应超时 | 后端慢查询/阻塞、读超时是否过短 |
| 499 | 客户端主动断开 | 前端超时取消、用户离开、请求体积 |
| 长连接失败 | WebSocket/SSE 断连 | Upgrade/Connection 头部与缓冲设置 |

不要看到 502 就先调超时：502 很多是后端没起来或崩溃，加超时不解决连接问题；504 才是时间维度不够。499 若是上游太慢导致前端放弃，根因仍在后端性能，只是表现在客户端断开。排查时把 Nginx 错误日志、后端日志与客户端行为按时间线对齐。

### upstream 健康检查与日志定位

多后端用 upstream 块定义，`max_fails` 与 `fail_timeout` 控制失败判定：在超时窗口内达到失败次数，暂时摘除该后端，到时间再恢复。被动健康检查靠请求失败统计，主动健康检查需商业版或额外组件。日志里加 `$upstream_response_time` 与 `$upstream_addr`，能区分耗时在代理还是上游、命中了哪个后端。

```nginx
upstream backend {
    server 10.0.0.20:8080 max_fails=3 fail_timeout=10s;
    server 10.0.0.21:8080 max_fails=3 fail_timeout=10s;
}

log_format proxy '$remote_addr "$request" $status '
                 'upstream=$upstream_addr '
                 'upstream_time=$upstream_response_time '
                 'request_time=$request_time';
```

定位慢请求先看 `request_time` 与 `upstream_response_time` 差值：差值大说明耗时在代理层（队列、缓冲、网络），上游时间长说明后端慢。摘除后端后确认流量是否正确转到其他节点，避免 `max_fails` 设置不当导致误摘或带病节点一直接流量。定期统计各上游错误率与响应时间，后端发布后核对健康状态与命中率。

### 本章要点

- `proxy_pass` 不带 URI 原样转发，带 URI 替换匹配段；先画清 location 与替换段，以后端日志收到的路径为准验证。
- 必设 Host、X-Real-IP、X-Forwarded-For、X-Forwarded-Proto，XFF 追加不覆盖，后端按可信段读真实 IP。
- 缓冲按接口选：流式与长连接关缓冲，普通接口开缓冲；读超时按慢接口分组，不上调全局默认。
- 502 查后端存活与崩溃，504 查后端耗时与超时，499 查客户端取消，根因可能仍在后端性能。
- upstream 用 max_fails/fail_timeout 做被动摘除，日志记 upstream_addr 与 upstream_response_time 定位节点与耗时。
- 错误日志、后端日志与客户端行为按时间线对齐，发布后核对健康状态与各上游错误率。
