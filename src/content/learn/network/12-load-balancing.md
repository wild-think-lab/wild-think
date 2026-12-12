---
title: 第 12 章 · 负载均衡与代理：四层与七层分工（手把手）
module: 熟练篇
summary: 从"一台后端扛不住，加一台反而打到一台"讲起，先分清四层与七层、转发模式、健康检查与调度算法，再用 nginx 搭一个七层反代 + upstream 双后端，用 HAProxy 搭四层 TCP 转发，最后做健康检查与故障转移的实测。
minutes: 115
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky 用 `dnf`，Ubuntu/Debian 用 `apt`；**包名差异**：Rocky 用 `nginx`、`haproxy`（在 EPEL/AppStream 里），Ubuntu 用 `nginx`、`haproxy`；CentOS 7 的 nginx 版本是 1.20，**没有 `proxy_next_upstream_tries` 的新写法**。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| 一台 Linux | 装 nginx | 本章全部可在单机完成 |
| 两个后端 | 用两个端口模拟 | 8081 / 8082 |
| 工具 | `curl`、`ss`、`ab` 或 `wrk`（可选） | 压测 |

```bash
sudo dnf install -y nginx curl 2>/dev/null || sudo apt install -y nginx curl
nginx -v 2>&1
# 预期：nginx version: nginx/1.2x
```

```bash
# 起两个"后端"，用 python 起静态服务模拟
mkdir -p ~/lb/backend1 ~/lb/backend2
echo "BACKEND-1" > ~/lb/backend1/index.html
echo "BACKEND-2" > ~/lb/backend2/index.html
cd ~/lb/backend1 && (python3 -m http.server 8081 >/dev/null 2>&1 &)
cd ~/lb/backend2 && (python3 -m http.server 8082 >/dev/null 2>&1 &)
sleep 1
curl -s http://127.0.0.1:8081/; curl -s http://127.0.0.1:8082/
# 预期：BACKEND-1 与 BACKEND-2
```

**没有 python3**：用 `dnf install -y python3`，或直接起两个 nginx 站点。

## 一、先弄懂：四层与七层的分工

| 维度 | 四层（L4） | 七层（L7） |
| --- | --- | --- |
| 看什么 | IP + 端口 + TCP 标志 | HTTP 方法、路径、Host、Header |
| 能做 | 转发、NAT、连接复用 | 路由、改写、灰度、限流 |
| 典型 | LVS、HAProxy tcp、云 SLB | nginx、HAProxy http、Envoy |
| 代价 | 快、便宜 | 解析开销，慢一些 |
| 不能做 | 按 URL 分流 | 非 HTTP 协议 |

### 三种转发方式

| 方式 | 谁看到真实客户端 IP | 说明 |
| --- | --- | --- |
| 反向代理（L7） | 后端只看到代理 IP（除非 `X-Forwarded-For`） | 最常用 |
| NAT / DR（L4） | 取决于模式 | 性能最好，配置复杂 |
| 隧道 | 需要额外封装 | 少用 |

### 四个调度算法

| 算法 | 特点 | 适用 |
| --- | --- | --- |
| `round-robin`（默认） | 轮询 | 后端同质 |
| `least_conn` | 连接最少优先 | 请求耗时差异大 |
| `ip_hash` | 按源 IP 粘性 | 有会话且不想共享 session |
| `random two` | 随机两台再选优 | 大规模、低延迟 |

### 健康检查的两种思路

- **被动**（nginx 默认 `max_fails`/`fail_timeout`）：等请求失败才标记；
- **主动**（HAProxy `option httpchk`）：定期探测。

**只有被动检查时，故障后最多会有一小段请求打到坏节点**——这是"加了机器反而偶发 502"的常见原因。

## 二、动手 A：nginx 七层反代 + upstream

### 第 1 步：最简反代

```bash
sudo tee /etc/nginx/conf.d/lb.conf >/dev/null <<'EOF'
server {
    listen 8080;
    server_name _;
    location / {
        proxy_pass http://127.0.0.1:8081;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
EOF

sudo nginx -t && sudo nginx -s reload
curl -s http://127.0.0.1:8080/
# 预期：BACKEND-1

curl -sI http://127.0.0.1:8080/ | head -3
# 预期：HTTP/1.1 200 OK（server 头为 nginx）
```

### 第 2 步：改成 upstream 双后端

```bash
sudo tee /etc/nginx/conf.d/lb.conf >/dev/null <<'EOF'
upstream demo_pool {
    least_conn;
    server 127.0.0.1:8081 max_fails=2 fail_timeout=10s;
    server 127.0.0.1:8082 max_fails=2 fail_timeout=10s;
    keepalive 16;
}

server {
    listen 8080;
    server_name _;

    location / {
        proxy_pass http://demo_pool;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_connect_timeout 2s;
        proxy_read_timeout 10s;
    }
}
EOF

sudo nginx -t && sudo nginx -s reload

for i in $(seq 1 6); do curl -s http://127.0.0.1:8080/; done
# 预期：BACKEND-1 与 BACKEND-2 交替出现
```

**`keepalive 16` + `Connection ""`** 是复用后端连接的关键，缺了它每个请求都新建 TCP。

### 第 3 步：按路径分流（L7 独有能力）

```bash
sudo tee /etc/nginx/conf.d/lb.conf >/dev/null <<'EOF'
upstream b1 { server 127.0.0.1:8081; }
upstream b2 { server 127.0.0.1:8082; }

server {
    listen 8080;

    location /api/ {
        proxy_pass http://b2/;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
    location / {
        proxy_pass http://b1;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
EOF

sudo nginx -t && sudo nginx -s reload
curl -s http://127.0.0.1:8080/; curl -s http://127.0.0.1:8080/api/
# 预期：BACKEND-1 与 BACKEND-2（注意 /api/ 的 proxy_pass 末尾斜杠会剥掉前缀）
```

**`proxy_pass http://b2/;` 带斜杠 = 替换掉 location 前缀**，不带则原样拼接。这是 nginx 最常见的一处坑。

### 第 4 步：看真实客户端 IP 有没有传过去

```bash
curl -s -H 'X-Forwarded-For: 1.2.3.4' http://127.0.0.1:8080/
# 后端日志里应出现 1.2.3.4（本章后端是静态服务，可换成带日志的应用验证）
```

**如果后端是 nginx 又要记真实 IP**：装 `real_ip` 模块并 `set_real_ip_from 127.0.0.1; real_ip_header X-Forwarded-For;`。

## 三、动手 B：HAProxy 四层 TCP 转发

### 第 1 步：装并写最小配置

```bash
sudo dnf install -y haproxy 2>/dev/null || sudo apt install -y haproxy
haproxy -v | head -1
# 预期：HAProxy version 2.x
```

```bash
sudo tee /etc/haproxy/haproxy.cfg >/dev/null <<'EOF'
global
    log stdout format raw local0
    maxconn 4096

defaults
    mode tcp
    timeout connect 3s
    timeout client  30s
    timeout server  30s

frontend tcp_in
    bind *:9090
    default_backend tcp_pool

backend tcp_pool
    balance roundrobin
    server s1 127.0.0.1:8081 check
    server s2 127.0.0.1:8082 check
EOF

sudo haproxy -c -f /etc/haproxy/haproxy.cfg
# 预期：Configuration file is valid
```

**`mode tcp`** 就是四层：完全不解析 HTTP，只搬字节。`check` 做 TCP 端口探活。

### 第 2 步：起来并验证

```bash
sudo systemctl restart haproxy 2>/dev/null || sudo haproxy -f /etc/haproxy/haproxy.cfg -D
ss -lntp | grep 9090
# 预期：LISTEN 0 4096 0.0.0.0:9090

for i in 1 2 3 4; do curl -s http://127.0.0.1:9090/; done
# 预期：两个后端交替
```

**与 nginx 的差别**：HAProxy 四层不做 `X-Forwarded-For`，后端看到的是 HAProxy 的 IP。要走七层就把 `mode tcp` 改 `mode http` 并加 `option forwardfor`。

### 第 3 步：切到七层对比

```bash
sudo tee -a /etc/haproxy/haproxy.cfg >/dev/null <<'EOF'

frontend http_in
    bind *:9091
    default_backend http_pool

backend http_pool
    mode http
    option forwardfor
    option httpchk GET /
    http-check expect status 200
    balance leastconn
    server s1 127.0.0.1:8081 check inter 2s fall 2 rise 2
    server s2 127.0.0.1:8082 check inter 2s fall 2 rise 2
EOF

sudo haproxy -c -f /etc/haproxy/haproxy.cfg && sudo systemctl restart haproxy
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9091/
# 预期：200
```

| 参数 | 含义 |
| --- | --- |
| `inter 2s` | 每 2 秒探测一次 |
| `fall 2` | 连续 2 次失败才摘 |
| `rise 2` | 连续 2 次成功才加回 |

## 四、动手 C：健康检查与故障转移实测

### 第 1 步：杀掉一个后端，看多久摘除

```bash
# 停掉 8081
pkill -f "http.server 8081"
sleep 1

for i in $(seq 1 8); do curl -s -o /dev/null -w '%{http_code} ' --max-time 3 http://127.0.0.1:8080/; done; echo
# 预期：前两次可能 502（被动检查还没摘），之后稳定 200
```

```bash
sudo tail -5 /var/log/nginx/error.log 2>/dev/null || sudo journalctl -u nginx -n 5 --no-pager
# 预期：connect() failed (111: Connection refused) while connecting to upstream
```

### 第 2 步：观察 HAProxy 的摘除更"快"

```bash
echo "show stat" | sudo socat stdio /var/run/haproxy/admin.sock 2>/dev/null | grep s1 \
  || echo "未开 stats socket，用页面或 apt 版默认路径"
```

没开统计口时，用日志看更简单：

```bash
sudo journalctl -u haproxy -n 10 --no-pager | grep -i "is DOWN\|is UP"
# 预期：Server tcp_pool/s1 is DOWN
```

### 第 3 步：恢复并验证

```bash
cd ~/lb/backend1 && (python3 -m http.server 8081 >/dev/null 2>&1 &)
sleep 3
for i in $(seq 1 6); do curl -s http://127.0.0.1:9090/; done
# 预期：两个后端都出现（HAProxy rise 2 后恢复）
```

**恢复比摘除慢是正常的**：`rise` 需要连续成功，避免抖动。

### 第 4 步：压测看分发是否均匀

```bash
command -v ab >/dev/null || sudo dnf install -y httpd-tools 2>/dev/null || sudo apt install -y apache2-utils
ab -n 2000 -c 50 http://127.0.0.1:8080/ 2>/dev/null | grep -E "Complete requests|Failed requests|Requests per second"
# 预期：Failed 0，RPS 视机器
```

```bash
# 用 upstream 的 access 分布验证（需要 nginx 开着 access log）
sudo tail -200 /var/log/nginx/access.log | awk '{print $NF}' | sort | uniq -c
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 加了后端但全打一台 | 未配 upstream/只有一台命中 | `curl` 多次看返回 |
| 502 Bad Gateway | 后端挂了/端口错 | `error.log` connect failed |
| 504 Gateway Timeout | 后端慢/超时太短 | `proxy_read_timeout` |
| 路径转发 404 | `proxy_pass` 斜杠差异 | 对比两种写法 |
| 后端拿不到真实 IP | 没传 XFF | `proxy_set_header` |
| 每请求新建连接 | 缺 keepalive | `keepalive` + `Connection ""` |
| 故障后长时间不恢复 | 无主动检查/rise 太大 | HAProxy `check inter/rise` |
| 四层下后端看不到客户端 IP | `mode tcp` 本身不透传 | 改 http 模式 + forwardfor |

## 六、五个坑

1. **`proxy_pass` 末尾斜杠不理清**
   现象：`/api/x` 到后端变 `/api/x` 还是 `/x` 说不清。
   怎么避免：带斜杠=剥前缀，不带=原样，写死并测试。

2. **只用被动健康检查**
   现象：故障瞬间有 502。
   怎么避免：加主动检查，或调小 `fail_timeout`。

3. **忘了 `keepalive`**
   现象：高并发下 TIME_WAIT 暴涨。
   怎么避免：`keepalive N` + `proxy_http_version 1.1` + `Connection ""`。

4. **四层模式期待 XFF**
   现象：后端全是代理 IP。
   怎么避免：`mode http` + `option forwardfor`。

5. **单机压测就下容量结论**
   现象：压测机自己先成瓶颈。
   怎么避免：压测端与被测端分离，看双方 CPU。

## 七、本章要点与练习

**要点**

- 四层看 IP/端口，七层看 HTTP 语义；能做什么决定选型；
- nginx `upstream` + `least_conn` + `keepalive` 是标准三件套；
- `proxy_pass` 斜杠决定是否剥前缀；
- HAProxy `check inter/fall/rise` 决定摘除与恢复速度；
- 故障转移要实测"多久摘掉、多久回来"。

**练习**

1. 用 nginx 把两个后端轮询起来，`curl` 六次看到交替。
2. 改成 `ip_hash`，验证同一客户端始终命中同一后端。
3. 用 `proxy_pass` 两种写法各请求一次 `/api/`，记录后端收到的路径。
4. 杀掉一个后端，记录 nginx 从 502 到稳定 200 的请求数。
5. 用 HAProxy 四层与七层各搭一遍，比较后端能否拿到真实 IP。
