---
title: 联调与调试：CORS、代理、抓包三件事（手把手）
module: 进阶篇
summary: 从"接口用 curl 通、在浏览器里报 CORS"讲起，先讲清同源策略到底限制什么、预检请求何时发生，再动手起前后端两个端口复现跨域失败、用服务端响应头修复、用同源代理绕过、抓包看请求头，最后处理带 Cookie 的跨域与常见 401/403 混淆。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：本章后端用 Python 标准库起两个 HTTP 服务（**任何发行版都零依赖**），也给出 Node/nginx 两条替代路线。nginx 安装：Rocky `dnf install nginx`、Ubuntu/Debian `apt install nginx`（`systemctl enable --now nginx`）。Node 仅在你选 Express 路线时需要（CentOS 7 需先换 NodeSource 源装 18+）。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| python3 | 起两个服务（8003 前端、8004 后端） |
| 浏览器 | 看控制台报错 |
| curl | 命令行对照 |
| nginx（可选） | 反代路线 |

```bash
python3 --version
mkdir -p ~/fe-lab/cors && cd ~/fe-lab/cors
# 预期：Python 3.x
```

## 一、先弄懂：同源策略限制的是什么

### 同源的定义

| 组成 | 必须相同 |
| --- | --- |
| 协议 | `http` vs `https` 不同源 |
| 主机 | `localhost` vs `127.0.0.1` 不同源 |
| 端口 | `:8003` vs `:8004` 不同源 |

**三者任一不同即跨源**。`localhost` 与 `127.0.0.1` 在浏览器里是不同源，这是最常见的"我明明本机"的坑。

### CORS 到底谁在拦

```
浏览器 → 判断跨源 → 发请求（或先发 OPTIONS 预检）→ 收到响应 → 检查 Access-Control-Allow-* → 不通过则丢弃响应并报错
```

| 关键点 | 说明 |
| --- | --- |
| 拦截方是**浏览器** | 服务端已经收到并处理了请求 |
| `curl` 不受限 | 所以"curl 通、浏览器不通"是正常现象 |
| 简单请求不发预检 | GET/HEAD/POST + 安全头 + `text/plain` 等 |
| 其他请求先发 `OPTIONS` | 需服务端回 `Access-Control-Allow-*` |

### 三类解决方案

| 方案 | 适用 | 代价 |
| --- | --- | --- |
| 服务端加 CORS 头 | 前后端分离、域名可控 | 需处理预检与凭据 |
| 同源反向代理 | 生产最常见（`/api` 转发） | 需 nginx/网关 |
| JSONP / `postMessage` | 历史方案 | 只支持 GET，不推荐 |

## 二、动手 A：复现跨域失败

### 第 1 步：起后端（不带 CORS 头）

```bash
cat > backend.py <<'PY'
from http.server import BaseHTTPRequestHandler, HTTPServer
import json

class H(BaseHTTPRequestHandler):
    def _send(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith('/api/user'):
            self._send(200, {'id': 1, 'name': '水冰月'})
        else:
            self._send(404, {'error': 'not found'})

    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        raw = self.rfile.read(n) if n else b'{}'
        try:
            data = json.loads(raw.decode() or '{}')
        except Exception:
            data = {}
        self._send(201, {'created': data})

    def log_message(self, fmt, *args):
        print("[backend]", self.address_string(), fmt % args, flush=True)

HTTPServer(('127.0.0.1', 8004), H).serve_forever()
PY

python3 backend.py > backend.log 2>&1 &
sleep 1
curl -s http://127.0.0.1:8004/api/user; echo
curl -s -o /dev/null -w 'options=%{http_code}\n' -X OPTIONS http://127.0.0.1:8004/api/user
# 预期：{"id": 1, "name": "水冰月"}；options=501（未实现）
```

### 第 2 步：起前端并跨域请求

```bash
cat > frontend.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>CORS 实验</title></head>
<body>
<h1>CORS 实验</h1>
<button id="get">GET /api/user（简单请求）</button>
<button id="post">POST /api/user（触发预检）</button>
<pre id="out">点按钮看结果</pre>
<script>
var out = document.getElementById('out');
function show(x) { out.textContent = x; }

document.getElementById('get').onclick = function () {
  show('请求中…');
  fetch('http://127.0.0.1:8004/api/user')
    .then(function (r) { return r.json(); })
    .then(function (j) { show('成功: ' + JSON.stringify(j)); })
    .catch(function (e) { show('失败: ' + e); });
};

document.getElementById('post').onclick = function () {
  show('请求中…');
  fetch('http://127.0.0.1:8004/api/user', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },   // 非简单头 → 预检
    body: JSON.stringify({ name: '水野亚美' })
  })
    .then(function (r) { return r.json(); })
    .then(function (j) { show('成功: ' + JSON.stringify(j)); })
    .catch(function (e) { show('失败: ' + e); });
};
</script>
</body>
</html>
EOF

python3 -m http.server 8003 > front.log 2>&1 &
sleep 1
curl -s -o /dev/null -w 'front=%{http_code}\n' http://127.0.0.1:8003/frontend.html
# 预期：front=200
```

**在浏览器打开** `http://127.0.0.1:8003/frontend.html` → 点两个按钮：
- GET 会报 `blocked by CORS policy: No 'Access-Control-Allow-Origin' header`
- POST 先发 `OPTIONS`，同样被拦

**再看后端日志**：请求确实到了后端（`[backend] 127.0.0.1 "GET /api/user HTTP/1.1" 200 -`）——证明拦截发生在浏览器侧。

## 三、动手 B：用响应头修复

### 第 1 步：加 CORS 头（含预检）

```bash
cat > backend_cors.py <<'PY'
from http.server import BaseHTTPRequestHandler, HTTPServer
import json

ALLOW_ORIGIN = 'http://127.0.0.1:8003'

class H(BaseHTTPRequestHandler):
    def _cors(self):
        self.send_header('Access-Control-Allow-Origin', ALLOW_ORIGIN)
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type, Authorization')
        self.send_header('Access-Control-Max-Age', '600')

    def _send(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self._cors()
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.send_header('Content-Length', '0')
        self.end_headers()

    def do_GET(self):
        if self.path.startswith('/api/user'):
            self._send(200, {'id': 1, 'name': '水冰月'})
        else:
            self._send(404, {'error': 'not found'})

    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        raw = self.rfile.read(n) if n else b'{}'
        try:
            data = json.loads(raw.decode() or '{}')
        except Exception:
            data = {}
        self._send(201, {'created': data})

    def log_message(self, fmt, *args):
        print("[cors]", fmt % args, flush=True)

HTTPServer(('127.0.0.1', 8004), H).serve_forever()
PY

pkill -f "backend.py" 2>/dev/null
python3 backend_cors.py > backend_cors.log 2>&1 &
sleep 1
curl -s -i -X OPTIONS http://127.0.0.1:8004/api/user -H 'Origin: http://127.0.0.1:8003' -H 'Access-Control-Request-Method: POST' | head -8
# 预期：HTTP/1.1 204；Access-Control-Allow-Origin: http://127.0.0.1:8003 等
```

刷新浏览器页面，两个按钮都应成功。**这就是 CORS 修复**：服务端对预检回 204 + 三个 `Allow-*` 头。

### 第 2 步：常见四种报错对照

| 报错关键词 | 原因 | 修法 |
| --- | --- | --- |
| `No 'Access-Control-Allow-Origin'` | 没加头 | 加响应头 |
| `The 'Access-Control-Allow-Origin' header contains multiple values` | 加了两次（nginx + 应用都加） | 只在一层加 |
| `Request header field authorization is not allowed` | `Allow-Headers` 漏了 | 补上该头 |
| `Credentials flag is true, but Allow-Origin is '*'` | 带 Cookie 却用了 `*` | 回显具体 Origin + `Allow-Credentials: true` |

### 第 3 步：带 Cookie 的跨域

```bash
cat > backend_cred.py <<'PY'
from http.server import BaseHTTPRequestHandler, HTTPServer
import json

ALLOW_ORIGIN = 'http://127.0.0.1:8003'

class H(BaseHTTPRequestHandler):
    def _cors(self):
        self.send_header('Access-Control-Allow-Origin', ALLOW_ORIGIN)   # 必须是具体源
        self.send_header('Access-Control-Allow-Credentials', 'true')    # 允许带凭据
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type, Authorization')

    def _send(self, code, obj, cookie=None):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self._cors()
        if cookie:
            self.send_header('Set-Cookie', cookie)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204); self._cors(); self.send_header('Content-Length','0'); self.end_headers()

    def do_GET(self):
        if self.path.startswith('/api/login'):
            self._send(200, {'ok': True}, cookie='sid=abc123; Path=/; SameSite=None; Secure')
        elif self.path.startswith('/api/me'):
            self._send(200, {'cookie': self.headers.get('Cookie') or '(无)'})
        else:
            self._send(404, {'error': 'not found'})

    def log_message(self, *a): pass

HTTPServer(('127.0.0.1', 8004), H).serve_forever()
PY
echo "写好凭据版后端（HTTPS 才能让 Secure Cookie 生效，本地可先用 SameSite=Lax 放宽验证）"
# 预期：提示
```

| Cookie 属性 | 跨站时需要 |
| --- | --- |
| `SameSite=None` | 是（否则不发送） |
| `Secure` | 是（必须 HTTPS） |
| `Domain` | 父域共享时设置 |
| `HttpOnly` | 建议（防 XSS 读取） |

**本地 `http://` 无法用 `Secure` Cookie**：要验证就得配本地 HTTPS（自签证书 + `--ignore-certificate-errors` 或 mkcert）。

## 四、动手 C：同源代理（生产主流做法）

### 第 1 步：nginx 反代 `/api`

```bash
sudo tee /etc/nginx/conf.d/fe-lab.conf >/dev/null <<'EOF'
server {
    listen 8080;
    server_name _;
    root /usr/share/nginx/html;
    index index.html;

    location /api/ {
        proxy_pass http://127.0.0.1:8004/;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
EOF

sudo nginx -t
sudo systemctl reload nginx
curl -s -i http://127.0.0.1:8080/api/user | head -6
# 预期：nginx -t 成功；返回 200 与用户 JSON（同源，不需要 CORS 头）
```

**关键点**：浏览器只访问 `http://127.0.0.1:8080`，`/api` 由 nginx 转发到 8004，**全程同源**，不需要任何 CORS 头。

### 第 2 步：Python 版简易代理（无 nginx 时）

```bash
cat > proxy.py <<'PY'
from http.server import BaseHTTPRequestHandler, HTTPServer
import urllib.request

UPSTREAM = 'http://127.0.0.1:8004'

class H(BaseHTTPRequestHandler):
    def _proxy(self, method):
        path = self.path                       # 形如 /api/user
        target = UPSTREAM + path[len('/api'):] or '/'
        body = None
        n = int(self.headers.get('Content-Length') or 0)
        if n:
            body = self.rfile.read(n)
        req = urllib.request.Request(target, data=body, method=method)
        for h in ('Content-Type', 'Authorization'):
            if self.headers.get(h):
                req.add_header(h, self.headers[h])
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                data = r.read()
                self.send_response(r.status)
                self.send_header('Content-Type', r.headers.get('Content-Type', 'application/json'))
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)
        except Exception as e:
            msg = str(e).encode()
            self.send_response(502)
            self.send_header('Content-Length', str(len(msg)))
            self.end_headers()
            self.wfile.write(msg)

    def do_GET(self):  self._proxy('GET')
    def do_POST(self): self._proxy('POST')
    def log_message(self, *a): pass

HTTPServer(('127.0.0.1', 8005), H).serve_forever()
PY

python3 proxy.py > proxy.log 2>&1 &
sleep 1
curl -s http://127.0.0.1:8005/api/user; echo
# 预期：{"id": 1, "name": "水冰月"}（同源，浏览器可直接 fetch 8005）
```

**前端改成请求同源 `/api/...`**，开发环境用一个代理端口，就彻底没有 CORS 问题。

### 第 3 步：抓包确认请求头

```bash
# 方法一：curl 带 Origin 观察响应头
curl -s -D - -o /dev/null http://127.0.0.1:8004/api/user -H 'Origin: http://127.0.0.1:8003' | grep -i 'access-control'

# 方法二：tcpdump 抓本机回环（需 root）
sudo timeout 5 tcpdump -i lo -A -c 20 'tcp port 8004' > /tmp/cap.txt 2>/dev/null &
sleep 1
curl -s -o /dev/null http://127.0.0.1:8004/api/user
sleep 1
grep -a -E 'GET|Origin|Host' /tmp/cap.txt | head -8
# 预期：能看到明文 HTTP 请求行与头（HTTP/1.1 未加密）
```

**抓 HTTPS 是密文**：只能看到 SNI 与目标端口，看不到头；要看内容得用 `SSLKEYLOGFILE` 或中间人代理。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| curl 通、浏览器不通 | 浏览器同源策略 | DevTools Console 报错原文 |
| `Allow-Origin` 出现两次 | 两层都加了头 | `curl -D -` 看响应头 |
| `localhost` 通了 `127.0.0.1` 不通 | 两者不同源 | 统一域名 |
| 预检 405/501 | 服务端没实现 `OPTIONS` | 加 `do_OPTIONS` |
| 带 Cookie 失败 | `*` + credentials 组合 | 回显具体 Origin |
| 生产没问题、本地有问题 | 生产走同源代理 | 本地也配代理 |
| 401 而非 CORS 错误 | 请求通了但没鉴权 | 看响应体 |

## 六、五个坑

1. **以为"后端给 `*` 就万事大吉"**
   现象：带 Cookie 时失效。
   怎么避免：凭据场景回显具体 Origin。

2. **nginx 与应用都加 CORS 头**
   现象：`contains multiple values`。
   怎么避免：只在入口层加。

3. **`localhost` 与 `127.0.0.1` 混用**
   现象：偶发跨域。
   怎么避免：前端统一用相对路径。

4. **把 401/403 当 CORS 问题**
   现象：改半天头无效。
   怎么避免：先看 Network 里响应状态码。

5. **生产用 `*` 图省事**
   现象：任何站点都能读你的接口。
   怎么避免：白名单。

## 七、本章要点与练习

**要点**

- 同源看协议 + 主机 + 端口三者全同；
- CORS 是浏览器行为，服务端其实已处理请求；
- 非简单请求先 `OPTIONS` 预检，要回 `Allow-*`；
- 带 Cookie 不能用 `*`，要回显 Origin + `Allow-Credentials`；
- 生产首选同源代理，CORS 只作必要补充。

**练习**

1. 起 8003/8004 两个服务，复现 GET 与 POST 两种失败。
2. 加 CORS 头后验证预检返回 204，并抄下三个 `Allow-*` 头。
3. 用 nginx 把 `/api` 反代到 8004，验证同源可访问。
4. 用 `curl -D -` 观察响应头，找出 `Allow-Origin` 是否重复。
5. 用 `tcpdump -i lo -A` 抓一次明文请求，指出请求行与 `Origin` 头。
