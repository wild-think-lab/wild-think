---
title: 安全与边界：XSS、CSP 与凭证存放（手把手）
module: 进阶篇
summary: 从"一个富文本评论把整站 cookie 送走了"讲起，先讲清不可信数据的四个汇聚点、转义与 CSP 的分工、三种凭证存放位置的取舍，再动手复现一次注入了 payload 的评论、用 postMessage 做跨窗口校验、用 HttpOnly + SameSite 把 token 关进保险箱。
minutes: 120
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：只需浏览器 + `python3 -m http.server`（Rocky/CentOS 8+：`dnf install python3`；Ubuntu/Debian：`apt install python3`；CentOS 7 自带 python2，需单独装 python3）。要看响应头效果需要能自定义头，本章用 Python 自写服务，零依赖。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 浏览器 | Console、Application 面板 |
| python3 | 静态页 + 自定义头 |

```bash
mkdir -p ~/js-lab/sec2 && cd ~/js-lab/sec2
python3 -m http.server 8013 > /dev/null 2>&1 &
sleep 1
curl -s -o /dev/null -w 'server=%{http_code}\n' http://127.0.0.1:8013/
# 预期：server=404
```

## 一、先弄懂：四个汇聚点与两道防线

### 不可信数据的四个汇聚点

| 汇聚点 | 危险写法 | 安全写法 |
| --- | --- | --- |
| HTML 拼接 | `el.innerHTML = s` | `el.textContent = s` |
| 属性注入 | `el.setAttribute('href', s)` | 校验协议白名单 |
| URL 跳转 | `location.href = s` | 只允许相对路径/白名单域名 |
| 动态执行 | `eval` / `new Function` | 没有例外，删掉 |

### 转义 vs CSP

| 手段 | 作用 | 不能替代什么 |
| --- | --- | --- |
| 输出转义 | 让注入的标签变文字 | 不能防"逻辑漏洞导致的合法注入" |
| CSP | 即使注入也不让脚本跑 | 不能替代正确编码 |
| HttpOnly Cookie | JS 读不到 token | 挡不住 CSRF |

### 凭证三种放法

| 位置 | XSS 能偷吗 | CSRF 风险 | 适用 |
| --- | --- | --- | --- |
| `localStorage` | 能（`localStorage.getItem`） | 低 | 短命 token、纯前端 |
| 内存变量 | 能（运行时能读） | 低 | 同上，刷新即丢 |
| `HttpOnly` Cookie | **不能** | 需要 `SameSite` + CSRF token | 会话态首选 |

## 二、动手 A：复现一次评论注入

### 第 1 步：有一个"富文本"渲染点

```bash
cat > comment-bad.html <<'EOF'
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>富文本评论</title>
<style>body{font-family:system-ui;background:#0f1115;color:#e6e8ee;padding:24px}
textarea{width:460px;height:70px;font:inherit}pre{color:#9aa4b2;white-space:pre-wrap}</style></head>
<body>
<h1>评论（innerHTML 渲染）</h1>
<textarea id="t"><b>好看</b><img src=x onerror="document.title='被注入';alert('偷到 cookie：' + document.cookie)"></textarea>
<p><button id="go">发布</button></p>
<div id="out"></div>
<p>document.cookie = <code id="ck"></code></p>
<script>
document.getElementById('go').onclick = function () {
  document.getElementById('out').innerHTML = document.getElementById('t').value;   // 危险
  document.getElementById('ck').textContent = document.cookie || '(空，说明 cookie 是 HttpOnly 或还没设)';
};
</script>
</body></html>
EOF
curl -s -o /dev/null -w 'bad=%{http_code}\n' http://127.0.0.1:8013/comment-bad.html
# 预期：bad=200；点发布后弹窗，说明脚本执行了
```

### 第 2 步：改成"文本 + 白名单加粗"

```bash
cat > comment-good.html <<'EOF'
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>安全评论</title>
<style>body{font-family:system-ui;background:#0f1115;color:#e6e8ee;padding:24px}
textarea{width:460px;height:70px;font:inherit}pre{color:#9aa4b2;white-space:pre-wrap}</style></head>
<body>
<h1>评论（只允许 &lt;b&gt; 和换行）</h1>
<textarea id="t"><b>好看</b><img src=x onerror="alert(1)"></textarea>
<p><button id="go">发布</button></p>
<div id="out"></div>
<script>
// 极简安全渲染：把 <b></b> 之外的一切都当文字
function render(input) {
  var esc = input.replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
  return esc
    .replace(/&lt;b&gt;/g, '<b>')        // 只还原我们自己允许的标签
    .replace(/&lt;\/b&gt;/g, '</b>')
    .replace(/\n/g, '<br>');
}

document.getElementById('go').onclick = function () {
  var box = document.getElementById('out');
  box.innerHTML = render(document.getElementById('t').value);   // 输入已被转义
};
</script>
</body></html>
EOF
curl -s -o /dev/null -w 'good=%{http_code}\n' http://127.0.0.1:8013/comment-good.html
# 预期：good=200；点发布后标签显示为文字，不弹窗，<b> 仍生效
```

| 写法 | 结果 |
| --- | --- |
| `innerHTML = 原文` | 标签执行 |
| `textContent = 原文` | 全当文字（连 `<b>` 也不生效） |
| 转义后还原白名单标签 | 安全且保留少量格式 |

### 第 3 步：URL 与跳转也要校验

```bash
cat > url-guard.html <<'EOF'
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>URL 校验</title></head>
<body style="font-family:system-ui;padding:24px">
<p><button id="go">尝试跳转到用户输入</button></p>
<pre id="out" style="color:#9aa4b2"></pre>
<script>
var ALLOW_HOSTS = ['127.0.0.1:8013', 'localhost:8013'];

function safeAssign(input) {
  try {
    var u = new URL(input, location.href);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('协议不允许：' + u.protocol);
    if (ALLOW_HOSTS.indexOf(u.host) === -1) throw new Error('域名不在白名单：' + u.host);
    return u.href;
  } catch (e) {
    return '拒绝：' + e.message;
  }
}

document.getElementById('go').onclick = function () {
  var tries = ['item.html', 'javascript:alert(1)', 'https://evil.example/x', '/comment-good.html'];
  document.getElementById('out').textContent = tries
    .map(function (t) { return t + '  →  ' + safeAssign(t); })
    .join('\n');
};
</script>
</body></html>
EOF
curl -s -o /dev/null -w 'url=%{http_code}\n' http://127.0.0.1:8013/url-guard.html
# 预期：url=200；只有相对路径与白名单域名通过，javascript: 被拒
```

## 三、动手 B：CSP 兜底与 postMessage 校验

### 第 1 步：发一条 CSP 头

```bash
cat > serve_csp.py <<'PY'
import http.server, socketserver, sys

CSP = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
       "img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'")

class H(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Content-Security-Policy', CSP)
        self.send_header('X-Content-Type-Options', 'nosniff')
        super().end_headers()
    def log_message(self, *a): pass

socketserver.TCPServer.allow_reuse_address = True
with socketserver.TCPServer(('127.0.0.1', 8014), H) as s:
    print('csp server on 8014', flush=True)
    s.serve_forever()
PY
python3 serve_csp.py > csp.log 2>&1 &
sleep 1
curl -s -D - -o /dev/null http://127.0.0.1:8014/comment-bad.html | grep -i -E 'content-security'
# 预期：Content-Security-Policy: default-src 'self'; script-src 'self'; ...
```

### 第 2 步：验证 CSP 把注入的内联脚本拦了

浏览器打开 `http://127.0.0.1:8014/comment-bad.html` 点发布：

| 观察点 | 结果 |
| --- | --- |
| Console | `Refused to execute inline event handler`（onerror 被拦） |
| 页面 | 图片裂图，但 alert 不弹 |
| 结论 | CSP 兜住了"编码失手"的那一次 |

**但注意**：页面自己的内联 `<script>` 也会被拦，所以真实项目要么外链脚本，要么用 nonce。

### 第 3 步：postMessage 必须校验来源

```bash
cat > pm-parent.html <<'EOF'
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>父窗口</title></head>
<body style="font-family:system-ui;padding:24px">
<h1>父窗口</h1>
<pre id="log" style="color:#9aa4b2"></pre>
<iframe src="http://127.0.0.1:8013/pm-child.html" width="420" height="120"></iframe>
<script>
var log = document.getElementById('log');
window.addEventListener('message', function (e) {
  // 三要素校验：来源、数据结构、业务字段
  if (e.origin !== 'http://127.0.0.1:8013') { log.textContent = '拒绝未知来源：' + e.origin; return; }
  if (!e.data || e.data.type !== 'pong') { log.textContent = '拒绝未知结构'; return; }
  log.textContent = '收到合法消息：' + JSON.stringify(e.data);
});
</script>
</body></html>
EOF

cat > pm-child.html <<'EOF'
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>子窗口</title></head>
<body style="font-family:system-ui;padding:12px">
<button id="ok">发送合法消息</button> <button id="bad">发送伪造来源的消息</button>
<script>
document.getElementById('ok').onclick = function () {
  parent.postMessage({ type: 'pong', at: Date.now() }, 'http://127.0.0.1:8013');   // 指定目标源，别用 '*'
};
document.getElementById('bad').onclick = function () {
  parent.postMessage({ type: 'evil' }, '*');
};
</script>
</body></html>
EOF
curl -s -o /dev/null -w 'pm=%{http_code}\n' http://127.0.0.1:8013/pm-parent.html
# 预期：pm=200；点"合法"父窗口打印消息，点"伪造"被拒绝
```

| 反模式 | 风险 |
| --- | --- |
| `postMessage(data, '*')` | 任何窗口都能收 |
| 不校验 `e.origin` | 任意站点可发指令 |
| 不校验 `e.data` 结构 | 触发意料外分支 |

## 四、动手 C：凭证存哪里

### 第 1 步：三种存法对比实验

```bash
cat > token-storage.html <<'EOF'
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>凭证存放</title></head>
<body style="font-family:system-ui;background:#0f1115;color:#e6e8ee;padding:24px">
<h1>凭证三种存法</h1>
<p>
  <button id="ls">存进 localStorage</button>
  <button id="mem">只放内存</button>
  <button id="cookie">设一个非 HttpOnly cookie</button>
  <button id="read">读取演示</button>
</p>
<pre id="out" style="color:#9aa4b2"></pre>
<script>
var memToken = null;

document.getElementById('ls').onclick = function () { localStorage.setItem('token', 'tok_LS_123'); };
document.getElementById('mem').onclick = function () { memToken = 'tok_MEM_123'; };
document.getElementById('cookie').onclick = function () { document.cookie = 'plain=abc; path=/'; };
document.getElementById('read').onclick = function () {
  document.getElementById('out').textContent =
    'localStorage.token = ' + localStorage.getItem('token') + '\n' +
    '内存 memToken     = ' + memToken + '\n' +
    'document.cookie   = ' + (document.cookie || '(空)') + '\n' +
    '—— 也就是说：注入的脚本能读到前两项，读不到 HttpOnly cookie';
};
</script>
</body></html>
EOF
curl -s -o /dev/null -w 'ts=%{http_code}\n' http://127.0.0.1:8013/token-storage.html
# 预期：ts=200
```

**结论**：`localStorage` 与内存都能被注入脚本读到；只有 `HttpOnly` Cookie 读不到。

### 第 2 步：HttpOnly + SameSite 的正确写法

```bash
cat > cookie_set.py <<'PY'
import http.server, socketserver

class H(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith('/login'):
            self.send_response(302)
            # HttpOnly：JS 读不到；Secure：只走 HTTPS；SameSite=Lax：跨站 POST 不带
            self.send_header('Set-Cookie', 'sid=tok_HTTPONLY_123; HttpOnly; SameSite=Lax; Path=/; Max-Age=3600')
            self.send_header('Location', '/token-storage.html')
            self.end_headers()
            return
        super().do_GET()
    def log_message(self, *a): pass

socketserver.TCPServer.allow_reuse_address = True
with socketserver.TCPServer(('127.0.0.1', 8015), H) as s:
    print('cookie server on 8015', flush=True)
    s.serve_forever()
PY
python3 cookie_set.py > cookie.log 2>&1 &
sleep 1
curl -s -D - -o /dev/null http://127.0.0.1:8015/login | grep -i set-cookie
# 预期：Set-Cookie: sid=tok_HTTPONLY_123; HttpOnly; SameSite=Lax; Path=/; Max-Age=3600
```

浏览器打开 `http://127.0.0.1:8015/login` → 跳到演示页 → 点"读取演示"：`document.cookie` 里**看不到 `sid`**（HttpOnly 生效），但在 Application → Cookies 里能看到。

| 属性 | 挡什么 |
| --- | --- |
| `HttpOnly` | XSS 读 cookie |
| `Secure` | 明文 HTTP 传输 |
| `SameSite=Lax/Strict` | 跨站请求携带 |
| `Max-Age` | 永久驻留 |

### 第 3 步：CSRF 与 CSRF token

| 防线 | 作用 | 说明 |
| --- | --- | --- |
| `SameSite=Lax` | 挡跨站 POST | 多数场景够用 |
| CSRF token | 挡"同站但非本人" | 表单/请求头带一次性 token |
| 校验 `Origin`/`Referer` | 兜底 | 服务端必查 |
| 关键操作二次确认 | 业务兜底 | 改密、转账 |

```bash
echo "检查清单：登录表单是否带 CSRF token？写接口是否校验 Origin？改密是否需要旧密码？"
# 预期：三问都能答"是"才算过关
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 输入能弹窗 | `innerHTML` 拼接 | 改转义/白名单 |
| CSP 一加页面全白 | 内联脚本/内联样式被拦 | 改外链或 nonce |
| `postMessage` 收到怪指令 | 没校验 origin | 加三要素校验 |
| 刷新就掉登录 | token 只放内存 | 改 HttpOnly cookie |
| 被别的站带着 cookie 请求 | 没设 SameSite | 加 `SameSite=Lax` |
| 富文本样式被吃掉 | 白名单太严 | 用 DOMPurify 配允许标签 |

## 六、五个坑

1. **用正则"过滤 `<script>`"当防护**
   现象：`<img onerror>`、`<svg onload>` 绕过。
   怎么避免：白名单渲染或 DOMPurify。

2. **CSP 里图省事加 `'unsafe-inline'`**
   现象：CSP 只剩装饰作用。
   怎么避免：外链 + nonce。

3. **`postMessage` 用 `'*'`**
   现象：任意站点能给你发指令。
   怎么避免：指定目标源 + 校验 origin。

4. **token 放 `localStorage` 还觉得安全**
   现象：一次 XSS 全盘皆输。
   怎么避免：会话用 HttpOnly cookie。

5. **只靠 `SameSite` 不做 CSRF token**
   现象：老浏览器/特殊场景仍可被利用。
   怎么避免：关键写操作加 token 校验。

## 七、本章要点与练习

**要点**

- 四个汇聚点：HTML、属性、URL、动态执行；
- 转义管"不漏"，CSP 管"漏了也不炸"；
- `postMessage` 必须校验 origin + 结构；
- 会话凭证首选 `HttpOnly` + `SameSite` cookie；
- CSRF 要 SameSite + token + Origin 三重。

**练习**

1. 在 `comment-bad.html` 里试三种 payload（`<script>`、`<img onerror>`、`<svg onload>`），记录哪些能执行。
2. 用 `serve_csp.py` 打开 `comment-bad.html`，把 Console 的拦截原文抄下来。
3. 给 `pm-parent.html` 加"只接受 5 秒内的消息"（校验 `at`）。
4. 用 `cookie_set.py` 对比 `SameSite=Lax` 与 `None` 在跨站 iframe 里的发送差异。
5. 给一个登录表单补 CSRF token 的完整前端流程（隐藏域 + 请求头双提交）。
