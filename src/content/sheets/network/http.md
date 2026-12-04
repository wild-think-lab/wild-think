---
title: HTTP 速查
summary: 方法与幂等、易混状态码、请求响应头、缓存语义与连接复用，配 curl 排障序列、耗时分段判读和常见误用。
group: 网络
order: 5
tags: [HTTP, 网络, 排障]
---

### 方法与幂等

| 方法 | 语义 | 幂等 | 请求体 |
| --- | --- | --- | --- |
| GET | 读取 | 是 | 不应有 |
| HEAD | 只要响应头 | 是 | 否 |
| POST | 创建/提交 | 否 | 是 |
| PUT | 全量替换 | 是 | 是 |
| PATCH | 部分更新 | 否 | 是 |
| DELETE | 删除 | 是 | 可选 |
| OPTIONS | 预检/能力探测 | 是 | 否 |

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://example.com   # GET 只看状态码
curl -sI https://example.com                                    # HEAD 取响应头
curl -X POST -H "Content-Type: application/json" -d '{"a":1}' https://api/x
curl -X DELETE https://api/x/12                                # DELETE 可安全重试
```

幂等决定能不能安全重试：GET/PUT/DELETE 重复打同一请求结果一致；POST 重试可能重复创建，要靠客户端幂等键（Idempotency-Key）兜底。读接口走 GET，不要把写操作塞到 GET 里。

### 状态码与易混组

```bash
# 1xx 信息：100 Continue、101 Switching Protocols
# 2xx 成功：200 OK、201 Created、202 Accepted、204 No Content、206 Partial Content
# 3xx 重定向：301 永久、302 临时、303 见其他、304 未修改、307/308 保持方法与体
# 4xx 客户端：400 错误 401 未认证 403 禁止 404 不存在 405 方法不允许 408 超时 409 冲突 429 限流
# 5xx 服务端：500 内部错误 501 未实现 502 网关错误 503 不可用 504 网关超时 505 版本不支持
```

最常被混淆的两组：

- **401 vs 403**：401 是没带或凭证无效（未认证），403 是认证通过但没有权限；先补登录再谈授权。
- **502 vs 504**：502 是网关拿到上游非法/不完整响应，504 是网关等上游超时；前者查上游进程与协议，后者查上游处理耗时。

### 请求与响应头

```bash
# 请求侧关键头
Host               # 目标主机，HTTP/1.1 必带
User-Agent         # 客户端标识
Accept             # 能接受的类型
Accept-Encoding    # 压缩方式 gzip/br
Authorization      # 认证 Bearer/Basic
Content-Type       # 请求体类型
If-None-Match      # 条件请求，配合 ETag
X-Forwarded-For    # 代理链真实 IP
# 响应侧关键头
Content-Type       # 响应体类型，带 charset 更明确
Cache-Control      # 缓存策略
ETag               # 内容指纹
Location           # 重定向目标，3xx 必带
Retry-After        # 何时可重试，429/503 用
Vary               # 缓存按哪些头区分
```

`Content-Type` 缺 charset 时浏览器可能猜错编码；响应体是 JSON 时建议写明 `application/json; charset=utf-8`。`X-Forwarded-For` 是逗号分隔的代理链，取最左第一个可信段要靠可信代理清单，不能直接信客户端传的值。

### 缓存语义

```bash
no-store         # 完全不缓存任何副本
no-cache         # 可存，但每次用前必须验证
private          # 只允许浏览器缓存
public           # 允许中间代理缓存
max-age=3600     # 缓存存活 1 秒数
s-maxage=600     # 只对共享缓存生效
must-revalidate  # 过期后必须回源验证
immutable        # 内容永不变，配合 hash 文件名
```

验证型缓存流程：客户端带 `If-None-Match: <etag>`，服务端比对一致返回 `304`（不带体），省带宽但仍有一次往返。`immutable` 加长 `max-age` 能让浏览器在有效期内完全跳过请求，是静态资源最强缓存；接口与个人数据不要用 `public`。

### 协议与连接复用

```bash
HTTP/1.0   # 每请求一条短连接
HTTP/1.1   # 默认 keep-alive，队头阻塞：同一连接一次一个请求
HTTP/2     # 单连接多路复用 + HPACK 头部压缩，通常需 TLS
HTTP/3     # QUIC 跑在 UDP，解决 TCP 队头阻塞与握手延迟
```

HTTP/1.1 队头阻塞下浏览器靠并发多个连接绕过；HTTP/2 把多个请求复用在一条连接上，但 TCP 丢包仍会让所有流等待，即“TCP 队头阻塞”，由 HTTP/3 的 QUIC 解决。抓包看到复用同一五元组、并发多个流，才是 HTTP/2。

### 常用组合

```bash
# ① 先看状态码，判断成败落在哪一层
curl -s -o /dev/null -w "code=%{http_code}\n" https://example.com

# ② 再看耗时分解：DNS / 连接 / TLS / 首字节 / 总量
curl -w "dns=%{time_namelookup} connect=%{time_connect} tls=%{time_appconnect} ttfb=%{time_starttransfer} total=%{time_total}\n" -o /dev/null -s https://example.com

# ③ 跟随重定向链，记录最终地址与每一跳
curl -sL -o /dev/null -w "%{http_code} -> %{url_effective}\n" https://example.com

# ④ 指定 Host 测虚拟主机，绕过 DNS
curl -H "Host: api.example.com" http://10.0.0.5/

# ⑤ 上传文件与表单
curl -F "file=@a.png" https://api/upload
```

排障先看状态码定层级，再用耗时分解定位慢在连接还是处理，最后才翻响应体；不要一开始就盯大段 HTML/JSON。

### 输出怎么读

`curl -w` 各阶段是相对计时：`time_namelookup` 到 DNS 结束，`time_connect` 到 TCP 握手完成，`time_appconnect` 到 TLS 握手完成，`time_starttransfer` 是首字节到达（TTFB），`time_total` 是全部结束。

| 现象 | 判读 |
| --- | --- |
| DNS 段长 | 递归 DNS 慢或不可达 |
| connect 段长 | 目标端口不通、防火墙丢包 |
| TLS 段长 | 证书校验、协议版本或 SNI 问题 |
| TTFB 长 | 服务端处理慢，不是网络 |
| total 远大于 TTFB | 响应体大、带宽受限 |
| 偶发超时 | 连接池复用了死的 keep-alive 连接 |

TTFB 与 total 的差值对应响应传输阶段；握手阶段（DNS+connect+TLS）占比高属于连接问题，TTFB 占比高属于后端处理问题。

### 五个坑

1. **301 被浏览器永久缓存**：调试阶段用 302/307，否则旧缓存会让后续请求不再访问源站，改不回来要清浏览器缓存。
2. **304 带响应体**：验证型缓存命中 304 不能带实体体，否则客户端缓存行为错乱；304 只回头。
3. **Content-Length 与实际不符**：长度对不上会导致客户端挂起、截断或重读；分块传输 `chunked` 时不能再带 Content-Length。
4. **POST 被盲目重试**：非幂等写操作重试会重复下单/重复创建；先确认幂等性，再决定是否加自动重试与幂等键。
5. **CORS 预检失败**：`OPTIONS` 预检被拦时后续真实请求根本发不出去；先查预检返回的头与状态码，不要只看业务请求日志。
