---
title: curl 与 HTTP 调试速查
summary: 请求构造、响应只取需要字段、耗时分段拆解、上传下载与断点续传、代理证书与常用排障组合，照抄即用。
group: 开发工具
order: 2
tags: [curl, http, 调试, 接口]
---

### 基础命令

```bash
curl -s https://api.example.com/health | jq          # 静默不打印进度，配合 jq 格式化 JSON
curl -i https://api.example.com/health              # 响应头与 body 一起输出
curl -I https://example.com                          # 只取响应头（HEAD 请求）
curl -v https://example.com                          # 完整握手与收发过程，排连接问题
curl -L https://example.com                          # 跟随 301/302 重定向
curl -o out.json https://api.example.com/data       # body 落盘到指定文件
```

### 构造请求

```bash
# JSON POST（注意显式声明 Content-Type）
curl -X POST https://api.example.com/users \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer $TOKEN' \
  -d '{"name":"alice","age":30}'

# 表单提交（默认 application/x-www-form-urlencoded）
curl -X POST https://api.example.com/login \
  -d 'user=alice' -d 'pass=secret'

# 上传文件（multipart/form-data）
curl -X POST https://api.example.com/upload \
  -F 'file=@./a.png' -F 'name=pic'

# 查询参数（中文/空格自动 URL 编码）
curl -G https://api.example.com/search --data-urlencode 'q=中文 空格'

# 自定义头与伪装 UA
curl -H 'User-Agent: Mozilla/5.0' -H 'X-Trace-Id: abc123' https://example.com

# 其他方法
curl -X PUT https://api.example.com/users/1
curl -X DELETE https://api.example.com/users/1
curl -X PATCH https://api.example.com/users/1
```

### 常用组合

```bash
# ① 接口探活：状态码 + 总耗时，再取服务端错误信息
curl -s -o /dev/null -w '%{http_code} %{time_total}\n' https://api.example.com/health
curl -s https://api.example.com/x | jq '.error, .message'

# ② 跟踪重定向链，看每一跳的 Location
curl -sIL https://example.com | grep -E 'HTTP/|Location'

# ③ 检查压缩是否开启、协商到哪个协议版本
curl -sI -H 'Accept-Encoding: gzip, br' https://example.com | grep -i content-encoding
curl -sI --http2 https://example.com | head -1
curl -sI --http3 https://example.com | head -1

# ④ 走代理与双向 TLS 测试
curl -x http://127.0.0.1:7890 https://example.com
curl --socks5-hostname 127.0.0.1:1080 https://example.com
curl --cert client.pem --key client.key https://example.com/mtls

# ⑤ 轻量并发：xargs 并行 10，逐条回状态码
seq 100 | xargs -P 10 -I{} curl -s -o /dev/null -w '%{http_code}\n' https://example.com
```

### 只取需要的部分

```bash
# 只取响应头
curl -s -D - -o /dev/null https://example.com

# 只看状态码
curl -s -o /dev/null -w '%{http_code}\n' https://example.com

# 提取 JSON 字段
curl -s https://api.example.com/users | jq -r '.[].name'
curl -s https://api.example.com/users | jq '.[] | select(.age > 25)'
```

### 耗时拆解（排"慢"）

```bash
curl -s -o /dev/null -w '
dns:      %{time_namelookup}
tcp:      %{time_connect}
tls:      %{time_appconnect}
ttfb:     %{time_starttransfer}
total:    %{time_total}
size:     %{size_download}
speed:    %{speed_download}
http:     %{http_code}
' https://example.com
```

| 差值 | 指向 |
| --- | --- |
| `time_namelookup` 大 | DNS 解析慢，换 DNS 或加本地缓存 |
| `time_connect - dns` 大 | 网络 RTT 高，跨地域或丢包 |
| `time_appconnect - connect` 大 | TLS 握手慢，证书链大或对端 CPU 弱 |
| `time_starttransfer - appconnect` 大 | **后端处理慢**，最该查的一段 |
| `time_total - ttfb` 大 | 响应体大或出口带宽小 |

### 下载、续传与认证

```bash
curl -O https://example.com/big.iso                          # 用远端文件名保存
curl -C - -O https://example.com/big.iso                     # 断点续传
curl -o big.iso --limit-rate 2M https://example.com/big.iso  # 限速
curl -r 0-1023 https://example.com/big.iso                   # Range 分段请求
curl -u user:pass https://example.com                        # Basic Auth
curl -b 'session=abc' https://example.com                    # 带 Cookie
curl -c cookies.txt -b cookies.txt https://example.com       # 保存并复用 Cookie
```

### 输出怎么读

- `%{http_code}`：`2xx` 成功；`3xx` 未加 `-L` 会停在跳转；`4xx` 客户端请求问题；`5xx` 服务端问题；`000` 表示根本没建立连接（超时/DNS/网络层）。
- `%{time_starttransfer}`（TTFB）是判断后端快慢的核心字段；它之前的段都属于网络与握手，之后才是响应体传输。
- `%{size_download}` 为 0 但有状态码，常见于被网关拦截返回空体；`%{speed_download}` 持续很低说明带宽受限。
- jq 常用：`jq '.'` 格式化、`jq -r` 原样输出去引号、`jq keys` 看字段、`jq length` 取长度、`jq 'map(select(.status=="ok"))'` 过滤、`jq --arg v "$VAR" '.[]|select(.name==$v)'` 传变量。

### 判据表

| 现象 | 先看什么 | 结论 |
| --- | --- | --- |
| 返回 000 连不上 | `time_namelookup` / `time_connect` | DNS 或网络层失败，不是业务接口问题 |
| 一直 401/403 | `-H Authorization`、`-u`、Cookie | 凭据或来源头没带对，先核对鉴权头 |
| JSON 报错解析失败 | 响应体前几行 | 可能返回了 HTML 错误页，先看 body 内容 |
| 慢但 TTFB 正常 | `size_download` 与带宽 | 响应体过大或下载带宽不足 |
| 中文参数变乱码 | 是否用 `--data-urlencode` | 手动拼 query 没编码，特殊字符被截断 |

### 五个坑

1. **Content-Type 漏配**：`-d` 默认按 `application/x-www-form-urlencoded` 发送，发 JSON 必须显式 `-H 'Content-Type: application/json'`，否则后端按表单解析。
2. **`-k` 别进生产**：忽略证书校验只用于自签测试；生产环境继续 `-k` 会让中间人攻击失去检测能力，应修证书链而非关校验。
3. **不设超时会卡死**：默认无连接/总时长上限，对端挂起时命令会长时间阻塞；排障命令配 `--connect-timeout 5 --max-time 30`。
4. **查询参数别手拼**：含中文、空格、`&`、`=` 的值必须用 `--data-urlencode`；直接拼进 URL 会被截断或破坏参数结构。
5. **复用 Cookie 要成对**：`-c` 写 jar、`-b` 读 jar；只 `-b` 不 `-c` 会丢会话更新，只 `-c` 不 `-b` 每次都是新会话。
