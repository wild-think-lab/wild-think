---
title: 注册中心与 API 网关：服务怎么被找到、请求怎么被拦住（手把手）
module: 进阶篇
summary: 从"服务扩到 6 个实例，前端还在写死 IP"讲起，先讲清服务发现的三种模型与网关的五层职责，再动手用 nginx 搭一个真能干活的网关（路由、改头、限流、健康检查，零 Docker）、用两个后端验证负载与摘除，最后用 APISIX 做一次对照，理解"为什么不自己写"。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：本章主路线只用 nginx + python，**不需要 Docker，CentOS 7 也能完整做完**。

| 系统 | nginx 装法 | python3 | 说明 |
| --- | --- | --- | --- |
| Rocky 9 / Alma 9 | `dnf install -y nginx` | 自带 3.9 | 开箱可用 |
| Rocky 8 / Alma 8 | `dnf install -y nginx` | 自带 3.6 | 可用 |
| CentOS 7 | `yum install -y epel-release && yum install -y nginx` | **需 `yum install -y python3`** | nginx 1.20+，够用 |
| Ubuntu 22.04 / 24.04 | `apt install -y nginx` | 自带 | 配置目录 `/etc/nginx/sites-enabled/` |
| Debian 12 | `apt install -y nginx` | 自带 | 同上 |
| 想把 APISIX 也跑起来 | Docker `apache/apisix:3` | — | 选做，第 C 节 |

**没有 Docker 完全没问题**：第 A、B 节是本章的核心（网关真本事），第 C 节 APISIX 只是对照。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| nginx | 网关本体 |
| python3 | 两个假后端 |
| `curl` | 验证 |

```bash
mkdir -p ~/gw-lab && cd ~/gw-lab
nginx -v 2>&1 | head -1
python3 -V
# 预期：nginx version: nginx/1.x；Python 3.x
```

## 一、先弄懂：两件事，四个概念

### 注册中心解决什么

| 问题 | 没有注册中心 | 有注册中心 |
| --- | --- | --- |
| 地址会变 | 配置里写死 IP | 服务上报，客户端按名字查 |
| 扩缩容 | 改配置重启 | 自动上下线 |
| 健康检查 | 靠人工 | 心跳 + 摘除 |

### 服务发现三种模型

| 模型 | 谁去查 | 例子 | 代价 |
| --- | --- | --- | --- |
| 客户端发现 | 调用方查注册中心再直连 | Nacos + Ribbon | 客户端要带 SDK |
| 服务端发现 | 网关/负载均衡查 | K8s Service + Ingress | 多一跳 |
| DNS 发现 | 靠 DNS 解析 | Headless Service、Consul DNS | 缓存导致摘除慢 |

### 网关的五层职责

```text
① 路由：/api/user/* → user-service
② 协议转换：HTTP → gRPC、外部 → 内部
③ 横切：鉴权、限流、熔断、重试、超时
④ 可观测：访问日志、TraceID、指标
⑤ 聚合：BFF（可选，多个后端合成一个响应）
```

**边界**：网关不做业务逻辑，越薄越稳。

## 二、动手 A：两个后端 + 一个 nginx 网关

### 第 1 步：起两个能"自报身份"的后端

```bash
cat > backend.py <<'PY'
import http.server, socketserver, sys, json, os

PORT = int(sys.argv[1])
NAME = sys.argv[2]

class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({
            'from': NAME,
            'port': PORT,
            'path': self.path,
            'xff': self.headers.get('X-Forwarded-For'),
            'trace': self.headers.get('X-Trace-Id'),
        }, ensure_ascii=False).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a): pass

socketserver.TCPServer.allow_reuse_address = True
with socketserver.TCPServer(('127.0.0.1', PORT), H) as s:
    print('backend', NAME, 'on', PORT, flush=True)
    s.serve_forever()
PY

python3 backend.py 8081 user-a > a.log 2>&1 &
python3 backend.py 8082 user-b > b.log 2>&1 &
python3 backend.py 8083 order-a > c.log 2>&1 &
sleep 2
curl -s http://127.0.0.1:8081/api/users | head -c 120; echo
# 预期：{"from": "user-a", "port": 8081, ...}
```

### 第 2 步：写网关配置（路由 + 改头 + 上游）

```bash
NGXCONF=/etc/nginx/conf.d/gw-lab.conf
sudo tee $NGXCONF > /dev/null <<'EOF'
upstream user_service {
    server 127.0.0.1:8081 max_fails=2 fail_timeout=5s;
    server 127.0.0.1:8082 max_fails=2 fail_timeout=5s;
    keepalive 16;
}

upstream order_service {
    server 127.0.0.1:8083;
}

# 限流：每 IP 每秒 5 个请求，突发 10
limit_req_zone $binary_remote_addr zone=perip:10m rate=5r/s;

server {
    listen 8080;
    server_name _;

    # 统一注入追踪头
    proxy_set_header X-Trace-Id $request_id;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_http_version 1.1;
    proxy_set_header Connection "";

    location /api/users/ {
        limit_req zone=perip burst=10 nodelay;
        limit_req_status 429;
        proxy_pass http://user_service;
    }

    location /api/orders/ {
        proxy_pass http://order_service;
        proxy_read_timeout 3s;
    }

    # 网关自身健康检查
    location = /healthz {
        access_log off;
        return 200 'ok';
    }

    # 未定义路径统一 404，不要落到默认站点
    location / {
        return 404 '{"error":"no route"}';
        add_header Content-Type application/json;
    }
}
EOF
sudo nginx -t && sudo nginx -s reload
curl -s -o /dev/null -w 'health=%{http_code}\n' http://127.0.0.1:8080/healthz
# 预期：nginx: configuration file ... test is successful；health=200
```

### 第 3 步：验证路由、负载与注入头

```bash
for i in 1 2 3 4; do curl -s http://127.0.0.1:8080/api/users/1 | python3 -c "import sys,json;d=json.load(sys.stdin);print(d['from'],d['trace'][:8])"; done
# 预期：user-a 与 user-b 交替出现（轮询），trace 每次不同

curl -s http://127.0.0.1:8080/api/orders/9
# 预期：{"from": "order-a", ...}（走 order_service）

curl -s -o /dev/null -w 'noRoute=%{http_code}\n' http://127.0.0.1:8080/nope
# 预期：noRoute=404（没有落到默认站点）
```

| 验证点 | 结果说明 |
| --- | --- |
| 两个 `from` 交替 | upstream 轮询生效 |
| `trace` 非空 | `proxy_set_header X-Trace-Id` 生效 |
| `/nope` 返回 404 JSON | 路由边界清晰 |

## 三、动手 B：限流、超时与故障摘除

### 第 1 步：压一下限流

```bash
for i in $(seq 1 20); do
  curl -s -o /dev/null -w '%{http_code} ' http://127.0.0.1:8080/api/users/1
done
echo
# 预期：前若干 200，后面出现 429（每 IP 5r/s + burst 10）
```

### 第 2 步：验证超时保护

```bash
cat > slow.py <<'PY'
import http.server, socketserver, time
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        time.sleep(6)                 # 故意慢于网关的 3s 超时
        self.send_response(200); self.end_headers(); self.wfile.write(b'slow ok')
    def log_message(self, *a): pass
socketserver.TCPServer.allow_reuse_address = True
with socketserver.TCPServer(('127.0.0.1', 8084), H) as s: s.serve_forever()
PY
python3 slow.py > slow.log 2>&1 &
sleep 1

sudo sed -i 's#proxy_pass http://order_service;#proxy_pass http://127.0.0.1:8084;#' $NGXCONF
sudo nginx -t && sudo nginx -s reload
time curl -s -o /dev/null -w 'slow=%{http_code}\n' http://127.0.0.1:8080/api/orders/1
# 预期：约 3 秒后返回 slow=504（网关主动切断，而不是无限等）
```

### 第 3 步：验证故障摘除

```bash
sudo sed -i 's#proxy_pass http://127.0.0.1:8084;#proxy_pass http://order_service;#' $NGXCONF
sudo nginx -s reload

kill %2 2>/dev/null          # 杀掉 user-b（8082）
sleep 1
for i in 1 2 3 4 5 6; do
  curl -s --max-time 3 http://127.0.0.1:8080/api/users/1 | python3 -c "import sys,json;print(json.load(sys.stdin)['from'])" 2>/dev/null || echo "failed"
done
# 预期：全部成功且都是 user-a（8082 被 max_fails 摘除，请求不再打到它）
```

| 配置 | 作用 |
| --- | --- |
| `max_fails=2 fail_timeout=5s` | 连续失败 2 次，5 秒内不再选它 |
| `proxy_next_upstream` | 失败后自动换下一个上游 |
| `keepalive 16` | 复用长连接，降延迟 |

```bash
sudo tee /etc/nginx/conf.d/gw-retry.conf > /dev/null <<'EOF'
# 显式声明"哪些情况换上游重试"
# proxy_next_upstream error timeout http_502 http_503;
EOF
echo "提示：默认遇到 error/timeout 会换上游；写清楚更可控"
# 预期：打印说明
```

### 第 4 步：注册中心该怎么接进来

| 场景 | 做法 |
| --- | --- |
| K8s 内 | 用 Service + Ingress，别自己维护 upstream |
| 虚拟机 + Nacos | 网关从 Nacos 拉实例列表，动态生成 upstream（需 Lua/插件或旁路程序） |
| 小规模稳定服务 | 静态 upstream + 健康检查就够，别过度设计 |

```bash
echo "判断标准：实例会频繁上下线（弹性伸缩）才需要注册中心；固定几台机器用静态配置更省心。"
# 预期：打印判断标准
```

## 四、动手 C：APISIX 对照（选做，需 Docker）

### 第 1 步：起 APISIX

```bash
docker run -d --name apisix -p 9180:9180 -p 9080:9080 apache/apisix:3
sleep 15
curl -s http://127.0.0.1:9180/apisix/admin/routes -H 'X-API-KEY: edd1c9f034335f136f87ad84b625c8f1' | head -c 200; echo
# 预期：返回 JSON（默认 admin key，仅供实验）
```

### 第 2 步：用 API 建一条路由（不用改配置文件）

```bash
curl -s http://127.0.0.1:9180/apisix/admin/routes/1 \
  -H 'X-API-KEY: edd1c9f034335f136f87ad84b625c8f1' \
  -H 'Content-Type: application/json' \
  -X PUT -d '
{
  "uri": "/api/users/*",
  "upstream": {
    "type": "roundrobin",
    "nodes": { "127.0.0.1:8081": 1, "127.0.0.1:8082": 1 }
  }
}' | head -c 200; echo
# 预期：{"key":"/apisix/routes/1", ...}

curl -s http://127.0.0.1:9080/api/users/1 | head -c 120; echo
# 预期：{"from": "user-a"...} 或 user-b
```

### 第 3 步：网关自研 vs 现成

| 维度 | nginx 手配 | APISIX | 自研 Java 网关 |
| --- | --- | --- | --- |
| 上手成本 | 低 | 中 | 高 |
| 动态路由 | 改配置 reload | API 实时生效 | 自己实现 |
| 插件生态 | 有限 | 丰富（限流/鉴权/灰度） | 全自己写 |
| 性能 | 很高 | 高 | 看实现 |
| 适合 | 小团队、固定拓扑 | 中型、需要动态 | 有特殊需求的大厂 |

> 注：容器内 `127.0.0.1:8081` 指的是**容器自己**。要让 APISIX 访问宿主机的后端，Docker 下请把 nodes 写成 `host.docker.internal:8081`（Mac/Win）或在 Linux 上用宿主机内网 IP。这是新手最常踩的坑。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 502 Bad Gateway | 后端没起 / 端口错 | `curl` 后端直连 |
| 504 Gateway Timeout | 后端慢于 `proxy_read_timeout` | 后端耗时日志 |
| 所有请求都打一台 | upstream 只有一个 / 会话保持 | `upstream` 配置 |
| 429 一直出现 | 限流阈值太低 | `limit_req_zone` |
| 拿不到真实 IP | 没配 `X-Forwarded-For` | `proxy_set_header` |
| 改了配置没生效 | 忘 `nginx -s reload` | `nginx -t` |

## 六、五个坑

1. **网关里写业务逻辑**
   现象：每次改业务都要发网关。
   怎么避免：网关只做路由与横切。

2. **不设超时**
   现象：一个慢后端拖住所有连接。
   怎么避免：`proxy_read_timeout` + 客户端超时。

3. **`limit_req` 只配了 `rate` 没配 `burst`**
   现象：正常突发也被拒。
   怎么避免：`burst` + `nodelay` 按业务调。

4. **以为注册中心能替代健康检查**
   现象：实例假死仍在列表里。
   怎么避免：注册中心心跳 + 网关 `max_fails` 双保险。

5. **容器里写 `127.0.0.1` 指向宿主机**
   现象：502 且后端日志无请求。
   怎么避免：用宿主机 IP 或 `host.docker.internal`。

## 七、本章要点与练习

**要点**

- 注册中心解决"地址会变"，网关解决"入口要统一"；
- 服务发现三模型：客户端、服务端、DNS；
- 网关五职责：路由、协议、横切、可观测、聚合；
- 超时与故障摘除比"多副本"更能救命；
- 拓扑稳定就别上注册中心。

**练习**

1. 给 `user_service` 加 `least_conn` 负载策略，用并发请求观察分布变化。
2. 把 `limit_req` 改成 `rate=1r/s burst=3`，记录第几个请求开始 429。
3. 配一条 `location /api/users/` 的 `add_header X-GW user-gateway always`，用 `curl -I` 验证。
4. 杀掉两个 user 后端，观察网关返回什么状态码，并解释与 `proxy_next_upstream` 的关系。
5. 用 APISIX 加一个 `limit-count` 插件（Docker 环境），对比与 nginx 的配置方式差异。
