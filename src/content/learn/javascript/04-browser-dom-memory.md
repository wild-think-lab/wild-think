---
title: 浏览器里发生了什么：DOM、事件与内存（手把手）
module: 进阶篇
summary: 从"我绑了 5000 个点击监听，页面越用越卡"讲起，先讲清一次点击到画面刷新的全过程、冒泡捕获与委托、垃圾回收可达性，再动手用事件委托把 5000 个监听压成 1 个、用闭包制造并修掉一个真实内存泄漏、用 Chrome 的 Memory 面板对比快照。
minutes: 120
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：只需要浏览器 + `python3 -m http.server`（Rocky/CentOS 8+：`dnf install python3`；Ubuntu/Debian：`apt install python3`，一般已自带；CentOS 7 自带 python2，要装 `python3`）。不需要 Node。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Chrome/Edge | Performance + Memory 面板 |
| python3 | 起静态服务 |

```bash
mkdir -p ~/js-lab/dom && cd ~/js-lab/dom
python3 -m http.server 8011 > /dev/null 2>&1 &
sleep 1
curl -s -o /dev/null -w 'server=%{http_code}\n' http://127.0.0.1:8011/
# 预期：server=404（服务起来了，只是没有首页文件）
```

## 一、先弄懂：一次点击的全过程

### 从点击到像素

```text
输入事件 → 命中测试 → 捕获阶段 → 目标 → 冒泡阶段
        → 微任务清空 → 样式计算 → 布局 → 绘制 → 合成
```

| 阶段 | 你要知道的事 |
| --- | --- |
| 捕获 | 从 window 往下走，`addEventListener(..., true)` |
| 目标 | 事件真正落在的元素 |
| 冒泡 | 从目标往上走，默认就是这里 |
| 微任务 | 事件处理器里 `await` 之后的代码排在这里 |
| 渲染 | 一帧内合并，多次改样式只算一次 |

### 事件委托的核心

| 方案 | 监听数 | 新增元素要重新绑吗 |
| --- | --- | --- |
| 每个元素绑一个 | N | 要 |
| 绑在父元素上靠冒泡 | 1 | 不用 |

判断点没点中目标：`e.target.closest('选择器')`。

### 内存与可达性

| 概念 | 说明 |
| --- | --- |
| 可达 | 从根（window/全局/栈上变量）能走到的对象 |
| 不可达 | 谁也引用不到，可被回收 |
| 泄漏 | 你以为不用了，但还有引用链连着 |

**最常见的三条泄漏线**：全局变量、未移除的监听/定时器、闭包里抓着的 DOM。

## 二、动手 A：事件委托

### 第 1 步：先写"每个都绑"的版本

```bash
cat > delegate-bad.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>逐个绑定</title>
<style>
  body{font-family:system-ui;background:#0f1115;color:#e6e8ee;padding:24px}
  ul{list-style:none;padding:0;max-height:320px;overflow:auto;border:1px solid #2a2f3a;border-radius:8px}
  li{padding:8px 12px;border-bottom:1px solid #232833;cursor:pointer}
  li:hover{background:#1b1f27}
  #log{color:#ff8a3d;margin-top:12px}
</style>
</head>
<body>
  <h1>逐个绑监听（5000 个）</h1>
  <ul id="list"></ul>
  <p id="log">点一条试试</p>
<script>
var list = document.getElementById('list');
var log = document.getElementById('log');
var t0 = performance.now();
for (var i = 1; i <= 5000; i++) {
  var li = document.createElement('li');
  li.textContent = '第 ' + i + ' 条';
  li.addEventListener('click', function () { log.textContent = '点了：' + this.textContent; });
  list.appendChild(li);
}
log.textContent = '绑定完成，耗时 ' + Math.round(performance.now() - t0) + 'ms';
</script>
</body>
</html>
EOF
curl -s -o /dev/null -w 'bad=%{http_code}\n' http://127.0.0.1:8011/delegate-bad.html
# 预期：bad=200；页面显示"绑定完成，耗时 xxxms"
```

### 第 2 步：改成事件委托

```bash
cat > delegate-good.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>事件委托</title>
<style>
  body{font-family:system-ui;background:#0f1115;color:#e6e8ee;padding:24px}
  ul{list-style:none;padding:0;max-height:320px;overflow:auto;border:1px solid #2a2f3a;border-radius:8px}
  li{padding:8px 12px;border-bottom:1px solid #232833;cursor:pointer}
  li:hover{background:#1b1f27}
  .tag{color:#9aa4b2;font-size:12px;margin-left:8px}
  #log{color:#ff8a3d;margin-top:12px}
</style>
</head>
<body>
  <h1>事件委托（1 个监听）</h1>
  <p><button id="add">再追加 1000 条</button></p>
  <ul id="list"></ul>
  <p id="log">点一条试试（新加的也能点）</p>
<script>
var list = document.getElementById('list');
var log = document.getElementById('log');
var seq = 0;

function addMany(n) {
  var frag = document.createDocumentFragment();
  for (var i = 0; i < n; i++) {
    seq++;
    var li = document.createElement('li');
    li.dataset.id = String(seq);
    li.innerHTML = '第 ' + seq + ' 条 <span class="tag">id=' + seq + '</span>';
    frag.appendChild(li);
  }
  list.appendChild(frag);
}

var t0 = performance.now();
addMany(5000);

list.addEventListener('click', function (e) {
  var li = e.target.closest('li');
  if (!li) return;                       // 点到了 li 之外（比如 ul 的空白）
  log.textContent = '点了：' + li.dataset.id + '（监听器只有 1 个）';
});

document.getElementById('add').onclick = function () { addMany(1000); };
log.textContent = '渲染完成，耗时 ' + Math.round(performance.now() - t0) + 'ms';
</script>
</body>
</html>
EOF
curl -s -o /dev/null -w 'good=%{http_code}\n' http://127.0.0.1:8011/delegate-good.html
# 预期：good=200；点新追加的条目也能触发
```

### 第 3 步：对比两个版本的监听数量

操作：两个页面各按一次 `F12` → Elements → 选中 `ul` → 右下 Event Listeners 面板。

| 页面 | click 监听数 | 新增元素是否自动可点 |
| --- | --- | --- |
| `delegate-bad.html` | 5001 | 否（新加的没绑） |
| `delegate-good.html` | 1 | 是 |

### 第 4 步：验证冒泡与阻止冒泡

```bash
cat > bubble.html <<'EOF'
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>冒泡</title></head>
<body style="font-family:system-ui;padding:24px">
<div id="outer" style="padding:24px;background:#1b1f27">
  <button id="inner">点我</button>
</div>
<p id="log"></p>
<script>
var log = document.getElementById('log');
document.getElementById('outer').addEventListener('click', function (e) {
  log.textContent += 'outer 冒泡收到；';
  if (!e.stopPropagation) {}
});
document.getElementById('inner').addEventListener('click', function (e) {
  log.textContent += 'inner 收到；';
  // 试着把下面这行取消注释，再看 outer 还收不收
  // e.stopPropagation();
});
</script>
</body></html>
EOF
curl -s -o /dev/null -w 'bubble=%{http_code}\n' http://127.0.0.1:8011/bubble.html
# 预期：bubble=200；点击后显示 inner 收到；outer 冒泡收到；
```

## 三、动手 B：制造一个真实的内存泄漏并修掉

### 第 1 步：泄漏版（定时器 + 闭包抓 DOM）

```bash
cat > leak-bad.html <<'EOF'
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>泄漏</title>
<style>body{font-family:system-ui;background:#0f1115;color:#e6e8ee;padding:24px}button{font:inherit;padding:8px 12px}</style>
</head>
<body>
  <h1>泄漏演示</h1>
  <p><button id="open">打开详情（创建 200KB 数据 + 定时器）</button></p>
  <p><button id="close">关闭详情（只删 DOM，没清理）</button></p>
  <div id="host"></div>
  <p id="log" style="color:#9aa4b2"></p>
<script>
var host = document.getElementById('host');
var log = document.getElementById('log');
var handles = [];

document.getElementById('open').onclick = function () {
  var panel = document.createElement('div');
  panel.className = 'panel';
  panel.dataset.blob = 'x'.repeat(200 * 1024);      // 200KB 字符串挂在 DOM 上
  panel.textContent = '详情面板（携带 200KB 数据）';
  host.appendChild(panel);

  var t = setInterval(function () {
    // 闭包抓住 panel，panel 还在但已从 DOM 移除 → 泄漏
    if (!document.body.contains(panel)) { /* 什么都不做，但引用还在 */ }
    panel.dataset.tick = String(Date.now());
  }, 500);
  handles.push(t);
  log.textContent = '已打开，定时器数量 = ' + handles.length;
};

document.getElementById('close').onclick = function () {
  var p = host.querySelector('.panel');
  if (p) p.remove();                               // 只删 DOM，没 clearInterval
  log.textContent = '已关闭 DOM，但定时器仍在跑：' + handles.length;
};
</script>
</body>
</html>
EOF
curl -s -o /dev/null -w 'bad=%{http_code}\n' http://127.0.0.1:8011/leak-bad.html
# 预期：bad=200
```

**验证泄漏**：连点"打开→关闭"10 次，F12 → Memory → 点 **Heap snapshot**，强制 GC（垃圾桶图标）后再拍一次，`Panel` 数量仍为 10，`detached` 节点不为 0。

### 第 2 步：修复版

```bash
cat > leak-good.html <<'EOF'
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>已修复</title>
<style>body{font-family:system-ui;background:#0f1115;color:#e6e8ee;padding:24px}button{font:inherit;padding:8px 12px}</style>
</head>
<body>
  <h1>修复版</h1>
  <p><button id="open">打开详情</button></p>
  <p><button id="close">关闭详情（清理定时器 + 引用）</button></p>
  <div id="host"></div>
  <p id="log" style="color:#9aa4b2"></p>
<script>
var host = document.getElementById('host');
var log = document.getElementById('log');
var current = null;                 // 只保留一个当前面板

function destroy() {
  if (!current) return;
  clearInterval(current.timer);
  current.el.remove();
  current.el.dataset.blob = '';     // 主动断开大字符串
  current = null;
}

document.getElementById('open').onclick = function () {
  destroy();                        // 先关旧的，避免叠加
  var panel = document.createElement('div');
  panel.dataset.blob = 'x'.repeat(200 * 1024);
  panel.textContent = '详情面板（携带 200KB 数据）';
  host.appendChild(panel);

  var timer = setInterval(function () { panel.dataset.tick = String(Date.now()); }, 500);
  current = { el: panel, timer: timer };
  log.textContent = '已打开（当前 1 个）';
};

document.getElementById('close').onclick = function () {
  destroy();
  log.textContent = '已关闭并清理定时器';
};
window.addEventListener('pagehide', destroy);   // 页面离开也清理
</script>
</body>
</html>
EOF
curl -s -o /dev/null -w 'good=%{http_code}\n' http://127.0.0.1:8011/leak-good.html
# 预期：good=200；打开/关闭 10 次后堆快照里 Panel 只剩 0–1 个
```

### 第 3 步：用 Performance 面板找长任务

| 看到什么 | 含义 |
| --- | --- |
| 黄色长条 > 50ms | 主线程被同步代码占住 |
| 紫色 Layout 反复出现 | 在循环里读写布局（强制同步布局） |
| 绿色 Paint 大面积 | 改了触发重绘的属性 |

```bash
cat > jank.html <<'EOF'
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>强制同步布局</title></head>
<body style="font-family:system-ui;padding:24px">
<button id="go">制造卡顿</button>
<div id="box" style="background:#1b1f27;padding:12px"></div>
<script>
document.getElementById('go').onclick = function () {
  var box = document.getElementById('box');
  var out = [];
  var t0 = performance.now();
  for (var i = 0; i < 2000; i++) {
    box.style.width = (200 + (i % 50)) + 'px';   // 写
    out.push(box.offsetHeight);                  // 立刻读 → 强制同步布局
  }
  document.getElementById('box').textContent = '2000 次读写耗时 ' + Math.round(performance.now() - t0) + 'ms';
};
</script>
</body></html>
EOF
curl -s -o /dev/null -w 'jank=%{http_code}\n' http://127.0.0.1:8011/jank.html
# 预期：jank=200；点一次能看到明显停顿，Performance 里满屏 Layout
```

**修法**：先批量读，再批量写（读写分离）。

## 四、动手 C：垃圾回收与 `WeakMap`

### 第 1 步：验证 Map 与 WeakMap 的差别

```bash
node -e "
const key = {};
const m = new Map(); m.set(key, 'x');
const wm = new WeakMap(); wm.set(key, 'x');
console.log('Map 可迭代:', m.size, [...m.keys()].length);
console.log('WeakMap 不可迭代:', typeof wm.keys, wm.get(key));
"
# 预期：Map 可迭代: 1 1 / WeakMap 不可迭代: undefined x
```

| 容器 | 强引用键 | 可枚举 | 适用 |
| --- | --- | --- | --- |
| `Map` | 是 | 是 | 需要遍历/统计 |
| `WeakMap` | 否 | 否 | 给 DOM 挂元数据、缓存 |

### 第 2 步：给 DOM 挂数据用 WeakMap（避免泄漏）

```bash
cat > weakmap.html <<'EOF'
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>WeakMap</title></head>
<body style="font-family:system-ui;padding:24px">
<button id="mk">创建 3 个卡片</button> <button id="rm">移除卡片</button>
<div id="host"></div>
<script>
var meta = new WeakMap();          // 元素被移除后，元数据自动可回收
var host = document.getElementById('host');

document.getElementById('mk').onclick = function () {
  host.innerHTML = '';
  for (var i = 0; i < 3; i++) {
    var d = document.createElement('div');
    d.textContent = '卡片 ' + i;
    meta.set(d, { createdAt: Date.now(), payload: 'x'.repeat(10000) });
    host.appendChild(d);
  }
};

document.getElementById('rm').onclick = function () {
  host.innerHTML = '';              // WeakMap 里的条目会随元素一起被回收
};
</script>
</body></html>
EOF
curl -s -o /dev/null -w 'weak=%{http_code}\n' http://127.0.0.1:8011/weakmap.html
# 预期：weak=200；反复创建/移除后堆快照不增长
```

### 第 3 步：三个必查的泄漏点

| 泄漏点 | 现象 | 修法 |
| --- | --- | --- |
| 全局变量 | 快照里越来越大 | 用 `const`/局部变量 |
| 未移除监听 | detached 节点增长 | `removeEventListener` / `AbortSignal` |
| 定时器未清 | 页面离开仍在跑 | `clearInterval` / `pagehide` |

```bash
cat > abort-listener.html <<'EOF'
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>AbortSignal 批量解绑</title></head>
<body style="font-family:system-ui;padding:24px">
<div id="host"></div>
<script>
var ac = new AbortController();
var host = document.getElementById('host');
for (var i = 0; i < 1000; i++) {
  var b = document.createElement('button');
  b.textContent = i;
  b.addEventListener('click', function () {}, { signal: ac.signal });
  host.appendChild(b);
}
setTimeout(function () { ac.abort(); console.log('1000 个监听一次性解绑'); }, 10);
</script>
</body></html>
EOF
curl -s -o /dev/null -w 'abort=%{http_code}\n' http://127.0.0.1:8011/abort-listener.html
# 预期：abort=200；控制台打印"1000 个监听一次性解绑"
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 新增元素点不动 | 监听绑在旧元素上 | 改事件委托 |
| 页面越用越卡 | 监听/定时器累积 | Memory 快照 |
| detached 节点暴涨 | 移除 DOM 没断引用 | 查闭包与 WeakMap |
| 点击很慢 | 处理器里有同步长任务 | Performance 火焰图 |
| 布局反复重排 | 循环里读写布局 | 读写分离 |
| 事件被外层抢走 | 没 `stopPropagation` | 看捕获/冒泡顺序 |

## 六、五个坑

1. **给列表每项绑监听**
   现象：1000 项 1000 个监听，内存与耗时双涨。
   怎么避免：父级委托 + `closest`。

2. **移除 DOM 但不清理定时器**
   现象：`detached` 节点不释放。
   怎么避免：销毁函数里 `clearInterval` + 置空。

3. **用 Map 缓存 DOM**
   现象：元素删了缓存还在。
   怎么避免：`WeakMap`。

4. **在循环里读 `offsetHeight`**
   现象：强制同步布局，2000 次能卡 1 秒。
   怎么避免：读写分批。

5. **闭包里抓整个大对象只为用一个字段**
   现象：大对象无法回收。
   怎么避免：提前取出需要的字段。

## 七、本章要点与练习

**要点**

- 事件走捕获→目标→冒泡，委托靠冒泡 + `closest`；
- 1 个监听能替代 N 个，新增元素自动生效；
- 可达性决定回收，泄漏多半是"还连着引用"；
- `WeakMap` 适合给 DOM 挂元数据；
- `AbortSignal` 能一次性解绑大批监听。

**练习**

1. 在 `delegate-good.html` 里加"删除该条"，用委托实现，验证删完不留监听。
2. 用 `Performance` 录一次 `jank.html`，记录 Layout 次数，改读写分离后再录一次对比。
3. 把 `leak-bad.html` 的定时器改成 `requestAnimationFrame`，说明为什么更容易泄漏。
4. 用 `WeakMap` 给 `weakmap.html` 的卡片加"点击数"，移除后验证快照不增长。
5. 写一个函数，接收容器，用 `AbortController` 在 3 秒后解绑其中所有监听。
