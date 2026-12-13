---
title: 动画与交互细节：合成层、FLIP 与降级（手把手）
module: 工程篇
summary: 从"打开抽屉动画卡成幻灯片"讲起，先讲清浏览器的渲染流水线与"只动 transform/opacity 才便宜"的原因，再动手写一个 60fps 的抽屉、用 FLIP 做列表重排动画、用 Web Animations API 控制播放、处理 reduced-motion 降级，最后用 DevTools 的 Rendering 面板与 Performance 火焰图验证。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：只需浏览器 + `python3 -m http.server`，**不需要 Node**。要测低端机表现，可在 DevTools 里把 CPU 降速 4–6 倍（无需真机）。若在无 GPU 的虚拟机里跑，动画可能本身就不流畅，此时以"火焰图里有没有 layout/paint"为判断标准，而不是肉眼帧率。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Chrome/Edge | Rendering 面板 + Performance |
| 静态服务器 | python3 |

```bash
mkdir -p ~/fe-lab/motion && cd ~/fe-lab/motion
python3 -m http.server 8007 &
sleep 1
curl -s -o /dev/null -w 'server=%{http_code}\n' http://127.0.0.1:8007/
# 预期：server=404
```

### 装法与发行版差异（Node 与包管理器）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Node 20 | 先加 NodeSource 源：`curl -fsSL https://rpm.nodesource.com/setup_20.x \| bash -` 再 `yum install -y nodejs` | `dnf module install nodejs:20` | 22.04 自带 Node 12 不够，用 nvm 或 NodeSource：`curl -fsSL https://deb.nodesource.com/setup_20.x \| sudo -E bash - && sudo apt install -y nodejs` | 12 自带 Node 18 可用；要 20 用 NodeSource |
| 装 pnpm | `npm i -g pnpm` | 同左 | 同左 | 同左 |
| 换 npm 源 | `npm config set registry https://registry.npmmirror.com` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 自带 Node 太老且 `dnf module` 不存在，必须走 NodeSource 或 nvm；Ubuntu 22.04 自带 Node 12 装不了 vite 5 / vue 3.4 的新特性，务必升到 18+ 再动手。

## 一、先弄懂：流水线与四个属性档位

### 渲染流水线

```
样式计算 → 布局(layout) → 绘制(paint) → 合成(composite)
```

| 你改的属性 | 触发哪些阶段 | 成本 |
| --- | --- | --- |
| `width`/`height`/`top`/`margin` | layout → paint → composite | 最贵 |
| `background`/`box-shadow`/`color` | paint → composite | 中 |
| `transform`/`opacity` | 只 composite | 最便宜 |
| `filter`/`backdrop-filter` | 通常只 composite（GPU） | 较便宜但耗 GPU |

**结论**：动画只动 `transform` 与 `opacity`，其余属性一律尽量别动。

### 合成层与 `will-change`

| 概念 | 说明 |
| --- | --- |
| 合成层 | 单独一块位图，由 GPU 合成 |
| 提升为层 | `transform: translateZ(0)`、`will-change: transform`、`opacity` 动画 |
| 层太多的代价 | 显存暴涨、合成开销上升 |

**`will-change` 只在动画前一瞬加，结束就移除**，别常驻。

### FLIP

| 步骤 | 含义 |
| --- | --- |
| First | 记录动画前的位置 |
| Last | 改变布局后记录新位置 |
| Invert | 用 `transform` 把元素"假装"回到旧位置 |
| Play | 移除 transform，让它动到真实位置 |

**为什么用 FLIP**：布局变化一次性完成，动画只走 `transform`，天然不触发 layout。

## 二、动手 A：先写一个卡顿的抽屉

### 第 1 步：用 `left` 做动画（反例）

```bash
cat > drawer-bad.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>卡顿抽屉</title>
<style>
  body{margin:0;font-family:system-ui;background:#0f1115;color:#e6e8ee}
  .bar{display:flex;gap:12px;padding:16px;align-items:center}
  button{font:inherit;padding:8px 14px;border:0;border-radius:6px;background:#ff8a3d;color:#14171d;cursor:pointer}
  .drawer{
    position:fixed;top:0;left:-360px;width:360px;height:100vh;background:#1b1f27;
    border-right:1px solid #2a2f3a;padding:24px;
    transition:left .35s ease;              /* 动 left → 每次触发 layout */
    box-shadow:8px 0 24px #0008;
  }
  .drawer[data-open="true"]{left:0}
  .content{padding:24px;line-height:1.7}
  .heavy{background:#232833;border:1px solid #2a2f3a;border-radius:8px;padding:12px;margin-bottom:10px}
</style>
</head>
<body>
  <div class="bar"><button id="t">开关抽屉（left 动画）</button></div>
  <aside class="drawer" id="d"><h2>抽屉</h2><p>用 left 移动，会触发整页布局。</p></aside>
  <main class="content" id="c"></main>
<script>
var c = document.getElementById('c');
for (var i = 0; i < 300; i++) {
  var d = document.createElement('div');
  d.className = 'heavy';
  d.textContent = '第 ' + (i + 1) + ' 条内容（用于放大布局成本）';
  c.appendChild(d);
}
document.getElementById('t').onclick = function () {
  var d = document.getElementById('d');
  d.dataset.open = d.dataset.open === 'true' ? 'false' : 'true';
};
</script>
</body>
</html>
EOF
curl -s -o /dev/null -w 'bad=%{http_code}\n' http://127.0.0.1:8007/drawer-bad.html
# 预期：bad=200
```

**验收**：`F12` → Rendering 面板勾 **Paint flashing** 与 **Frame rendering stats**，再点按钮——会看到大面积绿色重绘、帧率掉到 20–40。

### 第 2 步：改成 transform（同一视觉效果）

```bash
cat > drawer-good.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>流畅抽屉</title>
<style>
  body{margin:0;font-family:system-ui;background:#0f1115;color:#e6e8ee}
  .bar{display:flex;gap:12px;padding:16px;align-items:center}
  button{font:inherit;padding:8px 14px;border:0;border-radius:6px;background:#ff8a3d;color:#14171d;cursor:pointer}
  .drawer{
    position:fixed;top:0;left:0;width:360px;height:100vh;background:#1b1f27;
    border-right:1px solid #2a2f3a;padding:24px;
    transform:translate3d(-100%,0,0);          /* 只动 transform */
    transition:transform .35s cubic-bezier(.2,.7,.2,1);
    box-shadow:8px 0 24px #0008;
    will-change:transform;                     /* 动画期间才该有待命层 */
  }
  .drawer[data-open="true"]{transform:translate3d(0,0,0)}
  .content{padding:24px;line-height:1.7}
  .heavy{background:#232833;border:1px solid #2a2f3a;border-radius:8px;padding:12px;margin-bottom:10px}
</style>
</head>
<body>
  <div class="bar"><button id="t">开关抽屉（transform 动画）</button></div>
  <aside class="drawer" id="d"><h2>抽屉</h2><p>用 transform 移动，只走合成。</p></aside>
  <main class="content" id="c"></main>
<script>
var c = document.getElementById('c');
for (var i = 0; i < 300; i++) {
  var d = document.createElement('div');
  d.className = 'heavy';
  d.textContent = '第 ' + (i + 1) + ' 条内容（用于放大布局成本）';
  c.appendChild(d);
}
document.getElementById('t').onclick = function () {
  var d = document.getElementById('d');
  d.dataset.open = d.dataset.open === 'true' ? 'false' : 'true';
};
</script>
</body>
</html>
EOF
curl -s -o /dev/null -w 'good=%{http_code}\n' http://127.0.0.1:8007/drawer-good.html
# 预期：good=200
```

**验收**：同样开 Paint flashing，这次几乎不闪；帧率稳定 60。

| 写法 | layout | paint | composite |
| --- | --- | --- | --- |
| `left` | ✓ | ✓ | ✓ |
| `transform` | ✗ | ✗ | ✓ |

## 三、动手 B：FLIP 列表重排

### 第 1 步：不打 FLIP 的"跳变"

```bash
cat > flip.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>FLIP</title>
<style>
  body{font-family:system-ui;background:#0f1115;color:#e6e8ee;padding:24px}
  button{font:inherit;padding:8px 14px;border:0;border-radius:6px;background:#ff8a3d;color:#14171d;cursor:pointer;margin-right:8px}
  ul{list-style:none;padding:0;max-width:420px;margin-top:16px}
  li{background:#1b1f27;border:1px solid #2a2f3a;border-radius:8px;padding:12px;margin-bottom:8px;
     display:flex;justify-content:space-between;align-items:center}
  li .n{color:#9aa4b2;font-size:13px}
  .moved{outline:2px solid #57d98b}
</style>
</head>
<body>
  <h1>FLIP 列表重排</h1>
  <button id="shuffle">打乱顺序（FLIP）</button>
  <button id="shuffleBad">打乱顺序（无动画）</button>
  <ul id="list"></ul>
<script>
var list = document.getElementById('list');
var names = ['水冰月', '水野亚美', '火野丽', '木野真琴', '爱野美奈子', '土萌萤', '天王遥', '海王满'];

function build() {
  list.innerHTML = '';
  names.forEach(function (n, i) {
    var li = document.createElement('li');
    li.dataset.key = n;
    li.innerHTML = '<span>' + n + '</span><span class="n">#' + (i + 1) + '</span>';
    list.appendChild(li);
  });
}

function first() {
  var map = new Map();
  list.querySelectorAll('li').forEach(function (li) {
    map.set(li.dataset.key, li.getBoundingClientRect().top);
  });
  return map;
}

function lastAndInvert(map) {
  var movers = [];
  list.querySelectorAll('li').forEach(function (li) {
    var before = map.get(li.dataset.key);
    var after = li.getBoundingClientRect().top;
    var dy = before - after;
    if (Math.abs(dy) > 0.5) {
      li.style.transition = 'none';
      li.style.transform = 'translateY(' + dy + 'px)';
      movers.push(li);
    }
  });
  // 强制读一次布局，让 transform 生效
  void list.offsetHeight;
  return movers;
}

function play(movers) {
  movers.forEach(function (li) {
    li.style.transition = 'transform .38s cubic-bezier(.2,.7,.2,1)';
    li.style.transform = '';
  });
  setTimeout(function () {
    movers.forEach(function (li) { li.style.transition = ''; });
  }, 420);
}

function reorder(animate) {
  var map = animate ? first() : null;

  var arr = Array.prototype.slice.call(list.children);
  arr.sort(function () { return Math.random() - 0.5; });
  arr.forEach(function (li, i) {
    li.querySelector('.n').textContent = '#' + (i + 1);
    list.appendChild(li);
  });

  if (animate) {
    var movers = lastAndInvert(map);
    play(movers);
  }
}

document.getElementById('shuffle').onclick = function () { reorder(true); };
document.getElementById('shuffleBad').onclick = function () { reorder(false); };

build();
</script>
</body>
</html>
EOF
curl -s -o /dev/null -w 'flip=%{http_code}\n' http://127.0.0.1:8007/flip.html
# 预期：flip=200
```

**验收**：点"FLIP"按钮，条目平滑滑到新位置；点"无动画"按钮瞬间跳变。

### 第 2 步：FLIP 三步必须对应上代码

| 步骤 | 代码位置 | 关键点 |
| --- | --- | --- |
| First | `first()` | 只读 `getBoundingClientRect().top` |
| Last | 重排 DOM 后 | 不要中间插读布局 |
| Invert | `lastAndInvert()` | 先 `transition:none` 设反向位移 |
| Play | `play()` | 下一帧移除 transform |

**为什么中间要 `void list.offsetHeight`**：强制浏览器结算一次样式，否则设的 transform 可能与移除合批，动画不生效。

### 第 3 步：用 Web Animations API 精确控制

```bash
cat > waapi.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>WAAPI</title>
<style>
  body{font-family:system-ui;background:#0f1115;color:#e6e8ee;padding:24px}
  .box{width:120px;height:120px;background:#ff8a3d;border-radius:12px;margin:24px 0}
  button{font:inherit;padding:8px 14px;border:0;border-radius:6px;background:#232833;color:#e6e8ee;cursor:pointer;margin-right:8px}
</style>
</head>
<body>
  <h1>Web Animations API</h1>
  <div class="box" id="b"></div>
  <p>
    <button id="play">播放</button>
    <button id="pause">暂停</button>
    <button id="reverse">反向</button>
    <button id="rate">2 倍速</button>
    <button id="cancel">取消</button>
  </p>
<p id="state" style="color:#9aa4b2"></p>
<script>
var box = document.getElementById('b');
var state = document.getElementById('state');
var anim = box.animate(
  [
    { transform: 'translateX(0) rotate(0deg)' },
    { transform: 'translateX(240px) rotate(90deg)' }
  ],
  { duration: 1200, iterations: Infinity, easing: 'ease-in-out', direction: 'alternate' }
);

function log() {
  state.textContent = 'playState=' + anim.playState +
    ' currentTime=' + Math.round(anim.currentTime || 0) + 'ms' +
    ' playbackRate=' + anim.playbackRate;
}
setInterval(log, 200);

document.getElementById('play').onclick = function () { anim.play(); log(); };
document.getElementById('pause').onclick = function () { anim.pause(); log(); };
document.getElementById('reverse').onclick = function () { anim.reverse(); log(); };
document.getElementById('rate').onclick = function () { anim.playbackRate = 2; log(); };
document.getElementById('cancel').onclick = function () { anim.cancel(); log(); };
</script>
</body>
</html>
EOF
curl -s -o /dev/null -w 'waapi=%{http_code}\n' http://127.0.0.1:8007/waapi.html
# 预期：waapi=200；按钮能播放/暂停/反向/2 倍速/取消，状态实时更新
```

**WAAPI 的优势**：拿到动画对象后可 `pause()`/`reverse()`/改 `playbackRate`，CSS 过渡做不到。

## 四、动手 C：降级与性能验证

### 第 1 步：尊重 `prefers-reduced-motion`

```bash
cat > reduced.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>降级</title>
<style>
  body{font-family:system-ui;background:#0f1115;color:#e6e8ee;padding:24px}
  .card{background:#1b1f27;border:1px solid #2a2f3a;border-radius:10px;padding:16px;max-width:420px;
        transition:transform .3s ease, box-shadow .3s ease}
  .card:hover{transform:translateY(-4px);box-shadow:0 12px 24px #0006}

  /* 关键：系统开启"减少动态效果"时全部关掉 */
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after {
      animation-duration: .001ms !important;
      animation-iteration-count: 1 !important;
      transition-duration: .001ms !important;
      scroll-behavior: auto !important;
    }
    .card:hover{transform:none}
  }
</style>
</head>
<body>
  <h1>减少动态效果</h1>
  <div class="card">鼠标悬停我会轻微上浮（除非系统开了减少动效）</div>
  <p style="color:#9aa4b2">验证：DevTools → Rendering → Emulate CSS media feature prefers-reduced-motion: reduce</p>
</body>
</html>
EOF
curl -s -o /dev/null -w 'reduced=%{http_code}\n' http://127.0.0.1:8007/reduced.html
# 预期：reduced=200；模拟开启后悬停不再上浮
```

### 第 2 步：用 JS 也判断一次

```bash
cat > motion-api.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>matchMedia 降级</title></head>
<body style="font-family:system-ui;padding:24px">
<p id="out"></p>
<div id="b" style="width:80px;height:80px;background:#ff8a3d;border-radius:12px"></div>
<script>
var reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
document.getElementById('out').textContent = '减少动效=' + reduce.matches;

function run() {
  if (reduce.matches) {
    document.getElementById('b').style.transform = 'translateX(200px)';   // 直接到位
    return;
  }
  document.getElementById('b').animate(
    [{ transform: 'translateX(0)' }, { transform: 'translateX(200px)' }],
    { duration: 600, easing: 'ease-out', fill: 'forwards' }
  );
}
run();
reduce.addEventListener('change', function () { location.reload(); });
</script>
</body>
</html>
EOF
curl -s -o /dev/null -w 'motionApi=%{http_code}\n' http://127.0.0.1:8007/motion-api.html
# 预期：motionApi=200；开启减少动效后改为瞬间到位
```

### 第 3 步：用 Performance 面板判断"到底哪一步贵"

操作步骤：
1. `F12` → Performance → 点录制
2. 点一次抽屉按钮，等动画结束
3. 停止录制 → 看火焰图里的 **Layout / Paint / Composite Layers** 条

| 看到什么 | 结论 |
| --- | --- |
| 每帧都有紫色 Layout | 动了布局属性 |
| 大面积绿色 Paint | 动了绘制属性 |
| 只有 Composite 且很短 | 合格 |
| 长任务（黄色）> 50ms | 主线程被占，动画掉帧 |

```bash
# 低端机模拟：DevTools → Performance 面板齿轮 → CPU: 6x slowdown
echo "在 DevTools 里把 CPU 降到 6 倍，再点抽屉按钮对比两个页面"
# 预期：drawer-bad 明显卡顿，drawer-good 仍接近流畅
```

### 第 4 步：计一次真实帧率

```bash
cat > fps.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>帧率</title>
<style>
  body{font-family:system-ui;background:#0f1115;color:#e6e8ee;padding:24px}
  #fps{font-size:32px;font-variant-numeric:tabular-nums}
  #box{width:100px;height:100px;background:#ff8a3d;border-radius:12px;margin-top:16px}
</style>
</head>
<body>
  <div id="fps">-- fps</div>
  <div id="box"></div>
<script>
var fpsEl = document.getElementById('fps');
var box = document.getElementById('box');
var frames = 0, t0 = performance.now();

(function loop(now) {
  frames++;
  if (now - t0 >= 1000) {
    fpsEl.textContent = frames + ' fps';
    frames = 0;
    t0 = now;
  }
  requestAnimationFrame(loop);
})(performance.now());

box.animate(
  [{ transform: 'translateX(0)' }, { transform: 'translateX(300px)' }],
  { duration: 1000, iterations: Infinity, direction: 'alternate' }
);
</script>
</body>
</html>
EOF
curl -s -o /dev/null -w 'fps=%{http_code}\n' http://127.0.0.1:8007/fps.html
# 预期：fps 稳定在 58–60（无 GPU 的虚拟机可能低，属环境限制）
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 动画卡顿掉帧 | 动了 layout 属性 | Performance 火焰图 |
| 大面积重绘 | 用了 `background`/`box-shadow` 动画 | 改 `opacity`/`transform` |
| 内存持续涨 | 合成层太多 | `will-change` 常驻 |
| 列表重排跳变 | 没做 FLIP | 见 B 节代码 |
| FLIP 动画不生效 | 中间没读布局 | `void el.offsetHeight` |
| 动画无法暂停 | 用 CSS transition | 改 WAAPI |
| 系统减少动效仍动 | 没写 `prefers-reduced-motion` | 加媒体查询 |
| 低端机明显更差 | 没测过降速 | CPU 6x slowdown |

## 六、五个坑

1. **动画动 `top/left/width`**
   现象：每帧 layout，直接掉到 30fps。
   怎么避免：只动 `transform`/`opacity`。

2. **`will-change` 常驻**
   现象：显存暴涨、页面滚动变卡。
   怎么避免：动画前后加/删。

3. **FLIP 中间读布局**
   现象：批量失效、动画抖动。
   怎么避免：先读完再改。

4. **用 `setTimeout` 驱动动画**
   现象：与刷新不同步，抖动。
   怎么避免：`requestAnimationFrame` 或 WAAPI。

5. **忽略 `prefers-reduced-motion`**
   现象：前庭功能敏感用户不适。
   怎么避免：全局媒体查询兜底。

## 七、本章要点与练习

**要点**

- 只动 `transform`/`opacity`，其它属性都会触发 layout/paint；
- 合成层是双刃剑，`will-change` 用完就撤；
- FLIP 让布局变化也能便宜地动画；
- WAAPI 能精确控制播放状态；
- 必须尊重 `prefers-reduced-motion`。

**练习**

1. 用 Rendering 面板对比 `drawer-bad` 与 `drawer-good` 的 paint 闪烁面积。
2. 给 `flip.html` 的条目加"删除"按钮，删除后其它条目平滑补位（FLIP）。
3. 用 WAAPI 把一个进度条从 0 播放到 100%，并支持暂停/继续。
4. 在 `reduced.html` 里模拟 `prefers-reduced-motion: reduce`，验证悬停不再位移。
5. 用 `fps.html` 记录正常与 6 倍 CPU 降速下的帧率差。
