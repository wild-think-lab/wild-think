---
title: 前端性能：首屏、Core Web Vitals 与真实测量
module: 进阶篇
summary: LCP/CLS/INP 各管什么、为什么"体积小"还是慢、缓存该分几层，以及用 Lighthouse 正确读数的姿势。
minutes: 55
---

## 一、先弄懂它是什么

**性能不是一个数字，是用户感知的三段：多久看到东西、过程中是否抖、操作是否跟手。**

| 指标 | 回答的问题 | 合格线 |
| --- | --- | --- |
| LCP（最大内容绘制） | 主要内容什么时候可见 | ≤ 2.5s |
| CLS（累积布局偏移） | 内容是否跳动 | ≤ 0.1 |
| INP（交互到下次绘制） | 点击后多久有反馈 | ≤ 200ms |
| TTFB | 服务器首字节 | ≤ 0.8s |
| FCP | 首次绘制 | ≤ 1.8s |

**关键认知**：这些大多是**现场数据（field data）**，实验室测（Lighthouse）只能近似，真实结论要来自真实用户监控（RUM）。

### 首屏慢的四种原因，对应四种手段

```
① 服务器慢（TTFB 高）      → 缓存、CDN、静态化
② 资源多/大（下载慢）       → 压缩、拆分、懒加载、字体子集
③ 阻塞渲染（JS/CSS 在前）   → defer/async、关键 CSS 内联
④ 主线程忙（渲染慢）        → 减少 DOM、拆长任务、避免布局抖动
```

**判据**：Lighthouse 里 "Reduce unused JavaScript / Eliminate render-blocking resources" 出现 → 是 ③；"TTFB" 标红 → 是 ①。

### 缓存分四层，别只看一层

```
① 浏览器缓存  Cache-Control + ETag（hash 文件名 → 长缓存）
② CDN 缓存    边缘节点命中率
③ 应用层缓存  接口/页面片段
④ 数据层缓存  数据库/查询缓存
```

**规则**：`index.html` 不缓存或短缓存（`no-cache`），带 hash 的资源 `max-age=31536000, immutable`。

### 图片与字体：两个最常见的体积黑洞

```
图片：优先 WebP/AVIF，按容器尺寸设 srcset，非首屏 loading="lazy"
字体：woff2 + font-display: swap + 子集化（中文尤其重要，全量中文字体可达数 MB）
```

**中文关键**：`unicode-range` 分片或子集化，否则一个字体文件就能把首屏拖死。

### 长任务与 INP

```
主线程单次任务 > 50ms 即"长任务"
解法：requestIdleCallback 分片、Web Worker 搬计算、减少同步布局
```

## 二、动手：测量与优化对照

```bash
npx lighthouse http://localhost:3000 --only-categories=performance --output=json --output-path=lh.json
node -e "const r=require('./lh.json');console.log(r.audits['largest-contentful-paint'].displayValue, r.audits['cumulative-layout-shift'].displayValue)"
```

```html
<!-- 关键资源优先级 -->
<link rel="preload" as="font" href="/fonts/x.woff2" type="font/woff2" crossorigin>
<link rel="preconnect" href="https://cdn.example.com">
<script src="/app.js" defer></script>          <!-- 不阻塞解析，按序执行 -->
<img src="/hero.webp" width="1200" height="600" fetchpriority="high" alt="">
<img src="/thumb.webp" loading="lazy" width="320" height="180" alt="">
```

**观察点**：给图片写 `width/height` 能直接消掉 CLS；`preconnect` 让 TLS 握手提前；`defer` 让脚本不阻塞 HTML 解析。

再看分片：

```js
function chunkedWork(items, fn) {
  let i = 0;
  function next() {
    const end = Math.min(i + 50, items.length);   // 每次 50 条
    for (; i < end; i++) fn(items[i]);
    if (i < items.length) setTimeout(next, 0);    // 让出主线程
  }
  next();
}
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| LCP 差但资源不大 | 首屏图未预加载/优先级低 | `fetchpriority`、Network 瀑布 |
| 页面加载时跳动 | 图片/广告位无占位尺寸 | CLS 来源列表 |
| 点击卡住 | 主线程长任务 | Performance 火焰图 |
| TTFB 高 | 服务器/无 CDN | 首字节时间、区域 |
| 字体闪一下才显示 | 未 `swap` / 字体过大 | `font-display`、体积 |
| 二次访问也不快 | 未配缓存头 | `Cache-Control` |

## 四、五个坑

1. **只追 Lighthouse 分数**：实验室条件与真实网络差很远。
2. **全站 `loading="lazy"`**：首屏图也懒加载，LCP 反而更差。
3. **`async` 用在有依赖的脚本上**：执行顺序不可控。
4. **把首屏数据也懒加载**：多一次往返，FCP 更差。
5. **大列表一次性渲染**：虚拟滚动或分片，否则 INP 崩。

## 五、检查清单

```
[ ] 先看现场数据（RUM），再看实验室数据
[ ] index.html 短缓存，hash 资源长缓存
[ ] 首屏图预加载 + 明确尺寸，其余懒加载
[ ] 字体子集化 + `swap`
[ ] 长任务分片或搬到 Worker
[ ] 每次改动用同环境重测，留对比数据
```
