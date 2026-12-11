---
title: 第 5 章 · HTTP：一次请求长什么样（手把手）
module: 熟练篇
summary: 从"页面打不开到底是哪一段慢"讲起，用 curl 把 DNS、TCP、TLS、等待、下载五个阶段拆开计时，再逐段读懂请求头、响应头与状态码，最后排掉 301、401、502、413 四类常见问题。
minutes: 100
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；curl 参数两边一致，但装的版本可能不同（CentOS 7 的 curl 7.29 不支持 `--compressed` 的部分组合）。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

- 一台 Linux（Rocky 9 / Ubuntu 22.04）
- `curl`（`curl --version`，建议 7.6x 以上）
- 可选：本机 nginx 跑一个测试站
- 工作目录：`mkdir -p ~/net-lab && cd ~/net-lab`

```bash
cd ~/net-lab
curl --version | head -2
# 预期：curl 7.x 或 8.x，带 libcurl/…
```

**没装**：`sudo dnf install -y curl` 或 `sudo apt install -y curl`。

## 一、先弄懂：一次 HTTP 请求的五段时间

```
[0] DNS 解析          name lookup
[1] TCP 三次握手      connect
[2] TLS 握手（HTTPS）appconnect
[3] 发送请求 → 首字节  starttransfer（服务端处理时间）
[4] 接收正文          total
```

分别对应 curl 的 `time_namelookup`、`time_connect`、`time_appconnect`、`time_starttransfer`、`time_total`。

**这五段决定了"慢"到底慢在哪**：

| 慢的阶段 | 说明 | 典型原因 |
| --- | --- | --- |
| namelookup | DNS 慢 | nameserver 不可达、解析链长 |
| connect | 网络或服务不可达 | 防火墙、路由、端口没开 |
| appconnect | TLS 慢 | 证书链长、握手参数差、跨洋 RTT |
| starttransfer | 服务端慢 | 应用卡、数据库慢、上游超时 |
| total | 传输慢 | 带宽小、正文大、压缩没开 |

**不要用"网页慢"这一句话去排查**，先把五段拆出来。

### 请求与响应的结构

```http
POST /api/orders HTTP/1.1          ← 请求行：方法 路径 版本
Host: api.example.com              ← 请求头
Content-Type: application/json
Content-Length: 42

{"item":"x"}                       ← 请求体
```

```http
HTTP/1.1 502 Bad Gateway           ← 状态行
Server: nginx/1.24.0               ← 响应头
Content-Type: text/html
Content-Length: 157

<html>...                          ← 响应体
```

**方法语义**：GET 查（幂等）、POST 建（非幂等）、PUT 全量改（幂等）、PATCH 局部改、DELETE 删（幂等）。**幂等性决定能不能安全重试**。

**状态码分段**：

| 段 | 含义 | 排查方向 |
| --- | --- | --- |
| 2xx | 成功 | — |
| 3xx | 重定向 | Location 头、循环跳转 |
| 4xx | 客户端错 | 参数、认证、权限、体积 |
| 5xx | 服务端错 | 应用日志、上游、超时 |

## 二、动手 A：五段计时

### 第 1 步：写出计时模板

```bash
cat > timing.txt <<'EOF'
    time_namelookup:  %{time_namelookup}s
       time_connect:  %{time_connect}s
    time_appconnect:  %{time_appconnect}s
   time_pretransfer:  %{time_pretransfer}s
 time_starttransfer:  %{time_starttransfer}s
                     ----------
         time_total:  %{time_total}s
EOF

curl -sS -o /dev/null -w @timing.txt https://example.com
# 预期：六行时间，total 一般 < 1s
```

**`-o /dev/null` 丢掉正文**，只看时间；`-w @file` 从文件读格式，避免命令行转义地狱。

### 第 2 步：读懂一次真实结果

```bash
curl -sS -o /dev/null -w @timing.txt https://www.baidu.com
# 示例输出：
#     time_namelookup:  0.012s
#        time_connect:  0.035s
#     time_appconnect:  0.098s
#  time_starttransfer:  0.152s
#          time_total:  0.161s
```

算法：

- DNS：`namelookup`
- TCP：`connect - namelookup`
- TLS：`appconnect - connect`
- 服务端：`starttransfer - appconnect`
- 下载：`total - starttransfer`

### 第 3 步：故意制造每一段变慢

```bash
# DNS 慢：指定一个不可达 DNS
curl -sS -o /dev/null -w @timing.txt --dns-servers 192.0.2.1 https://example.com
# 预期：报错或 namelookup 明显变长

# 连接慢：连一个黑洞地址
curl -sS -o /dev/null -w @timing.txt --connect-timeout 3 http://192.0.2.1
# 预期：curl: (28) Connection timed out

# 服务端慢：请求一个 sleep 接口（下面自建）
```

自建一个"服务端慢"的测试站：

```bash
cat > slow_server.py <<'EOF'
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith("/slow"):
            time.sleep(3)
        body = b"ok"
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a): pass

HTTPServer(("127.0.0.1", 8088), H).serve_forever()
EOF

python3 slow_server.py &
sleep 1
curl -sS -o /dev/null -w @timing.txt http://127.0.0.1:8088/slow
# 预期：time_starttransfer ≈ 3s，time_total ≈ 3s
```

**这就是"服务端慢"的特征**：`starttransfer - appconnect` 很大，其它段正常。

## 三、动手 B：完整看一次请求与响应

### 第 1 步：`-v` 看握手与头部

```bash
curl -sv http://127.0.0.1:8088/ 2>&1 | head -20
# 预期：
# > GET / HTTP/1.1
# > Host: 127.0.0.1:8088
# > User-Agent: curl/...
# > Accept: */*
# < HTTP/1.0 200 OK
# < Content-Type: text/plain
```

**`>` 是发出去的，`<` 是收回来的**，这是读 curl 日志的基本规则。

### 第 2 步：只看响应头

```bash
curl -sSI https://example.com
# 预期：HTTP/2 200 与若干响应头

curl -sS -D - -o /dev/null http://127.0.0.1:8088/
# 预期：-D - 把响应头打到 stdout
```

### 第 3 步：常用的四个请求头

```bash
# 带 Host（虚拟主机测试）
curl -sS -H 'Host: demo.local' http://127.0.0.1:8088/ -o /dev/null -w '%{http_code}\n'

# 带认证
curl -sS -H 'Authorization: Bearer test-token' http://127.0.0.1:8088/ -o /dev/null -w '%{http_code}\n'

# JSON 请求体
curl -sS -X POST -H 'Content-Type: application/json' \
  -d '{"item":"x"}' http://127.0.0.1:8088/ -o /dev/null -w '%{http_code}\n'

# 跟随重定向并看最终地址
curl -sSL -o /dev/null -w '%{url_effective} %{http_code}\n' http://github.com
# 预期：https://github.com/ 200
```

**`-L` 不加就会停在 301**，这是"curl 拿到 301 但浏览器正常"的原因。

### 第 4 步：模拟慢客户端与限速（测超时逻辑）

```bash
curl -sS --max-time 2 http://127.0.0.1:8088/slow -o /dev/null
# 预期：curl: (28) Operation timed out after 2002 milliseconds

curl -sS --limit-rate 10k -o /tmp/big.bin https://example.com -w '%{speed_download}\n'
# 预期：速度被限制在 10k 附近
```

## 四、动手 C：四类高频状态码怎么排

### 第 1 步：301/302 重定向

```bash
curl -sSI http://github.com | head -3
# 预期：HTTP/1.1 301 Moved Permanently 与 Location: https://github.com/

curl -sSI -L http://github.com | grep -E "^HTTP|^location" -i
# 预期：先 301 再 200（或 301→301→200）
```

**排查看三点**：

1. `Location` 指向哪里（是否指向自己 → 死循环）；
2. `-L` 后 `%{num_redirects}` 是多少（`>5` 一般异常）；
3. 跳转链里是否 http→https→http 反复。

```bash
curl -sS -o /dev/null -L -w 'redirects=%{num_redirects} final=%{url_effective}\n' http://github.com
# 预期：redirects=1 或 2
```

### 第 2 步：401/403 认证与权限

```bash
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8088/admin
# 预期：200（我们的 mock 不做鉴权）

# 真实场景用 nginx 造 401
```

用 nginx 造一个 401：

```bash
docker run -d --name nginx-auth -p 8089:80 nginx:1.27-alpine
docker exec nginx-auth sh -c 'printf "server{listen 80;location / {auth_basic \"x\";auth_basic_user_file /etc/nginx/.htpasswd;root /usr/share/nginx/html;}}" > /etc/nginx/conf.d/default.conf && nginx -s reload'

curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8089/
# 预期：401

curl -sSI http://127.0.0.1:8089/ | grep -i www-authenticate
# 预期：WWW-Authenticate: Basic realm="x"
```

| 码 | 含义 | 先查 |
| --- | --- | --- |
| 401 | 未认证 | `WWW-Authenticate`、token 是否带 |
| 403 | 已认证但无权限 | 文件权限、目录索引、IP 白名单 |
| 404 | 资源不存在 | 路径、rewrite、root 配置 |
| 405 | 方法不允许 | 用了 POST 但只允许 GET |

### 第 3 步：502/504 网关错误

```bash
# 造一个 502：把 nginx 的上游指向不存在的端口
docker run -d --name nginx-502 -p 8090:80 nginx:1.27-alpine
docker exec nginx-502 sh -c 'printf "server{listen 80;location / {proxy_pass http://127.0.0.1:9999;}}" > /etc/nginx/conf.d/default.conf && nginx -s reload'

curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8090/
# 预期：502

docker logs nginx-502 2>&1 | tail -3
# 预期：connect() failed (111: Connection refused) while connecting to upstream
```

**502 的定位口诀**：网关连不上上游 → 看上游进程、端口、`proxy_pass` 地址。

```bash
# 造 504：上游挂着不返回
docker exec nginx-502 sh -c 'printf "server{listen 80;location / {proxy_pass http://127.0.0.1:8088/slow;proxy_read_timeout 2s;}}" > /etc/nginx/conf.d/default.conf && nginx -s reload'
```

```bash
# 注意：容器内 127.0.0.1 指容器自己，这里仅演示配置写法；
# 实际测试把 proxy_pass 换成宿主机 IP 或 link 别名
```

**504 的定位口诀**：上游没在超时时间内响应 → 查应用耗时与 `proxy_read_timeout`。

### 第 4 步：413 请求体过大

```bash
head -c 3000000 /dev/zero > /tmp/3mb.bin
curl -sS -o /dev/null -w '%{http_code}\n' -F 'file=@/tmp/3mb.bin' http://127.0.0.1:8089/
# 预期：413（nginx 默认 client_max_body_size 1m）
```

处置：nginx 加 `client_max_body_size 50m;`；k8s Ingress 加 `nginx.ingress.kubernetes.io/proxy-body-size: 50m`。

## 五、动手 D：把排查做成一条命令

```bash
cat > httpcheck.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

URL=${1:?用法: $0 <url>}

echo "== 头部与状态 =="
curl -sSI --max-time 10 "$URL" | head -5

echo "== 五段耗时 =="
curl -sS -o /dev/null --max-time 10 -w \
'DNS=%{time_namelookup}s TCP=%{time_connect}s TLS=%{time_appconnect}s TTFB=%{time_starttransfer}s TOTAL=%{time_total}s CODE=%{http_code}\n' \
"$URL"

echo "== 跳转链 =="
curl -sS -o /dev/null -L --max-time 10 -w 'redirects=%{num_redirects} final=%{url_effective}\n' "$URL"
EOF

chmod +x httpcheck.sh
./httpcheck.sh https://example.com
# 预期：三段输出，CODE=200
```

## 六、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `namelookup` 很长 | DNS 慢/不可达 | `dig`、`resolv.conf` |
| `connect` 超时 | 端口/防火墙/路由 | `ss -lntp`、`telnet ip port` |
| `appconnect` 很长 | TLS 握手慢 | `openssl s_client`、证书链 |
| `starttransfer` 很长 | 服务端慢 | 应用日志、上游耗时 |
| `total` 远大于 `starttransfer` | 下载慢/正文大 | 压缩、限速、带宽 |
| 301 循环 | Location 指回自己 | `-L -w num_redirects` |
| 401 但 token 已带 | 头名或前缀错 | `-v` 看实际发出的头 |
| 403 | 文件权限/目录禁止 | nginx `error.log` |
| 502 | 上游连不上 | 上游进程、`proxy_pass` |
| 504 | 上游超时 | 应用耗时、`proxy_read_timeout` |
| 413 | 请求体超限 | `client_max_body_size` |

## 七、五个坑

1. **只看"慢"不看分段**
   现象：优化半天代码，其实慢在 DNS。
   怎么避免：先跑五段计时。

2. **`curl` 不带 `-L` 就下结论**
   现象：拿到 301 以为服务坏了。
   怎么避免：`-L` + `%{num_redirects}`。

3. **用 `ping` 判断 HTTP 是否可用**
   现象：能 ping 通但 502。
   怎么避免：HTTP 层用 curl，网络层才用 ping。

4. **忽略 Host 头**
   现象：IP 直接访问正常，域名访问 404。
   怎么避免：`-H 'Host: xxx'` 模拟真实请求。

5. **拿 5xx 去查客户端**
   现象：让前端改代码，实际是上游挂了。
   怎么避免：按状态码分段定位，5xx 先看服务端日志。

## 八、本章要点与练习

**要点**

- 五段计时：DNS、TCP、TLS、TTFB、下载，`-w` 一次拿全；
- `>` 发出、`<` 收到，`-v` 是读 HTTP 的基本功；
- 301 看 Location 与跳转次数，401/403 看认证头与权限，502 看上游连通，504 看上游耗时；
- 413 是体积限制，改 `client_max_body_size`。

**练习**

1. 用 `-w` 测 3 个站点的五段耗时，指出各自最慢的一段。
2. 造一个 401 场景，用 `-v` 确认请求头里到底有没有带认证。
3. 造 502 并只看 nginx 日志就定位到"上游拒绝连接"。
4. 上传 3MB 文件复现 413，改配置后成功。
5. 把 `httpcheck.sh` 的输出整理成表格，对比两个环境的差异。
