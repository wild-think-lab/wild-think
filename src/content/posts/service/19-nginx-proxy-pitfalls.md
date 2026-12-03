---
title: Nginx 配置的模块化：include、map 与 snippet 怎么组织
description: 反代常见坑：代理路径拼接、转发头传递、缓冲与错误状态区分、请求体大小限制、上游长连接保持与超时配置。
date: 2024-02-18
tags: [Nginx,部署,配置管理]
---

### 起因：反代后路径对不上、偶发 502/504，配置改了几轮仍不稳

Nginx 作为反向代理转发到后端服务，上线后出现路径拼接错位、后端拿不到真实主机与客户端信息，偶发 502 与 504，上传大请求体被拒。排查发现反代配置里尾斜杠、转发头、缓冲、请求体限制和上游长连接几处都有常见坑，单独改一处仍会反复。反代排障要把路径规则、头传递、错误状态区分、body 限制和上游连接逐项核对。本文聚焦代理转发中的实际陷阱，不展开 Nginx 模块化配置组织。

### proxy_pass 尾斜杠与路径拼接

`proxy_pass` 带不带尾斜杠，路径拼接规则不同，是反代最常见的路径错位来源。带 URI（含斜杠或路径）时，Nginx 把匹配 location 的部分替换成 proxy_pass 后的路径；不带 URI 时，原始请求路径完整转发给上游。配置时必须显式确认尾斜杠，避免业务路径被多加或少拼一段。

```nginx
# 带尾斜杠：location 匹配段被替换
location /api/ {
    proxy_pass http://backend/;
}

# 不带尾斜杠：原始路径完整传给上游
location /api/ {
    proxy_pass http://backend;
}

# 带具体路径前缀的转发
location /static/ {
    proxy_pass http://backend/assets/;
}
```

判读要点：访问 `/api/order` 被转发成什么路径，对照 location 匹配与 proxy_pass 规则逐段核对；路径里出现重复前缀或丢失段，多是尾斜杠写法不一致。正则 location 下 proxy_pass 不能带 URI，路径拼接规则更要实测。改路径配置后用 curl 分别打几个路径，确认上游收到的实际 URL 符合预期，而不是只看配置表面。

### Host 与 X-Forwarded-* 传递

反代后后端默认收到的 Host 是上游地址，真实客户端 IP、原始协议和主机名需要通过转发头传递；不设置时后端拿到的是 Nginx 与上游之间的信息，导致生成错误跳转地址、日志记录错来源、鉴权按错误主机判断。

```nginx
location / {
    proxy_pass http://backend;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

头传递要点：`Host` 设为原始请求主机；`X-Real-IP` 记录客户端真实 IP；`X-Forwarded-For` 链式追加来源地址；`X-Forwarded-Proto` 告知原始协议是 HTTP 还是 HTTPS。后端按这些头取真实客户端与协议，生成跳转链接、记录访问日志和做安全判断。多级代理时 XFF 链不能被客户端伪造覆盖，后端只信任可信代理传来的头；转发头缺失是后端"拿不到真实 IP"的直接原因。

### buffer 与 502/504 的区分

反代错误状态要分清含义：502 是 Nginx 没能从上游收到有效响应（上游连接失败、返回坏响应或进程异常）；504 是等待上游响应超时，连接能建立但后端处理过慢。两者根因不同，不能混为"后端挂了"。

| 错误状态 | 含义 | 常见根因 |
| --- | --- | --- |
| 502 Bad Gateway | 上游返回无效响应或连接失败 | 后端进程挂、协议不匹配、上游崩溃、连接被拒 |
| 504 Gateway Timeout | 等待上游响应超时 | 后端处理慢、下游依赖阻塞、超时配置过短 |
| 413 Payload Too Large | 请求体超过限制 | client_max_body_size 配置过小 |
| 503 Service Unavailable | 上游暂时不可用 | 后端维护、过载被摘除或上游节点不可达 |

缓冲相关：`proxy_buffer` 开启时 Nginx 先收完响应再返回后端，后端不等客户端读取；缓冲不足或响应过大可能引发异常。502 先查后端进程存活、端口可达与协议一致；504 看后端耗时与 `proxy_read_timeout`、`proxy_connect_timeout`，区分是后端慢还是超时设太短。错误日志记录上游地址与错误原因，对照状态码定位是连接层还是响应层问题。

### 请求体限制与上游 keepalive

上传或大请求场景，`client_max_body_size` 决定允许的请求体大小，超出返回 413；默认值偏小，文件上传接口要按业务上调。上游长连接（keepalive）复用 Nginx 到后端的连接，避免每个请求新建 TCP 连接，降低后端连接压力与时延。

```nginx
# 请求体大小限制（按业务调整）
client_max_body_size 50m;

# 上游长连接复用配置
upstream backend {
    server 10.0.1.11:8080;
    server 10.0.1.12:8080;
    keepalive 64;
}

location / {
    proxy_pass http://backend;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
}
```

要点：keepalive 在上游块配置连接复用数，location 里用 HTTP/1.1 并清空 Connection 头以支持复用；不配上增长连接，高并发下后端连接数会被反复新建拖高。body 限制要和后端接口、对象存储直传策略一致，前端与代理两侧限制对齐。超时、缓冲和长连接参数按后端实际容量调，不要套用默认值；每次改配置后 `nginx -t` 校验语法，再平滑重载。

缓冲与超时还要联动看：`proxy_buffering` 开启时代理先收完响应再返回，后端不等客户端读取；缓冲不足、响应过大可能引发异常。`proxy_connect_timeout` 控制连上游超时，`proxy_read_timeout` 控制读响应超时，后端慢时先区分是连不上还是处理慢。反代排障顺序：先核对路径拼接与转发头是否正确，再按错误状态码区分连接层与响应层问题，最后调 body 限制、缓冲和上游长连接。改完配置用 curl 带不同路径与大小请求实测，确认上游收到的 URL、头和请求体符合预期，而不是只看配置表面。

上游长连接复用配置在上游块声明 keepalive 数量，location 里用 HTTP/1.1 并清空 Connection 头；不配复用，高并发下后端连接被反复新建，连接数与时延都被抬高。请求体限制在代理与后端两侧对齐，上传接口按业务上调 `client_max_body_size`，前端校验不能作为服务端安全边界。转发头缺失会导致后端拿不到真实客户端 IP 与原始协议，影响跳转生成、日志记录和安全判断；多级代理时 XFF 链防伪造覆盖。每次改配置先 `nginx -t` 校验语法，再平滑重载，避免语法错误导致服务中断。

### 本章要点

- proxy_pass 带不带尾斜杠决定路径替换规则，正则 location 下路径规则需实测；改完用 curl 核对上游收到的实际 URL
- 转发头传递 Host、X-Real-IP、X-Forwarded-For、X-Forwarded-Proto，后端据此取真实客户端与协议；多级代理防头伪造
- 502 是上游无效响应或连接失败，查进程、端口与协议；504 是响应超时，查后端耗时与读取超时配置
- 413 由 client_max_body_size 过小引起，按上传业务上调并与后端、前端限制对齐
- 上游 keepalive 复用连接，配合 HTTP/1.1 与清空 Connection 头，降低高并发下后端连接压力
- 反代参数按后端容量调整，改动先 `nginx -t` 校验语法再平滑重载，错误日志对照状态码分层定位
