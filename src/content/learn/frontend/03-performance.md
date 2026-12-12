---
title: 前端性能：首屏、Core Web Vitals 与真实测量（手把手）
module: 进阶篇
summary: 从"本地打开秒开、上线卡三秒"讲起，先讲清 FCP/LCP/CLS/INP 各自衡量什么、哪些是"实验室数据"哪些是"真实用户数据"，再动手用本地静态页复现慢首屏、用 DevTools 与 Lighthouse 量出来、逐项优化图片/字体/JS/布局偏移，最后用 PerformanceObserver 在页面里自采指标。
minutes: 140
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：本章核心只用浏览器 + `python3 -m http.server`。**Lighthouse 有两条路**：① Chrome DevTools 内置（无需安装，推荐）；② 命令行 `npm i -g lighthouse`（CentOS 7 上 Node 版本老，需先装 Node 18+：`dnf module install nodejs:18` 或 `curl -fsSL https://rpm.nodesource.com/setup_20.x | sudo bash - && sudo dnf install nodejs`；Ubuntu 用 `nodesource` 同法或 `apt install nodejs npm`）。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| Chrome/Edge | 最新 | DevTools + Lighthouse |
| 静态服务器 | python3 | |
| 慢网模拟 | DevTools Network 节流 | 关键 |
| Node（可选） | 18+ | 命令行 Lighthouse |

```bash
mkdir -p ~/fe-lab/perf && cd ~/fe-lab/perf
python3 -m http.server 8002 &
sleep 1
curl -s -o /dev/null -w 'server=%{http_code}\n' http://127.0.0.1:8002/
# 预期：server=404
```

## 一、先弄懂：四个指标与两类数据

### Core Web Vitals

| 指标 | 衡量 | 好 | 需改进 | 差 |
| --- | --- | --- | --- | --- |
| LCP（Largest Contentful Paint） | 最大内容元素出现时间 | ≤2.5s | 2.5–4s | >4s |
| CLS（Cumulative Layout Shift） | 布局偏移累计 | ≤0.1 | 0.1–0.25 | >0.25 |
| INP（Interaction to Next Paint） | 交互到下次绘制 | ≤200ms | 200–500ms | >500ms |
| FCP（First Contentful Paint） | 首次内容绘制（参考） | ≤1.8s | 1.8–3s | >3s |

### 实验室 vs 现场

| 类型 | 来源 | 用途 |
| --- | --- | --- |
| 实验室（Lab） | Lighthouse、DevTools 节流 | 开发期定位问题 |
| 现场（Field） | 真实用户 RUM | 判断真实体验 |

**两者会不一致**：实验室用固定机型与网速，现场有千种设备。**上线后必须看现场数据**。

### 首屏慢的四个常见根因

| 根因 | 表现 | 修法 |
| --- | --- | --- |
| 大图未压缩 | LCP 5s+ | 转 WebP/AVIF + 尺寸匹配 |
| 首屏 JS 阻塞 | FCP 被推后 | 拆包、`defer`、减少同步脚本 |
| 字体闪烁/阻塞 | 文字晚出现或跳变 | `font-display: swap` + 预加载 |
| 无尺寸占位 | CLS 高 | 图片/广告位写死宽高 |

## 二、动手 A：造一个"慢"页面并量出来

### 第 1 步：生成一张大图（模拟未优化图片）

```bash
python3 - <<'PY'
# 生成一张 2000x1400 的 BMP（未压缩，体积很大）——只用标准库
import struct
w, h = 2000, 1400
row = bytes([200, 120, 60] * w)
data = row * h
file_size = 54 + len(data)
header = b'BM' + struct.pack('<IHHI', file_size, 0, 0, 54)
dib = struct.pack('<IiiHHIIiiII', 40, w, h, 1, 24, 0, len(data), 2835, 2835, 0, 0)
open('hero.bmp', 'wb').write(header + dib + data)
PY
ls -lh hero.bmp | awk '{print $5}'
# 预期：约 8MB（这就是"没优化的大图"）
```

### 第 2 步：写一个故意慢的页面

```bash
cat > slow.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>慢页面</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; }
  .hero { width: 100%; display: block; }        /* 没有宽高比 → CLS */
  .banner { background: #ff8a3d; color: #14171d; padding: 12px; }
</style>
</head>
<body>
  <h1>首屏很慢的页面</h1>
  <img class="hero" src="hero.bmp" alt="大图">
  <div id="slot"></div>
  <p>下面这段文字要等脚本跑完才会出现后续内容。</p>
  <script>
    // 同步长任务：阻塞主线程 1.2 秒
    var t = performance.now();
    while (performance.now() - t < 1200) {}
    var d = document.createElement('div');
    d.className = 'banner';
    d.textContent = '这段是脚本插入的横幅（插入后把下方内容顶下去 → CLS）';
    document.getElementById('slot').appendChild(d);
  </script>
  <p>正文第二段。</p>
</body>
</html>
EOF
curl -s -o /dev/null -w 'slow=%{http_code}\n' http://127.0.0.1:8002/slow.html
# 预期：slow=200
```

### 第 3 步：用 DevTools 量

1. 打开 `http://127.0.0.1:8002/slow.html`
2. `F12` → **Network** → 选 `Fast 3G`（或 `Slow 4G`）
3. **Performance** → 点录制 → 刷新 → 停止
4. **Lighthouse** → 勾 `Performance` → `Analyze page load`

```bash
# 命令行版（需 Node 18+；没有就只用 DevTools）
npx --yes lighthouse@11 http://127.0.0.1:8002/slow.html \
  --only-categories=performance --throttling-method=simulate \
  --chrome-flags="--headless=new" --output=json --output-path=/tmp/lh-slow.json 2>&1 | tail -3
python3 - <<'PY'
import json
try:
    d = json.load(open('/tmp/lh-slow.json'))
    for k in ('first-contentful-paint','largest-contentful-paint','cumulative-layout-shift','total-blocking-time'):
        print(k, d['audits'][k]['displayValue'])
    print('score', round(d['categories']['performance']['score'] * 100))
except Exception as e:
    print('无 Lighthouse 结果（用 DevTools 看即可）:', e)
PY
# 预期：LCP 数秒级、CLS > 0.1、TBT 明显偏高
```

## 三、动手 B：逐项优化

### 第 1 步：图片给宽高比 + 压缩 + 懒加载

```bash
# 生成一张小得多的 JPEG 替代品（用 Python 标准库做不到 JPEG，这里用最小 PNG）
python3 - <<'PY'
import zlib, struct
w, h = 1200, 400          # 接近 3:1，与显示区域匹配
rows = b''
for y in range(h):
    rows += b'\x00' + bytes([(x * 255 // w), 160, 90] for x in range(w) for _ in range(1))
def chunk(tag, data):
    c = struct.pack('>I', len(data)) + tag + data
    return c + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff)
png = b'\x89PNG\r\n\x1a\n'
png += chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0))
png += chunk(b'IDAT', zlib.compress(rows, 9))
png += chunk(b'IEND', b'')
open('hero.png', 'wb').write(png)
PY
ls -lh hero.png | awk '{print $5}'
# 预期：几百 KB 以内（相比 8MB 的 BMP）
```

```bash
cat > fast.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>快页面</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; }
  .hero-wrap { aspect-ratio: 3 / 1; background: #eceef2; }   /* 先占位，防 CLS */
  .hero { width: 100%; height: 100%; object-fit: cover; display: block; }
  .banner { background: #ff8a3d; color: #14171d; padding: 12px; }
  .slot { min-height: 44px; }                                /* 预留空间 */
</style>
</head>
<body>
  <h1>优化后的页面</h1>
  <div class="hero-wrap">
    <img class="hero" src="hero.png" alt="首屏图" width="1200" height="400"
         fetchpriority="high" decoding="async">
  </div>
  <div class="slot" id="slot"></div>
  <p>正文第一段（不等脚本）。</p>
  <script>
    // 延迟到浏览器空闲再插入横幅，避免阻塞首屏
    requestIdleCallback(function () {
      var d = document.createElement('div');
      d.className = 'banner';
      d.textContent = '空闲时插入的横幅（已预留空间，不再顶动内容）';
      document.getElementById('slot').appendChild(d);
    });
  </script>
  <p>正文第二段。</p>
</body>
</html>
EOF
curl -s -o /dev/null -w 'fast=%{http_code}\n' http://127.0.0.1:8002/fast.html
# 预期：fast=200
```

**四项关键改动**：`aspect-ratio` 占位、压缩图、`fetchpriority=high`、`requestIdleCallback`。

### 第 2 步：再量一次并对比

```bash
npx --yes lighthouse@11 http://127.0.0.1:8002/fast.html \
  --only-categories=performance --throttling-method=simulate \
  --chrome-flags="--headless=new" --output=json --output-path=/tmp/lh-fast.json 2>&1 | tail -2
python3 - <<'PY'
import json
try:
    for name, path in (('慢页','/tmp/lh-slow.json'), ('快页','/tmp/lh-fast.json')):
        d = json.load(open(path))
        a = d['audits']
        print(name, 'LCP', a['largest-contentful-paint']['displayValue'],
              '| CLS', a['cumulative-layout-shift']['displayValue'],
              '| TBT', a['total-blocking-time']['displayValue'],
              '| score', round(d['categories']['performance']['score']*100))
except Exception as e:
    print('改用 DevTools 手看：', e)
PY
# 预期：快页 LCP 明显下降、CLS 接近 0、TBT 大幅下降
```

### 第 3 步：常见优化对照表

| 问题 | 手段 | 预期收益 |
| --- | --- | --- |
| 图片太大 | WebP/AVIF + `srcset` + 正确尺寸 | LCP −50% 以上 |
| 图片无尺寸 | `width/height` 或 `aspect-ratio` | CLS → 0 |
| 首屏图加载晚 | `<link rel=preload>`、`fetchpriority=high` | LCP 提前 |
| 字体闪烁 | `font-display: swap` + 子集化 | 文字更早可见 |
| JS 阻塞 | `defer`/`async`、代码分割 | TBT 下降 |
| 第三方脚本 | 延迟加载、`loading=lazy` iframe | 主线程空闲 |
| 长任务 | 拆分、`requestIdleCallback`/`scheduler.postTask` | INP 下降 |

## 四、动手 C：在页面里自采指标

### 第 1 步：用 PerformanceObserver 采集

```bash
cat > collect.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>指标自采</title>
<style>
  body { font-family: system-ui, sans-serif; padding: 24px; }
  .hero-wrap { aspect-ratio: 3 / 1; background: #eceef2; } 
  .hero { width: 100%; height: 100%; object-fit: cover; display: block; }
  #out { margin-top: 16px; font-family: ui-monospace, monospace; font-size: 13px; white-space: pre-wrap; }
  #shift { height: 40px; }
</style>
</head>
<body>
  <h1>指标自采</h1>
  <div class="hero-wrap"><img class="hero" src="hero.png" alt="图" width="1200" height="400"></div>
  <div id="shift"></div>
  <button id="btn">点我测 INP</button>
  <div id="out">等待指标…</div>

<script>
(function () {
  var log = [];
  function push(name, value) {
    log.push(name + ' = ' + (typeof value === 'number' ? value.toFixed(1) : value));
    document.getElementById('out').textContent = log.join('\n');
    // 真实项目这里 fetch('/rum', {method:'POST', body: JSON.stringify({name, value})})
  }

  // LCP
  try {
    new PerformanceObserver(function (list) {
      var entries = list.getEntries();
      var last = entries[entries.length - 1];
      push('LCP(ms)', last.startTime);
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch (e) { push('LCP', '不支持'); }

  // CLS
  var cls = 0;
  try {
    new PerformanceObserver(function (list) {
      list.getEntries().forEach(function (e) {
        if (!e.hadRecentInput) cls += e.value;
      });
      push('CLS', cls);
    }).observe({ type: 'layout-shift', buffered: true });
  } catch (e) { push('CLS', '不支持'); }

  // FCP
  try {
    new PerformanceObserver(function (list) {
      list.getEntries().forEach(function (e) { push('FCP(ms)', e.startTime); });
    }).observe({ type: 'paint', buffered: true });
  } catch (e) {}

  // INP（简化：记录最大交互延迟）
  var maxInp = 0;
  try {
    new PerformanceObserver(function (list) {
      list.getEntries().forEach(function (e) {
        // duration 近似交互到下次绘制的耗时
        if (e.duration > maxInp) { maxInp = e.duration; push('INP 近似(ms)', maxInp); }
      });
    }).observe({ type: 'event', buffered: true, durationThreshold: 16 });
  } catch (e) {}

  // 导航耗时
  window.addEventListener('load', function () {
    var nav = performance.getEntriesByType('navigation')[0];
    if (nav) {
      push('TTFB(ms)', nav.responseStart);
      push('DOMContentLoaded(ms)', nav.domContentLoadedEventEnd);
      push('load(ms)', nav.loadEventEnd);
    }
  });

  // 制造一次布局偏移 + 一次慢交互
  document.getElementById('btn').addEventListener('click', function () {
    var d = document.createElement('div');
    d.style.height = '80px';
    d.style.background = '#ff8a3d';
    d.textContent = '插入的块（造成 CLS）';
    document.getElementById('shift').appendChild(d);
    var t = performance.now();
    while (performance.now() - t < 150) {}   // 150ms 长任务 → INP 变差
  });
})();
</script>
</body>
</html>
EOF
curl -s -o /dev/null -w 'collect=%{http_code}\n' http://127.0.0.1:8002/collect.html
# 预期：collect=200
```

**在浏览器里**：打开页面等一会儿 → 看到 FCP/LCP/TTFB 数值；点按钮 → CLS 变大、INP 近似值出现。

### 第 2 步：用 Resource Timing 找"最慢的资源"

```bash
cat > res.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>资源耗时</title></head>
<body>
<h1>资源耗时自采</h1>
<pre id="out">加载中…</pre>
<img src="hero.png" alt="">
<img src="hero.bmp" alt="" style="width:120px">
<script>
window.addEventListener('load', function () {
  var rows = performance.getEntriesByType('resource')
    .map(function (r) {
      return { name: r.name.split('/').pop(), dur: Math.round(r.duration), size: r.transferSize };
    })
    .sort(function (a, b) { return b.dur - a.dur; })
    .slice(0, 8)
    .map(function (r) { return r.name + '  ' + r.dur + 'ms  ' + r.size + 'B'; });
  document.getElementById('out').textContent = rows.join('\n') || '无资源记录';
});
</script>
</body>
</html>
EOF
curl -s -o /dev/null -w 'res=%{http_code}\n' http://127.0.0.1:8002/res.html
# 预期：res=200；页面列出按耗时排序的资源，hero.bmp 明显排前
```

**`transferSize` 为 0** 通常是缓存命中或跨域未带 `Timing-Allow-Origin`。

### 第 3 步：验证"预加载"的收益

```bash
cat > preload.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>预加载</title>
<link rel="preload" as="image" href="hero.png" fetchpriority="high">
<style>
  body { font-family: system-ui; margin: 0; }
  .hero { width: 100%; aspect-ratio: 3/1; object-fit: cover; display: block; background: #eceef2; }
</style>
</head>
<body>
  <img class="hero" src="hero.png" alt="预加载的图">
  <p>这张图在解析到 img 之前就开始下载了。</p>
</body>
</html>
EOF
curl -s -o /dev/null -w 'preload=%{http_code}\n' http://127.0.0.1:8002/preload.html
# 预期：preload=200
```

在 DevTools Network 里看 `hero.png` 的 **Priority** 变成 `High`，且开始时间早于 DOM 解析到 `<img>`。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| LCP 高但 TTFB 正常 | 图片太大/太晚发现 | Resource Timing |
| LCP 高且 TTFB 也高 | 服务端/网络慢 | `curl -w` 测首字节 |
| CLS 高 | 图片/广告无尺寸 | 搜 `<img` 有无宽高 |
| TBT 高 | 长任务 | Performance 火焰图 |
| 实验室好现场差 | 用户设备/网络复杂 | 上 RUM |
| DevTools 快、手机慢 | 没有节流测试 | 用 Fast 3G |
| 字体导致跳动 | `font-display` 默认 | 加 `swap` |

## 六、五个坑

1. **只优化"实验室分数"**
   现象：分数 100，用户还是慢。
   怎么避免：上线接现场数据。

2. **`<img>` 不写宽高**
   现象：CLS 高。
   怎么避免：`width/height` 或 `aspect-ratio`。

3. **首屏图用 `loading="lazy"`**
   现象：LCP 反而更慢。
   怎么避免：首屏图不要 lazy，用 `fetchpriority=high`。

4. **字体不做子集**
   现象：中文字体几 MB。
   怎么避免：子集化 + `swap`。

5. **第三方脚本同步加载**
   现象：TBT 爆表。
   怎么避免：`defer`/`async`/空闲加载。

## 七、本章要点与练习

**要点**

- 四个核心指标：LCP/CLS/INP（+FCP 参考）；
- 实验室定位问题，现场判断真实体验；
- 图片三件套：压缩、正确尺寸、宽高占位；
- 长任务拆分，首屏 JS 不阻塞；
- 指标要自己采（PerformanceObserver + RUM）。

**练习**

1. 用 `slow.html` 与 `fast.html` 各跑一次 Lighthouse，抄下 LCP/CLS/TBT。
2. 把 `hero.bmp`（8MB）与 `hero.png`（几百 KB）分别作为首屏图，比较 LCP。
3. 删掉 `fast.html` 的 `aspect-ratio`，观察 CLS 变化。
4. 用 `collect.html` 采一次真实 LCP 与 CLS，点按钮后看 CLS 增长。
5. 给首屏图加 `preload`，在 Network 面板确认 Priority 与开始时间变化。
