---
title: 前端性能：首屏、Core Web Vitals 与真实测量
module: 进阶篇
summary: LCP/CLS/INP 各管什么、为什么"体积小"还是慢、缓存该分几层，以及用 Lighthouse 正确读数的姿势。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「frontend」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

**性能不是一个数字，是用户感知的三段：多久看到东西、过程中是否抖、操作是否跟手。** 这一章讲 Core Web Vitals 三个指标的测量方法、LCP 常见根因排序与优化优先级；布局盒模型在布局底盘那一章，这里不展开。

| 指标 | 回答的问题 | 合格线 |
| --- | --- | --- |
| LCP（最大内容绘制） | 主要内容什么时候可见 | ≤ 2.5s |
| CLS（累积布局偏移） | 内容是否跳动 | ≤ 0.1 |
| INP（交互到下次绘制） | 点击后多久有反馈 | ≤ 200ms |
| TTFB | 服务器首字节 | ≤ 0.8s |
| FCP | 首次绘制 | ≤ 1.8s |

关键认知：这些大多是**现场数据（field data）**，实验室测（Lighthouse）只能近似，真实结论要来自真实用户监控（RUM）。

### 三种测量口径别混

```
实验室数据：受控网络与机型下 Lighthouse/DevTools 跑一次，适合开发阶段回归
现场数据：真实用户在各自网络/机型上采集，反映真实体验，用于定级
合成对比：固定脚本固定环境多次跑，用于改动前后对照
```

判据：实验室分数好看但现场差，先看网络条件、机型分布与首屏资源优先级，不要只追分数。

### LCP 常见根因排序

按出现频率与影响，从高到低：

```
① 服务器响应慢（TTFB 高）：后端查询或接口阻塞，浏览器拿不到首屏数据
② 首屏图/资源优先级低：大图在瀑布后面，没被提前请求
③ 阻塞渲染：关键 CSS/JS 挡住首屏绘制
④ 资源体积大：未压缩、未分包、字体或图片过大
⑤ 渲染阻塞：主线程忙，布局绘制被推迟
```

判据：先拆 LCP 各阶段时间（TTFB → 资源加载 → 渲染），哪一段占比最大就先优化哪一段，不要全局平均用力。

### 优化优先级表

| 优先级 | 动作 | 解决的指标 | 成本 |
| --- | --- | --- | --- |
| 高 | 首屏图加尺寸与优先级，非首屏懒加载 | LCP / CLS | 低 |
| 高 | 关键 CSS 内联，脚本 defer/async | LCP / FCP | 低 |
| 高 | 图片 WebP/AVIF 与 srcset，字体子集化 | LCP | 中 |
| 中 | TTFB 优化：缓存、CDN、静态化 | LCP / TTFB | 中 |
| 中 | 长任务分片或搬 Worker | INP | 中 |
| 低 | 全站代码拆分与预取 | LCP / INP | 高 |

### 缓存分四层

```
① 浏览器缓存：Cache-Control + ETag，hash 文件名走长缓存
② CDN 缓存：边缘节点命中率
③ 应用层缓存：接口/页面片段
④ 数据层缓存：数据库/查询缓存
```

规则：`index.html` 不缓存或短缓存（`no-cache`），带 hash 的资源 `max-age=31536000, immutable`。

### 长任务与 INP

主线程单次任务超过 50ms 即长任务；解法是 `requestIdleCallback` 分片、Web Worker 搬计算、减少同步布局。点击卡住先看主线程火焰图，确认是长任务还是等待接口。

一套合格的性能理解与一套不合格的，差别在口径分清、根因分段、优先级有数：

- 合格：先看现场数据，LCP 分段定位根因，按优先级排优化，改动前后同环境对比。
- 不合格：只追 Lighthouse 分数，首屏图也懒加载，缓存头配反，长任务不拆，体积小却仍慢。

**底线：现场数据优先；LCP 先分段再优化；首屏资源优先加载；缓存 html 短、hash 资源长；长任务分片；改动同环境复测。**

## 二、动手：测量与优化对照

1. 用 PerformanceObserver 采集三个核心指标并打印：

```js
const perf = {};
new PerformanceObserver((list) => {
  for (const e of list.getEntries()) {
    if (e.entryType === 'largest-contentful-paint') perf.lcp = e.startTime;
    if (e.entryType === 'layout-shift' && !e.hadRecentInput) perf.cls = (perf.cls || 0) + e.value;
    if (e.entryType === 'event') perf.inp = e.processingDuration + e.duration;
  }
  console.log('CWV', perf);
}).observe({ type: 'largest-contentful-paint', buffered: true });
```

```
CWV { lcp: 1842.3, cls: 0.03, inp: 86 }
```

预期：`lcp` 单位毫秒、`cls` 为累计偏移、`inp` 为交互耗时；数值落在合格线内即达标，超线按根因分段定位。

2. 用 Lighthouse 在固定环境跑性能分类，读关键审计项：

```
$ npx lighthouse http://localhost:3000 --only-categories=performance \
  --output=json --output-path=lh.json
$ node -e "const r=require('./lh.json');console.log(r.audits['largest-contentful-paint'].displayValue, r.audits['cumulative-layout-shift'].displayValue)"
1.8 s 0.03
```

预期：输出 LCP 与 CLS 显示值；同环境、同网络条件下多次跑留对比数据，单次实验室结果不下定论。

3. 关键资源优先级与图片尺寸：

```html
<link rel="preconnect" href="https://cdn.example.com">
<link rel="preload" as="font" href="/fonts/x.woff2" type="font/woff2" crossorigin>
<script src="/app.js" defer></script>
<img src="/hero.webp" width="1200" height="600" fetchpriority="high" alt="">
<img src="/thumb.webp" loading="lazy" width="320" height="180" alt="">
```

预期：首屏大图带尺寸与高优先级，非首屏懒加载；给图片写 `width/height` 直接消掉 CLS，`preconnect` 让 TLS 握手提前，`defer` 不阻塞 HTML 解析。

4. 长任务分片让出主线程：

```js
function chunkedWork(items, fn) {
  let i = 0;
  function next() {
    const end = Math.min(i + 50, items.length);
    for (; i < end; i++) fn(items[i]);
    if (i < items.length) setTimeout(next, 0);
  }
  next();
}
```

预期：单次处理不超过 50 条，每轮之间让出主线程；DevTools Performance 里长任务被切短，INP 下降。

**演练要求**：现场数据先于实验室；PerformanceObserver 采得到三项指标；LCP 分段看过根因；首屏图优先、其余懒加载；字体子集化加 swap；长任务分片；改动前后同环境对比。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| LCP 差但资源体积不大 | 首屏图未预加载或优先级低 | fetchpriority 与 Network 瀑布 |
| 页面加载时内容跳动 | 图片/广告位无占位尺寸 | CLS 来源列表与宽高属性 |
| 点击后半天无反馈 | 主线程长任务阻塞 | Performance 火焰图与任务时长 |
| TTFB 偏高 | 后端查询慢或无 CDN | 首字节时间与请求区域 |
| 字体闪一下才显示 | 未 swap 或字体文件过大 | font-display 与字体体积 |
| 二次访问仍然慢 | 缓存响应头未配 | Cache-Control 与文件名 hash |
| 实验室快、现场慢 | 真实网络/机型更弱 | RUM 分网络与机型分布 |
| 滚动长列表卡顿 | 大列表一次性渲染 | 是否虚拟滚动或分片渲染 |

## 四、五个坑

1. **只追 Lighthouse 分数**
   现象：实验室分数高，真实用户仍反馈慢。
   原因：受控网络与机型和真实环境差很远。
   怎么避免：先看 RUM 现场数据，实验室只做开发回归。

2. **全站图片都懒加载**
   现象：首屏主图也被推迟，LCP 反而更差。
   原因：懒加载作用到了首屏关键资源。
   怎么避免：首屏图 `fetchpriority="high"`，仅非首屏 `loading="lazy"`。

3. **有依赖的脚本用 async**
   现象：脚本执行顺序不可控，报错依赖未定义。
   原因：async 下载完即执行，不保证先后。
   怎么避免：有执行顺序要求的脚本用 `defer`，无依赖的才用 async。

4. **首屏数据也走懒加载接口**
   现象：多一次往返，FCP 与 LCP 更差。
   原因：关键数据被推迟到客户端再请求。
   怎么避免：首屏数据随首屏响应下发，非关键数据再异步拉。

5. **大列表一次性全量渲染**
   现象：滚动与点击卡顿，INP 崩。
   原因：单次渲染节点过多，主线程长任务堆积。
   怎么避免：上虚拟滚动或分片渲染，超出视口的节点不建。

## 五、检查清单

```
[ ] 先看现场 RUM 数据，再看实验室数据
[ ] PerformanceObserver 采得到 LCP/CLS/INP
[ ] LCP 分段看过 TTFB/加载/渲染占比
[ ] 入口 html 走短缓存，带 hash 的静态资源长缓存
[ ] 首屏图预加载加明确尺寸，其余懒加载
[ ] 图片走 WebP/AVIF 与 srcset
[ ] 字体子集化并设 font-display: swap
[ ] 长任务分片或搬到 Web Worker
[ ] 优化按高/中/低优先级排序推进
[ ] 改动前后同环境复测并留对比
```
