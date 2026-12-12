---
title: 网关的限流与鉴权：四种算法与三种凭证（手把手）
module: 进阶篇
summary: 从"被爬虫一夜打掉 30 万次，数据库连接池爆了"讲起，先讲清令牌桶与漏桶的差别、单机限流为什么在集群里会失控、JWT/HMAC/mTLS 各自能证明什么，再动手在 nginx 上配固定窗口与并发连接限制并用 ab/curl 压出 429、用 Lua 或 auth_request 做 JWT 校验、最后用两把"钥匙"验证分布式限流为什么需要共享存储。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：

| 系统 | nginx | 压测工具 | 说明 |
| --- | --- | --- | --- |
| Rocky 9 / Alma 9 | `dnf install -y nginx` | `dnf install -y httpd-tools`（ab） | 推荐 |
| Rocky 8 / Alma 8 | `dnf install -y nginx` | 同上 | 可用 |
| CentOS 7 | `yum install -y epel-release nginx httpd-tools` | 同上 | nginx 1.20+ |
| Ubuntu 22.04 / 24.04 | `apt install -y nginx apache2-utils` | `ab` 在 apache2-utils | 推荐 |
| Debian 12 | `apt install -y nginx apache2-utils` | 同上 | 推荐 |

**JWT 校验**需要 `nginx -V 2>&1 | grep -o with-http_auth_request_module` 确认模块存在（发行版默认包都有）。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| nginx | 网关 |
| ab 或 `curl` 循环 | 压限流 |
| python3 | 造 JWT |

```bash
mkdir -p ~/gw-sec && cd ~/gw-sec
nginx -V 2>&1 | grep -o 'with-http_auth_request_module' || echo "缺 auth_request 模块"
python3 -V
# 预期：打印 with-http_auth_request_module；Python 3.x
```

## 一、先弄懂：算法与凭证

### 四种限流算法

| 算法 | 允许突发 | 平滑度 | 实现成本 | 常见实现 |
| --- | --- | --- | --- | --- |
| 固定窗口 | 边界处可翻倍 | 差 | 最低 | nginx `limit_req`（本质是漏桶队列） |
| 滑动窗口 | 较准 | 中 | 中 | Redis ZSET |
| 漏桶 | 不允许（匀速流出） | 最好 | 低 | nginx `limit_req burst=0` |
| 令牌桶 | 允许（桶容量） | 好 | 低 | Guava RateLimiter、nginx `burst` |

**一句话**：`limit_req rate=5r/s burst=10 nodelay` ≈ 令牌桶；`burst=10`（不带 nodelay）≈ 漏桶排队。

### 单机限流为什么会失控

```text
3 个网关实例，每个限 100/s → 全站实际 300/s
用户以为是 100/s，后端被打了 3 倍
```

| 方案 | 精度 | 代价 |
| --- | --- | --- |
| 单机限流 | 每实例独立 | 总量 = 实例数 × 阈值 |
| 按实例数分摊阈值 | 近似 | 扩容要改配置 |
| 集中式（Redis） | 准 | 多一次网络往返 |
| 网关集群共享令牌（如 APISIX + Redis） | 准 | 组件依赖 |

### 三种凭证能证明什么

| 凭证 | 证明 | 不能证明 | 适合 |
| --- | --- | --- | --- |
| JWT（签名） | "这个声明是我签的" | 用户是否还有权限、是否已登出 | 无状态鉴权 |
| HMAC 签名 | "请求未被篡改 + 持有密钥" | 用户身份本身 | 开放平台、回调 |
| mTLS | "对方持有证书私钥" | 用户级权限 | 服务间调用 |

## 二、动手 A：固定窗口限流压出 429

### 第 1 步：起后端与网关

```bash
cat > backend.py <<'PY'
import http.server, socketserver
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = b'{"ok":true}'
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass
socketserver.TCPServer.allow_reuse_address = True
with socketserver.TCPServer(('127.0.0.1', 8091), H) as s: s.serve_forever()
PY
python3 backend.py > be.log 2>&1 &
sleep 1
curl -s http://127.0.0.1:8091/ ; echo
# 预期：{"ok":true}
```

```bash
sudo tee /etc/nginx/conf.d/limit-lab.conf > /dev/null <<'EOF'
# 每 IP 每秒 5 个请求；burst 10 允许突发；nodelay 让突发立即处理
limit_req_zone $binary_remote_addr zone=ip5:10m rate=5r/s;
# 每 IP 最多 3 个并发连接
limit_conn_zone $binary_remote_addr zone=conn3:10m;

server {
    listen 8090;
    server_name _;

    location /api/ {
        limit_req zone=ip5 burst=10 nodelay;
        limit_req_status 429;
        limit_conn conn3 3;
        limit_conn_status 503;

        add_header X-RateLimit-Limit "5r/s" always;
        add_header Retry-After 1 always;
        proxy_pass http://127.0.0.1:8091;
    }
}
EOF
sudo nginx -t && sudo nginx -s reload
curl -s -o /dev/null -w 'one=%{http_code}\n' http://127.0.0.1:8090/api/
# 预期：one=200
```

### 第 2 步：压出 429

```bash
for i in $(seq 1 30); do curl -s -o /dev/null -w '%{http_code} ' http://127.0.0.1:8090/api/; done; echo
# 预期：前 15 个左右 200（5r/s + burst 10），之后出现 429
```

用 ab 更直观：

```bash
ab -n 100 -c 1 http://127.0.0.1:8090/api/ 2>&1 | grep -E 'Complete requests|Non-2xx|Requests per second'
# 预期：Non-2xx 数量明显（429 被统计）
```

### 第 3 步：看清 burst 与 nodelay 的差别

| 配置 | 行为 | 适合 |
| --- | --- | --- |
| `rate=5r/s` 无 burst | 超一点就拒 | 严格保护 |
| `burst=10 nodelay` | 允许 10 个立刻过，之后拒 | 页面并发加载 |
| `burst=10`（不加 nodelay） | 多的排队，排队久了超时 | 削峰 |

```bash
sudo sed -i 's/limit_req zone=ip5 burst=10 nodelay;/limit_req zone=ip5 burst=10;/' /etc/nginx/conf.d/limit-lab.conf
sudo nginx -s reload
time curl -s -o /dev/null -w 'queued=%{http_code}\n' http://127.0.0.1:8090/api/
# 预期：响应变慢（在排队），说明漏桶式削峰生效
```

## 三、动手 B：并发连接限制与"单机限流失控"

### 第 1 步：让后端变慢再压并发

```bash
cat > slow.py <<'PY'
import http.server, socketserver, time
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        time.sleep(1)
        self.send_response(200); self.send_header('Content-Length','2'); self.end_headers(); self.wfile.write(b'ok')
    def log_message(self, *a): pass
socketserver.TCPServer.allow_reuse_address = True
with socketserver.TCPServer(('127.0.0.1', 8092), H) as s: s.serve_forever()
PY
python3 slow.py > slow.log 2>&1 &
sleep 1
sudo sed -i 's#proxy_pass http://127.0.0.1:8091;#proxy_pass http://127.0.0.1:8092;#' /etc/nginx/conf.d/limit-lab.conf
sudo nginx -s reload

ab -n 20 -c 8 http://127.0.0.1:8090/api/ 2>&1 | grep -E 'Complete|Non-2xx|Failed'
# 预期：出现 503（超过 limit_conn 3），或 429
```

| 指令 | 保护什么 |
| --- | --- |
| `limit_req` | 请求速率（QPS） |
| `limit_conn` | 同时在处理的连接数（防慢请求占满） |

**两个都要配**：只限 QPS，慢请求仍能把连接池占满；只限连接，瞬时高 QPS 仍能打崩 CPU。

### 第 2 步：证明单机限流的"总量失控"

```bash
sudo tee /etc/nginx/conf.d/limit-lab2.conf > /dev/null <<'EOF'
limit_req_zone $binary_remote_addr zone=ip5b:10m rate=5r/s;
server {
    listen 8093;
    location /api/ {
        limit_req zone=ip5b burst=10 nodelay;
        limit_req_status 429;
        proxy_pass http://127.0.0.1:8091;
    }
}
EOF
sudo nginx -t && sudo nginx -s reload

echo "--- 只打 8090（限 5r/s）"
for i in $(seq 1 20); do curl -s -o /dev/null -w '%{http_code} ' http://127.0.0.1:8090/api/; done; echo
echo "--- 同时打 8090 与 8093（两个"实例"各限 5r/s）"
for i in $(seq 1 10); do
  curl -s -o /dev/null -w '%{http_code} ' http://127.0.0.1:8090/api/ &
  curl -s -o /dev/null -w '%{http_code} ' http://127.0.0.1:8093/api/ &
done; wait; echo
# 预期：第二个场景通过的请求数约为单实例的两倍 —— 这就是"单机限流总量失控"
```

### 第 3 步：用 Redis 做集中式限流（有 redis 时）

```bash
command -v redis-cli > /dev/null && redis-cli ping || echo "无 redis 可跳过，理解原理即可"
```

```bash
cat > redis_limit.py <<'PY'
import time, sys, redis  # pip install redis

r = redis.Redis(host='127.0.0.1', port=6379, decode_responses=True)

def allow(key, rate, window=1):
    """固定窗口计数：key 在 window 秒内最多 rate 次"""
    bucket = int(time.time() // window)
    k = f'rl:{key}:{bucket}'
    n = r.incr(k)
    if n == 1:
        r.expire(k, window * 2)
    return n <= rate, n

for i in range(12):
    ok, n = allow('ip:1.2.3.4', 5)
    print(i + 1, 'allow' if ok else 'block', 'count=', n, flush=True)
PY
python3 redis_limit.py 2>/dev/null || echo "缺 python redis 客户端（pip install redis）或没装 Redis，可跳过"
# 预期：前 5 次 allow，之后 block（跨秒后重新计数）
```

| 集中式方案 | 特点 |
| --- | --- |
| Redis 固定窗口 | 简单，边界可翻倍 |
| Redis ZSET 滑动窗口 | 准，内存高 |
| Redis + Lua 令牌桶 | 准且省，推荐 |
| 网关插件（APISIX limit-count） | 免自己写 |

## 四、动手 C：JWT 校验（auth_request）

### 第 1 步：造一个 HS256 的 JWT（不引第三方库）

```bash
cat > mkjwt.py <<'PY'
import base64, hmac, hashlib, json, time, sys

SECRET = b'lab-secret-2026'

def b64(b):
    return base64.urlsafe_b64encode(b).rstrip(b'=').decode()

def make(payload, exp_seconds=300):
    header = {'alg': 'HS256', 'typ': 'JWT'}
    body = dict(payload, exp=int(time.time()) + exp_seconds, iat=int(time.time()))
    h = b64(json.dumps(header, separators=(',', ':')).encode())
    p = b64(json.dumps(body, separators=(',', ':')).encode())
    sig = hmac.new(SECRET, f'{h}.{p}'.encode(), hashlib.sha256).digest()
    return f'{h}.{p}.{b64(sig)}'

if __name__ == '__main__':
    role = sys.argv[1] if len(sys.argv) > 1 else 'user'
    print(make({'sub': 'shuibingyue', 'role': role}))
PY
TOKEN=$(python3 mkjwt.py user)
echo "$TOKEN" | cut -c1-40; echo "..."
# 预期：打印 JWT 前 40 字符
```

### 第 2 步：写一个校验子请求（nginx auth_request 调用它）

```bash
cat > verify.py <<'PY'
import base64, hmac, hashlib, json, time, http.server, socketserver, sys

SECRET = b'lab-secret-2026'
NEED_ROLE = sys.argv[1] if len(sys.argv) > 1 else None

def b64d(s):
    return base64.urlsafe_b64decode(s + '=' * (-len(s) % 4))

def verify(token):
    try:
        h, p, s = token.split('.')
    except ValueError:
        return None, '格式错误'
    sign = base64.urlsafe_b64encode(
        hmac.new(SECRET, f'{h}.{p}'.encode(), hashlib.sha256).digest()
    ).rstrip(b'=').decode()
    if not hmac.compare_digest(sign, s):
        return None, '签名不匹配'
    body = json.loads(b64d(p))
    if body.get('exp', 0) < time.time():
        return None, '已过期'
    if NEED_ROLE and body.get('role') != NEED_ROLE:
        return None, '角色不足'
    return body, None

class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        auth = self.headers.get('Authorization', '')
        token = auth[7:] if auth.startswith('Bearer ') else ''
        body, err = verify(token)
        if err:
            self.send_response(401)
            self.send_header('X-Auth-Error', err)
            self.end_headers()
            self.wfile.write(err.encode())
            return
        self.send_response(200)
        self.send_header('X-User', body.get('sub', ''))
        self.send_header('X-Role', body.get('role', ''))
        self.end_headers()

    def log_message(self, *a): pass

socketserver.TCPServer.allow_reuse_address = True
with socketserver.TCPServer(('127.0.0.1', 8095), H) as s:
    print('verify on 8095, need_role =', NEED_ROLE, flush=True)
    s.serve_forever()
PY
python3 verify.py > verify.log 2>&1 &
sleep 1
curl -s -o /dev/null -w 'noToken=%{http_code}\n' http://127.0.0.1:8095/
# 预期：noToken=401
```

### 第 3 步：让 nginx 在转发前先校验

```bash
sudo tee /etc/nginx/conf.d/auth-lab.conf > /dev/null <<'EOF'
server {
    listen 8096;
    server_name _;

    location /api/ {
        auth_request /_verify;
        auth_request_set $user $upstream_http_x_user;
        auth_request_set $role $upstream_http_x_role;

        proxy_set_header X-User $user;
        proxy_set_header X-Role $role;
        proxy_pass http://127.0.0.1:8091;
    }

    location = /_verify {
        internal;
        proxy_pass http://127.0.0.1:8095/;
        proxy_pass_request_body off;
        proxy_set_header Content-Length "";
        proxy_set_header Authorization $http_authorization;
    }
}
EOF
sudo nginx -t && sudo nginx -s reload

TOKEN=$(python3 mkjwt.py user)
echo "--- 无 token"
curl -s -o /dev/null -w 'anon=%{http_code}\n' http://127.0.0.1:8096/api/
echo "--- 有 token"
curl -s -o /dev/null -w 'auth=%{http_code}\n' -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8096/api/
echo "--- 篡改签名"
curl -s -o /dev/null -w 'tampered=%{http_code}\n' -H "Authorization: Bearer ${TOKEN}x" http://127.0.0.1:8096/api/
# 预期：anon=401 / auth=200 / tampered=401
```

### 第 4 步：JWT 的三个真实坑

| 坑 | 说明 | 处置 |
| --- | --- | --- |
| 无法主动登出 | 签名有效就一直有效 | 短有效期 + 黑名单 |
| `alg: none` 攻击 | 某些库接受未签名 token | 服务端固定算法白名单 |
| 把敏感信息放 payload | payload 只是 base64，等于明文 | 只放 id/role |

```bash
python3 - <<'PY'
import base64, json
token = open('/dev/stdin').read().strip() if False else ''
p = 'eyJzdWIiOiJzaHVpYmluZ3l1ZSIsInJvbGUiOiJ1c2VyIn0'
print('payload 解码：', base64.urlsafe_b64decode(p + '==').decode())
PY
# 预期：payload 解码： {"sub":"shuibingyue","role":"user"} —— 明文可见
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 限流完全不生效 | `limit_req_zone` 写在 server 里 | 必须在 `http` 块 |
| 429 太早出现 | `burst` 太小 | 按峰值并发调 |
| 扩容后限流失效 | 单机阈值 × 实例数 | 改集中式 |
| 401 但 token 没到期 | 网关没转发 `Authorization` | `proxy_set_header` |
| 401 且日志说签名错 | 密钥不一致 / 算法不同 | 对齐 secret 与 alg |
| 登出后还能访问 | JWT 无状态 | 短 TTL + 黑名单 |
| 慢请求把连接占满 | 只配了 `limit_req` | 加 `limit_conn` |

## 六、五个坑

1. **只限 QPS 不限并发**
   现象：慢接口把 worker 连接占死。
   怎么避免：两个指令都配。

2. **限流按 IP 一律 5r/s**
   现象：NAT 后一家公司共用一个出口，全被限。
   怎么避免：按用户/API key 维度，IP 只做兜底。

3. **JWT 里放权限明细**
   现象：改权限要等 token 过期。
   怎么避免：token 只放身份，权限查缓存。

4. **`alg` 不校验**
   现象：`alg:none` 直接绕过。
   怎么避免：固定算法白名单。

5. **限流阈值拍脑袋**
   现象：要么误伤要么没用。
   怎么避免：先压测出单机容量，再按 70% 设阈值。

## 七、本章要点与练习

**要点**

- `limit_req` 管速率，`limit_conn` 管并发，缺一不可；
- `burst` + `nodelay` ≈ 令牌桶，不加 `nodelay` ≈ 漏桶排队；
- 单机限流的总量 = 阈值 × 实例数，必须集中式或按实例分摊；
- JWT 证明"我签的"，不证明"他现在还有权限"；
- 鉴权失败要能区分 401（没身份）与 403（有身份没权限）。

**练习**

1. 把 `rate` 改成 `1r/s`、`burst=0`，记录第几个请求开始 429。
2. 用 `limit_conn 1` + 慢后端，观察 503 出现的时间点。
3. 用两个 nginx 实例复现"总量翻倍"，再写一句结论。
4. 造一个 `exp` 已过期的 JWT，验证网关返回 401 且 `X-Auth-Error` 为"已过期"。
5. 给 `verify.py` 加角色校验（只允许 `admin`），用 `mkjwt.py admin` 与 `user` 各验证一次。
