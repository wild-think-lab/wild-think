---
title: 状态与数据请求：fetch 封装、取消与乐观更新（手把手）
module: 进阶篇
summary: 从"快速切换下拉框，列表却显示了上一次的结果"讲起，先讲清一次请求的状态机与 fetch 只在网络层失败才 reject 的反直觉规则，再动手写一个带超时、重试、取消的请求封装，复现并修掉竞态，最后做一次乐观更新与失败回滚。
minutes: 125
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：需要一个假接口服务 + 浏览器/Node 18+（自带 `fetch`）。假接口用 Python 起（`dnf install python3` / `apt install python3`，CentOS 7 需单独装 python3），不依赖 npm 包。若用 Node 跑同样代码，Ubuntu 22.04 自带 Node 12 **没有 fetch**，需 NodeSource/nvm 升到 18+。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| python3 | 假接口 + 静态页 |
| Chrome/Edge | Network 面板、断网模拟 |

```bash
mkdir -p ~/js-lab/fetch && cd ~/js-lab/fetch
python3 -c "import sys; print(sys.version.split()[0])"
# 预期：3.x.x
```

## 一、先弄懂：请求是个状态机，不是一根线

### 四态

```text
idle → pending → success
              ↘ error
              ↘ aborted（也算一种"结束"）
```

| 状态 | UI 该做什么 |
| --- | --- |
| pending | 骨架屏 / 禁用按钮 |
| success | 渲染数据 |
| error | 错误提示 + 重试按钮 |
| aborted | **什么都不做**（用户已经不关心了） |

### fetch 的三个反直觉点

| 点 | 说明 |
| --- | --- |
| 404/500 不 reject | 只有网络层失败才 reject，业务错误要自己 `if (!res.ok)` |
| 没有超时 | 默认无限等，要自己 `AbortSignal.timeout` |
| 不取消就浪费 | 旧请求晚到会覆盖新数据（竞态） |

## 二、动手 A：假接口与最朴素的请求

### 第 1 步：起一个带延迟和随机失败的接口

```bash
cat > mock.py <<'PY'
import http.server, socketserver, json, time, urllib.parse, random

class H(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        if u.path == '/api/list':
            q = urllib.parse.parse_qs(u.query)
            ms = int(q.get('ms', ['300'])[0])
            fail = q.get('fail', ['0'])[0] == '1'
            time.sleep(ms / 1000)
            if fail:
                self.send_response(500)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps({'error': 'server boom'}).encode())
                return
            body = json.dumps({
                'keyword': q.get('kw', [''])[0],
                'items': [{'id': i, 'name': '条目 %d' % i} for i in range(1, 4)],
                'ts': time.time()
            }, ensure_ascii=False).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            super().do_GET()
    def log_message(self, *a): pass

socketserver.TCPServer.allow_reuse_address = True
with socketserver.TCPServer(('127.0.0.1', 8012), H) as s:
    print('mock on 8012', flush=True)
    s.serve_forever()
PY
python3 mock.py > mock.log 2>&1 &
sleep 1
curl -s "http://127.0.0.1:8012/api/list?kw=abc" | head -c 120; echo
# 预期：{"keyword": "abc", "items": [...], "ts": ...}
```

### 第 2 步：最朴素的请求与错误处理

```bash
cat > basic.html <<'EOF'
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>基础请求</title>
<style>body{font-family:system-ui;background:#0f1115;color:#e6e8ee;padding:24px}
button{font:inherit;padding:8px 12px;margin-right:8px}pre{color:#9aa4b2}</style></head>
<body>
<h1>fetch 基础</h1>
<p><button id="ok">正常请求</button><button id="bad">请求 500</button></p>
<pre id="out">待请求</pre>
<script>
var out = document.getElementById('out');

async function load(url) {
  out.textContent = 'pending...';
  try {
    const res = await fetch(url);
    if (!res.ok) {                       // 关键：404/500 不会走 catch
      throw new Error('HTTP ' + res.status + '：' + (await res.text()).slice(0, 60));
    }
    const data = await res.json();
    out.textContent = 'success：' + JSON.stringify(data.items);
  } catch (e) {
    out.textContent = 'error：' + e.message;
  }
}

document.getElementById('ok').onclick = function () { load('/api/list?ms=300&kw=ok'); };
document.getElementById('bad').onclick = function () { load('/api/list?ms=200&fail=1'); };
</script>
</body></html>
EOF
curl -s -o /dev/null -w 'page=%{http_code}\n' http://127.0.0.1:8012/basic.html
# 预期：page=200；点"请求 500"能看到 error：HTTP 500 ...
```

**记住**：`fetch` 的 promise 在 500 时**依然是 fulfilled**，必须自己判断 `res.ok`。

## 三、动手 B：封装超时、重试与取消

### 第 1 步：一层可复用的 request

```bash
cat > src-request.js <<'EOF'
// 可复用请求封装：超时、重试、取消、统一错误
function request(url, opts = {}) {
  const {
    timeout = 3000,
    retry = 0,
    retryDelay = 300,
    signal,               // 外部取消信号
    ...rest
  } = opts;

  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(signal.reason);
  if (signal) {
    if (signal.aborted) ctrl.abort(signal.reason);
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  const timer = setTimeout(() => ctrl.abort(new DOMException('timeout', 'TimeoutError')), timeout);

  const attempt = (n) => fetch(url, { ...rest, signal: ctrl.signal })
    .then((res) => {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    })
    .catch((err) => {
      const canRetry = n < retry && !ctrl.signal.aborted;
      if (!canRetry) throw err;
      return new Promise((r) => setTimeout(r, retryDelay)).then(() => attempt(n + 1));
    });

  return attempt(0).finally(() => {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  });
}

// 自测（Node 18+ 用全局 fetch）
(async () => {
  console.log('1:', (await request('http://127.0.0.1:8012/api/list?ms=100')).items.length);

  try { await request('http://127.0.0.1:8012/api/list?ms=600', { timeout: 200 }); }
  catch (e) { console.log('2 超时:', e.name); }

  try { await request('http://127.0.0.1:8012/api/list?fail=1', { retry: 1 }); }
  catch (e) { console.log('3 重试后失败:', e.message); }

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  try { await request('http://127.0.0.1:8012/api/list?ms=1000', { signal: ac.signal }); }
  catch (e) { console.log('4 主动取消:', e.name); }
})();
EOF
node src-request.js
# 预期：1: 3 / 2 超时: TimeoutError / 3 重试后失败: HTTP 500 / 4 主动取消: AbortError
```

| 能力 | 谁提供 |
| --- | --- |
| 超时 | `AbortSignal.timeout` 或自己的定时器 |
| 重试 | 只在幂等请求（GET）上做 |
| 取消 | `AbortController` |
| 统一错误 | 把 HTTP 状态码转成 Error |

### 第 2 步：直接使用标准 `AbortSignal.timeout`

```bash
node -e "
(async () => {
  try {
    await fetch('http://127.0.0.1:8012/api/list?ms=800', { signal: AbortSignal.timeout(200) });
  } catch (e) { console.log('标准超时:', e.name); }
})();
"
# 预期：标准超时: TimeoutError（Node 18+ 支持；老 Node 无此 API）
```

## 四、动手 C：竞态与乐观更新

### 第 1 步：复现竞态（旧请求覆盖新结果）

```bash
cat > race.html <<'EOF'
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>竞态</title>
<style>body{font-family:system-ui;background:#0f1115;color:#e6e8ee;padding:24px}
input{font:inherit;padding:6px 10px;width:240px}pre{color:#9aa4b2;white-space:pre-wrap}</style></head>
<body>
<h1>竞态复现</h1>
<p><input id="kw" placeholder="快速输入：慢 / 快" value=""></p>
<pre id="out">等待输入</pre>
<script>
var out = document.getElementById('out');
var kw = document.getElementById('kw');
var n = 0;

kw.oninput = async function (e) {
  var q = e.target.value.trim();
  if (!q) return;
  n++;
  var my = n;
  // 故意让 q 长得慢：值越长越慢，制造"后发先至"
  var ms = q.length > 3 ? 200 : 900;
  out.textContent = '请求#' + my + ' 发出（延迟 ' + ms + 'ms）';
  const res = await fetch('/api/list?kw=' + encodeURIComponent(q) + '&ms=' + ms);
  const data = await res.json();
  out.textContent += '\n请求#' + my + ' 返回：' + data.keyword +
    '\n当前显示：' + data.keyword + (my === n ? '（最新）' : '（过期！覆盖了新结果）');
};
</script>
</body></html>
EOF
curl -s -o /dev/null -w 'race=%{http_code}\n' http://127.0.0.1:8012/race.html
# 预期：race=200；输入"abcd"后立刻改成"ab"，会看到过期结果覆盖
```

### 第 2 步：两种修法（序号 + 取消）

```bash
cat > race-fixed.html <<'EOF'
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>竞态修复</title>
<style>body{font-family:system-ui;background:#0f1115;color:#e6e8ee;padding:24px}
input{font:inherit;padding:6px 10px;width:240px}pre{color:#9aa4b2;white-space:pre-wrap}</style></head>
<body>
<h1>竞态修复（AbortController + 序号兜底）</h1>
<p><input id="kw" placeholder="快速输入：慢 / 快" value=""></p>
<pre id="out">等待输入</pre>
<script>
var out = document.getElementById('out');
var kw = document.getElementById('kw');
var n = 0, ctrl = null;

kw.oninput = async function (e) {
  var q = e.target.value.trim();
  if (!q) return;

  if (ctrl) ctrl.abort();             // 取消上一次
  ctrl = new AbortController();
  var my = ++n;
  var ms = q.length > 3 ? 200 : 900;

  out.textContent = '请求#' + my + ' 发出';
  try {
    const res = await fetch('/api/list?kw=' + encodeURIComponent(q) + '&ms=' + ms, { signal: ctrl.signal });
    const data = await res.json();
    if (my !== n) return;             // 序号兜底：不是最新就不渲染
    out.textContent = '请求#' + my + ' 返回：' + data.keyword + '（最新，正确渲染）';
  } catch (err) {
    if (err.name === 'AbortError') { out.textContent = '请求#' + my + ' 已取消（旧输入）'; return; }
    out.textContent = '请求#' + my + ' 出错：' + err.message;
  }
};
</script>
</body></html>
EOF
curl -s -o /dev/null -w 'fixed=%{http_code}\n' http://127.0.0.1:8012/race-fixed.html
# 预期：fixed=200；快速输入只会渲染最后一次的结果
```

| 修法 | 解决什么 | 局限 |
| --- | --- | --- |
| `AbortController` | 省流量、早停 | 服务端可能已处理 |
| 序号/时间戳比对 | 保证只渲染最新 | 旧请求仍跑完 |
| 两者叠加 | 最稳 | — |

### 第 3 步：乐观更新与回滚

```bash
cat > optimistic.html <<'EOF'
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>乐观更新</title>
<style>body{font-family:system-ui;background:#0f1115;color:#e6e8ee;padding:24px}
ul{list-style:none;padding:0}li{padding:8px 0;border-bottom:1px solid #232833}
.fail{color:#ff6b6b}.ok{color:#57d98b}button{font:inherit;padding:6px 12px}</style></head>
<body>
<h1>乐观更新</h1>
<p><button id="addFail">添加（服务端会失败）</button> <button id="addOk">添加（成功）</button></p>
<ul id="list"></ul>
<p id="msg"></p>
<script>
var list = document.getElementById('list');
var msg = document.getElementById('msg');
var seq = 0;

function render(items) {
  list.innerHTML = '';
  items.forEach(function (it) {
    var li = document.createElement('li');
    li.textContent = it.name + '  ' + it.state;
    li.className = it.state === '失败回滚' ? 'fail' : 'ok';
    list.appendChild(li);
  });
}

var items = [];

async function add(willFail) {
  var tmp = { id: 'tmp-' + (++seq), name: '水冰月的新条目' + seq, state: '（发送中）' };
  items.push(tmp);
  render(items);                       // ① 立刻渲染，用户以为成功

  try {
    // 用一个必然 500 的接口模拟服务端失败
    const url = willFail ? '/api/list?fail=1' : '/api/list?ms=100';
    const res = await fetch(url);
    if (!res.ok) throw new Error('HTTP ' + res.status);

    tmp.state = '（已确认）';
    render(items);                     // ② 成功：改成已确认
  } catch (e) {
    items = items.filter(function (x) { return x.id !== tmp.id; });  // ③ 失败：回滚
    render(items);
    msg.textContent = '回滚了「' + tmp.name + '」，原因：' + e.message;
  }
}

document.getElementById('addFail').onclick = function () { add(true); };
document.getElementById('addOk').onclick = function () { add(false); };
</script>
</body></html>
EOF
curl -s -o /dev/null -w 'opt=%{http_code}\n' http://127.0.0.1:8012/optimistic.html
# 预期：opt=200；点"会失败"的按钮会先出现条目再消失并提示回滚
```

### 第 4 步：缓存取舍

| 策略 | 适用 | 风险 |
| --- | --- | --- |
| 不缓存 | 强一致（余额、库存） | 每次等待 |
| 内存缓存 + TTL | 列表页切回 | 数据偏旧 |
| `Cache-Control` 浏览器缓存 | 静态资源、图片 | 更新延迟 |
| SWR（先旧后新） | 信息流 | 闪一下 |

```bash
curl -s -D - -o /dev/null "http://127.0.0.1:8012/api/list" | grep -i -E 'cache|etag' || echo "假接口没设缓存头：真实项目要在服务端加 Cache-Control/ETag"
# 预期：提示真实项目需服务端配合
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 500 不报错 | 没判断 `res.ok` | 加 `if (!res.ok)` |
| 页面一直 pending | 没超时 | `AbortSignal.timeout` |
| 显示的是上次搜索 | 竞态 | 取消 + 序号 |
| 控制台一片 AbortError | 取消被当错误 | 单独处理 `AbortError` |
| 乐观更新后数据丢 | 没有回滚 | catch 里还原 |
| 刷新后重复提交 | 没做防抖/幂等键 | 唯一 id + 服务端去重 |

## 六、五个坑

1. **以为 `fetch` 遇到 4xx/5xx 会 reject**
   现象：错误被当成成功数据渲染。
   怎么避免：统一封装判断 `ok`。

2. **不取消旧请求**
   现象：慢结果覆盖新结果。
   怎么避免：`AbortController` + 序号。

3. **把 `AbortError` 当业务错误弹窗**
   现象：用户一输入就弹错。
   怎么避免：先判断 `err.name`。

4. **超时后没清理定时器**
   现象：无用定时器堆积。
   怎么避免：`finally` 里 `clearTimeout`。

5. **拿 GET 做重试却没幂等**
   现象：POST 重试导致重复下单。
   怎么避免：只重试幂等请求，写操作带幂等键。

## 七、本章要点与练习

**要点**

- 请求是四态状态机，`aborted` 不是失败；
- `fetch` 只有网络错误才 reject，业务错误自己判；
- 超时、重试、取消都要自己封装；
- 竞态用"取消 + 序号"双保险；
- 乐观更新必须配回滚。

**练习**

1. 用 `Network` 面板的 "Offline" 模拟断网，观察 `basic.html` 的报错文案。
2. 给 `request()` 加"指数退避"（300/600/1200ms），用 `fail=1` 验证重试次数。
3. 在 `race.html` 里只加序号不加取消，验证过期结果被丢弃但仍消耗流量。
4. 给 `optimistic.html` 加"失败后重试"按钮。
5. 给假接口加 `ETag`，用 `If-None-Match` 观察 304。
