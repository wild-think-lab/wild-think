---
title: 前端安全：CSP、点击劫持与依赖风险（手把手）
module: 工程篇
summary: 从"用户反馈页面被插了广告、点了就跳走"讲起，先讲清 XSS 的三种注入点与 CSP 的拦截方式，再动手用 innerHTML 复现存储型 XSS 并修好、配置一条可用的 CSP 并看懂报错、用 X-Frame-Options 与 frame-ancestors 挡点击劫持、给外链加 noopener、最后审计一次依赖漏洞。
minutes: 135
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：本章主体只需浏览器 + `python3 -m http.server`；要演示 CSP 响应头需要能改响应头，两条路线——① nginx（Rocky `dnf install nginx`、Ubuntu `apt install nginx`，`systemctl enable --now nginx`）；② 用本章自带的 Python 服务（能自己写头，零依赖）。依赖审计需要 Node 18+（CentOS 7 需按 NodeSource 换源）。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 浏览器 | DevTools 看 CSP 报错 |
| python3 | 起带自定义头的服务 |
| nginx（可选） | 生产化头配置 |
| Node（可选） | `npm audit` |

```bash
mkdir -p ~/fe-lab/sec && cd ~/fe-lab/sec
python3 -c "print('ok')"
# 预期：ok
```

## 一、先弄懂：三类注入与三层防线

### XSS 的三种形态

| 类型 | 注入点 | 触发方式 |
| --- | --- | --- |
| 存储型 | 数据库里存了 `<script>` | 别人打开页面就中 |
| 反射型 | URL 参数直接回显 | 诱导点击特制链接 |
| DOM 型 | 前端把不可信数据塞进 `innerHTML` | 纯前端就能触发 |

### 三层防线

| 层 | 手段 | 作用 |
| --- | --- | --- |
| 输出编码 | 转义/文本节点/框架自动转义 | 阻断注入 |
| CSP | 响应头白名单 | 即使注入了也不让执行 |
| 其他头 | `X-Frame-Options`、`nosniff`、`Referrer-Policy` | 防点击劫持与信息泄露 |

**顺序很重要**：编码是第一道，CSP 是兜底，不能拿 CSP 当"不修 XSS"的借口。

### CSP 的四类指令

| 指令 | 管什么 |
| --- | --- |
| `default-src` | 兜底 |
| `script-src` | 脚本来源（最关键） |
| `style-src` | 样式来源 |
| `frame-ancestors` | 谁能嵌套我（防点击劫持） |
| `connect-src` | fetch/XHR 目标 |

## 二、动手 A：复现并修好 DOM 型 XSS

### 第 1 步：一个不安全的评论框

```bash
cat > xss-bad.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>不安全评论</title>
<style>body{font-family:system-ui;padding:24px}textarea{width:420px;height:80px}</style>
</head>
<body>
  <h1>评论区（不安全）</h1>
  <textarea id="t"><img src=x onerror="document.body.dataset.pwned='1';alert('XSS 执行了')"></textarea>
  <p><button id="go">发布</button></p>
  <div id="list"></div>
<script>
document.getElementById('go').onclick = function () {
  var v = document.getElementById('t').value;
  var div = document.createElement('div');
  div.innerHTML = v;             // 危险：不可信数据直接进 HTML
  document.getElementById('list').appendChild(div);
};
</script>
</body>
</html>
EOF
curl -s -o /dev/null -w 'bad=%{http_code}\n' http://127.0.0.1:8008/xss-bad.html 2>/dev/null || (
  python3 -m http.server 8008 > /dev/null 2>&1 &
  sleep 1
  curl -s -o /dev/null -w 'bad=%{http_code}\n' http://127.0.0.1:8008/xss-bad.html
)
# 预期：bad=200
```

**验收**：打开页面点"发布"→ 弹出 alert，`document.body.dataset.pwned` 变成 `"1"`——脚本被执行了。

### 第 2 步：用文本节点修好

```bash
cat > xss-good.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>安全评论</title>
<style>body{font-family:system-ui;padding:24px}textarea{width:420px;height:80px}</style>
</head>
<body>
  <h1>评论区（安全）</h1>
  <textarea id="t"><img src=x onerror="alert('不会执行')"></textarea>
  <p><button id="go">发布</button></p>
  <div id="list"></div>
<script>
document.getElementById('go').onclick = function () {
  var v = document.getElementById('t').value;
  var div = document.createElement('div');
  div.textContent = v;            // 安全：按纯文本插入
  document.getElementById('list').appendChild(div);
};
</script>
</body>
</html>
EOF
curl -s -o /dev/null -w 'good=%{http_code}\n' http://127.0.0.1:8008/xss-good.html
# 预期：good=200；点发布后把标签当文字显示，不弹窗
```

### 第 3 步：确实需要 HTML 时怎么办

| 场景 | 做法 |
| --- | --- |
| 需要换行 | `white-space: pre-wrap` + `textContent` |
| 需要加粗/链接 | 用 Markdown 解析后由**可信渲染器**生成，配 DOMPurify 白名单 |
| 富文本编辑器 | 服务端也做白名单过滤 + CSP |

```bash
cat > sanitize.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>白名单过滤（演示）</title></head>
<body style="font-family:system-ui;padding:24px">
<pre id="out"></pre>
<script>
// 极简白名单：只保留 b/i/a[href]，其余标签一律转义
var ALLOW = { B: [], I: [], A: ['href'] };

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, function (c) {
    return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
  });
}

function safeRender(input) {
  var doc = new DOMParser().parseFromString('<div>' + input + '</div>', 'text/html');
  var root = doc.body.firstChild;
  var out = document.createElement('div');

  Array.prototype.forEach.call(root.childNodes, function (node) {
    if (node.nodeType === 3) { out.appendChild(document.createTextNode(node.nodeValue)); return; }
    if (node.nodeType !== 1) return;
    var tag = node.tagName;
    if (!(tag in ALLOW)) { out.appendChild(document.createTextNode(node.textContent)); return; }
    var el = document.createElement(tag);
    ALLOW[tag].forEach(function (attr) {
      var v = node.getAttribute(attr);
      if (v && !/^javascript:/i.test(v)) el.setAttribute(attr, v);
    });
    el.textContent = node.textContent;
    out.appendChild(el);
  });
  return out;
}

var payload = '<b>加粗</b> <a href="javascript:alert(1)">恶意链接</a> <img src=x onerror="alert(2)"> <i>斜体</i>';
var r = safeRender(payload);
document.getElementById('out').textContent = r.innerHTML;
document.body.appendChild(r);
</script>
</body>
</html>
EOF
curl -s -o /dev/null -w 'san=%{http_code}\n' http://127.0.0.1:8008/sanitize.html
# 预期：san=200；只保留 b 与 i，a 的 javascript: 被去掉，img 被转成文本
```

**生产直接用 DOMPurify**：手写白名单容易漏（`<svg>`、`<math>`、`data:` URI 都是坑）。

## 三、动手 B：用 CSP 兜底

### 第 1 步：起一个能发 CSP 头的服务

```bash
cat > serve_csp.py <<'PY'
import http.server, socketserver, sys

CSP = (
    "default-src 'self'; "
    "script-src 'self'; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data:; "
    "connect-src 'self'; "
    "frame-ancestors 'none'; "
    "base-uri 'self'; "
    "form-action 'self'"
)

class H(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Content-Security-Policy', CSP)
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('X-Frame-Options', 'DENY')
        self.send_header('Referrer-Policy', 'strict-origin-when-cross-origin')
        super().end_headers()
    def log_message(self, *a): pass

port = int(sys.argv[1]) if len(sys.argv) > 1 else 8008
socketserver.TCPServer.allow_reuse_address = True
with socketserver.TCPServer(('127.0.0.1', port), H) as s:
    print('serving with CSP on', port, flush=True)
    s.serve_forever()
PY

pkill -f "http.server 8008" 2>/dev/null
python3 serve_csp.py 8008 > csp.log 2>&1 &
sleep 1
curl -s -D - -o /dev/null http://127.0.0.1:8008/xss-good.html | grep -i -E 'content-security|x-frame|x-content'
# 预期：能看到四条安全头
```

### 第 2 步：验证内联脚本被拦

```bash
cat > inline-blocked.html <<'EOF'
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>内联被拦</title></head>
<body>
<h1>内联脚本会被 CSP 拦下</h1>
<p id="out">如果看到这行被改，说明脚本执行了</p>
<script>document.getElementById('out').textContent = '脚本执行了（不该发生）';</script>
<button onclick="alert(1)">行内 onclick 也会被拦</button>
</body></html>
EOF
curl -s -o /dev/null -w 'inline=%{http_code}\n' http://127.0.0.1:8008/inline-blocked.html
# 预期：inline=200；浏览器控制台报 "Refused to execute inline script"，标题不变
```

| 报错关键词 | 含义 |
| --- | --- |
| `Refused to execute inline script` | 缺 `'unsafe-inline'` 或 nonce |
| `Refused to load the script` | `script-src` 没这个源 |
| `Refused to connect` | `connect-src` 没这个源 |
| `frame-ancestors` 违规 | 被别的站嵌套 |

### 第 3 步：用 nonce 放行必要内联

```bash
cat > serve_nonce.py <<'PY'
import http.server, socketserver, secrets, sys

class H(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        nonce = secrets.token_urlsafe(12)
        self.send_header(
            'Content-Security-Policy',
            "default-src 'self'; script-src 'self' 'nonce-%s'; style-src 'self' 'unsafe-inline'; "
            "img-src 'self' data:; frame-ancestors 'none'" % nonce
        )
        super().end_headers()

    def do_GET(self):
        if self.path.split('?')[0] != '/nonce.html':
            return super().do_GET()
        # 每次请求生成新 nonce，同时写进 CSP 头与页面里的占位符
        n = secrets.token_urlsafe(12)
        body = open('nonce.html', encoding='utf-8').read().replace('__NONCE__', n)
        raw = body.encode()
        self.send_response(200)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Content-Length', str(len(raw)))
        self.send_header('Content-Security-Policy',
            "default-src 'self'; script-src 'self' 'nonce-%s'; frame-ancestors 'none'" % n)
        self.end_headers()
        self.wfile.write(raw)

socketserver.TCPServer.allow_reuse_address = True
port = int(sys.argv[1]) if len(sys.argv) > 1 else 8009
with socketserver.TCPServer(('127.0.0.1', port), H) as s:
    print('nonce server on', port, flush=True)
    s.serve_forever()
PY

cat > nonce.html <<'EOF'
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>nonce</title></head>
<body>
<h1>nonce 放行</h1>
<p id="out">未执行</p>
<script nonce="__NONCE__">document.getElementById('out').textContent = '带 nonce 的内联脚本执行了';</script>
<script>document.getElementById('out').textContent = '没有 nonce 的脚本（会被拦）';</script>
</body></html>
EOF

python3 serve_nonce.py 8009 > nonce.log 2>&1 &
sleep 1
curl -s -D - -o /dev/null http://127.0.0.1:8009/nonce.html | grep -i content-security | head -2
# 预期：CSP 里带 nonce-xxxx
```

**浏览器打开** `http://127.0.0.1:8009/nonce.html`：第一个脚本执行（显示"带 nonce…"），第二个被拦。**nonce 每次请求都要变**，不可复用。

### 第 4 步：其他安全头

| 头 | 值 | 作用 |
| --- | --- | --- |
| `X-Content-Type-Options` | `nosniff` | 禁止 MIME 嗅探 |
| `X-Frame-Options` | `DENY` | 防 iframe 嵌套（老浏览器） |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | 少泄露路径 |
| `Permissions-Policy` | `camera=(), microphone=()` | 关掉不需要的能力 |
| `Strict-Transport-Security` | `max-age=31536000` | 强制 HTTPS（仅 HTTPS 站点） |

## 四、动手 C：点击劫持与依赖风险

### 第 1 步：复现点击劫持

```bash
cat > clickjack.html <<'EOF'
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>攻击页</title>
<style>
  body{margin:0;font-family:system-ui}
  .tip{padding:16px;background:#ff8a3d;color:#14171d}
  iframe{position:absolute;top:0;left:0;width:100vw;height:100vh;opacity:.15;border:0}
</style></head>
<body>
  <div class="tip">点击下方"领取奖励"（其实点到了被嵌套页面的按钮）</div>
  <iframe src="http://127.0.0.1:8008/xss-good.html"></iframe>
</body></html>
EOF

# 8008 已发 X-Frame-Options: DENY，浏览器应拒绝渲染 iframe
curl -s -o /dev/null -w 'attack=%{http_code}\n' http://127.0.0.1:8008/clickjack.html
# 预期：attack=200；浏览器里 iframe 区域空白，控制台报 "Refused to display ... in a frame"
```

**验证防护生效**：把 `X-Frame-Options: DENY` 去掉（改用 `serve_csp.py` 里的 CSP `frame-ancestors 'none'` 也一样），iframe 就渲染出来了——说明这两条头确实在挡。

### 第 2 步：`target="_blank"` 必须加 `noopener`

```bash
cat > blank.html <<'EOF'
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>外链</title></head>
<body style="font-family:system-ui;padding:24px">
  <p><a href="http://127.0.0.1:8008/xss-good.html" target="_blank" rel="noopener noreferrer">安全外链</a></p>
  <p><a href="http://127.0.0.1:8008/xss-good.html" target="_blank">不安全外链（新页面可拿到 window.opener）</a></p>
</body></html>
EOF
curl -s -o /dev/null -w 'blank=%{http_code}\n' http://127.0.0.1:8008/blank.html
# 预期：blank=200
```

| 属性 | 作用 |
| --- | --- |
| `noopener` | 新页面拿不到 `window.opener`（防反向控制） |
| `noreferrer` | 不发送 Referer |
| 现代浏览器默认对 `target=_blank` 加 `noopener` | 但显式写更稳 |

### 第 3 步：依赖审计（有 Node 时）

```bash
mkdir -p deps && cd deps
npm init -y >/dev/null
npm install lodash@4.17.15 --no-audit --no-fund >/dev/null 2>&1
npm audit --json 2>/dev/null | head -20 || npm audit 2>&1 | head -12
# 预期：报告 lodash 原型污染漏洞（CVE-2020-8203 一类），给出修复建议
```

| 手段 | 说明 |
| --- | --- |
| `npm audit` / `pnpm audit` | 按锁文件查已知漏洞 |
| 固定版本 + 锁文件 | 避免"今天装明天坏" |
| `npm ci` | 严格按锁文件装 |
| 最小依赖 | 少一个包少一份风险 |
| 供应链 | 校验包来源、私有源代理 |

### 第 4 步：把安全头写进 nginx

```bash
cat > nginx-security.conf <<'EOF'
add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'" always;
add_header X-Content-Type-Options "nosniff" always;
add_header X-Frame-Options "DENY" always;
add_header Referrer-Policy "strict-origin-when-cross-origin" always;
add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;
EOF
head -3 nginx-security.conf
# 预期：片段可直接贴进 server 块（记住 always，否则错误页不带头）
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 输入框能弹 alert | `innerHTML` 拼接 | 改 `textContent` |
| CSP 报 `inline script` | 有内联脚本 | 加 nonce 或外链 |
| 上线后样式/图片全丢 | CSP 太严 | 看控制台 `Refused to` |
| 被嵌入到别的站 | 没 `frame-ancestors`/`XFO` | 加头 |
| 新标签页能控制原页 | 缺 `noopener` | 加 `rel` |
| `npm install` 后出现新漏洞 | 没锁版本 | 锁文件 + `npm ci` |
| 安全头只在 200 有 | 缺 `always` | nginx 加 `always` |

## 六、五个坑

1. **用 `innerHTML` 渲染用户输入**
   现象：DOM 型 XSS。
   怎么避免：`textContent` / 白名单渲染器。

2. **CSP 里加 `'unsafe-inline'` + `'unsafe-eval'` 图省事**
   现象：CSP 形同虚设。
   怎么避免：nonce/hash + 外链脚本。

3. **`X-Frame-Options: SAMEORIGIN` 以为够**
   现象：同站子域被利用。
   怎么避免：`frame-ancestors 'none'` 更精确。

4. **外链不加 `noopener`**
   现象：新页可改原页地址（钓鱼）。
   怎么避免：统一加 `rel="noopener noreferrer"`。

5. **只在 HTTPS 站配 HSTS**
   现象：HTTP 站配了会把自己锁死。
   怎么避免：确认全站 HTTPS 再加。

## 七、本章要点与练习

**要点**

- XSS 三型：存储/反射/DOM，DOM 型纯前端就会中；
- 第一道防线是输出编码，CSP 是兜底；
- CSP 用 nonce/hash 放行必要内联，别开 `unsafe-inline`；
- `frame-ancestors` + `XFO` 防点击劫持；
- 外链 `noopener`，依赖锁版本 + 定期审计。

**练习**

1. 用 `xss-bad.html` 复现 alert，再用 `xss-good.html` 验证不再执行。
2. 用 `serve_csp.py` 起服务，观察 `inline-blocked.html` 的控制台报错原文。
3. 用 `serve_nonce.py` 对比"有 nonce"与"无 nonce"两个脚本的执行结果。
4. 去掉 `X-Frame-Options`，验证 `clickjack.html` 能嵌套成功，再加回来看是否被拒。
5. 装一个旧版 lodash，跑 `npm audit` 记录漏洞名与修复版本。
