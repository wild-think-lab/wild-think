---
title: 设计系统：从设计变量到暗色模式
module: 熟练篇
summary: 为什么颜色要抽成变量、断点为什么不该按设备命名、暗色模式到底改哪几层，以及可访问性的硬指标。
minutes: 50
---

## 一、先弄懂它是什么

**设计系统 = 一套"可被代码消费"的设计决策**，核心是把零散的视觉值收敛成有限的集合。

```
Token（值）      --color-accent: #ff8a3d; --space-4: 16px;
语义层（用途）   --text-primary: var(--gray-100);
组件层（消费）   color: var(--text-primary);
```

**分两层的原因**：换主题时只改语义层的指向，组件代码一行不动。这就是暗色模式的实现路径。

```css
:root {
  --gray-100: #edeff3;
  --gray-900: #0f1216;
  --bg: var(--gray-900);
  --text-primary: var(--gray-100);
}

.light {
  --bg: #f7f6f3;
  --text-primary: #1a1c20;
}
```

**判据**："暗色下某些文字看不见" → 组件里写死了 `#333` 这类绝对色值，没用语义 token。

### 断点：按内容命名，不按设备

```
❌ @media (max-width: 768px)   /* "平板"会变，iPhone 尺寸也在变 */
✅ @media (max-width: 60rem)   /* 布局在哪一刻需要变，就写那一刻 */
```

常见三档（内容驱动）：

```css
/* 单列 → 两列：内容挤到一行放不下时 */
@media (min-width: 48rem) { .grid { grid-template-columns: repeat(2, 1fr); } }
/* 两列 → 三列 */
@media (min-width: 72rem) { .grid { grid-template-columns: repeat(3, 1fr); } }
```

### 可访问性的三条硬指标

```
① 正文对比度 ≥ 4.5:1（大字号 ≥ 3:1）
② 可点击区域 ≥ 44×44 px（移动端）
③ 键盘可达：所有交互元素可 Tab 聚焦，有可见的 focus 样式
```

**判据**："用键盘按 Tab 走着走着不知道在哪" → `outline: none` 没配套替代样式。

### 间距与字号的比例尺

```
4px 基准：4 8 12 16 24 32 48 64
字号：12 14 16 20 24 32 40（正文 16 起步）
行高：正文 1.6，标题 1.2~1.3
```

**为什么用比例尺**：随意取值会让页面"看起来乱但说不出哪乱"，收敛成 6~8 档就能对齐。

### 组件的边界

```
Button / Card / Tag / Section   ← 原子
CourseCard / ArticleCard        ← 组合
Page                            ← 页面
```

**判据**：一个组件里出现 3 个以上互不相关的职责 → 该拆。

## 二、动手：一套最小 token 与暗色切换

```css
:root {
  --space-1: 4px; --space-2: 8px; --space-3: 12px; --space-4: 16px;
  --space-6: 24px; --space-8: 32px;

  --radius-sm: 6px; --radius-md: 10px; --radius-lg: 16px;
  --dur: 180ms; --ease: cubic-bezier(.2,.7,.2,1);

  --bg: #0f1216; --surface: #14171c; --line: rgba(255,255,255,.1);
  --text: #edeff3; --text-dim: #9aa1ab; --accent: #ff8a3d;
}
.light {
  --bg: #f7f6f3; --surface: #fff; --line: rgba(0,0,0,.1);
  --text: #1a1c20; --text-dim: #5b6470;
}

.btn {
  padding: var(--space-3) var(--space-4);
  border-radius: var(--radius-md);
  background: var(--accent); color: #fff;
  transition: transform var(--dur) var(--ease);
}
.btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.btn:hover { transform: translateY(-1px); }
```

```js
// 主题切换：把状态写在 <html class="light">
const root = document.documentElement;
const saved = localStorage.getItem('theme');
if (saved === 'light') root.classList.add('light');

document.getElementById('toggle').addEventListener('click', () => {
  root.classList.toggle('light');
  localStorage.setItem('theme', root.classList.contains('light') ? 'light' : 'dark');
});
```

**观察点**：只在 `:root`/`.light` 两处改颜色，组件代码零改动；`focus-visible` 保住键盘可达性；`transition` 只做在合成属性上（`transform`/`opacity`）。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 换主题部分元素不变 | 硬编码色值 | 搜 `#` 与 `rgb(` |
| 暗色下文字发灰 | 用同一套 opacity | 对比度实测 |
| 移动端点击误触 | 点击区太小 | 44px 规则 |
| 页面"乱但说不出哪乱" | 间距没有比例尺 | 收敛到 6~8 档 |
| 动画卡 | 动了 `width/height/filter` | 改用 transform |
| 断点混乱 | 按设备命名 + 数量太多 | 按内容重排 |

## 四、五个坑

1. **token 只做一层**：`--blue-500` 直接用在组件里，主题一换全失效。
2. **`outline: none` 不留替代**：键盘用户完全失去焦点反馈。
3. **暗色只是"反色"**：文字纯白刺眼、纯黑发闷，要有层级差。
4. **断点写死 5 六个**：维护成本高，布局跳变难查。
5. **组件里写死字号**：整体调整时无法统一缩放。

## 五、检查清单

```
[ ] 颜色/间距/圆角/时长全部 token 化
[ ] 语义层与值层分离，主题切换只改语义层
[ ] 对比度 ≥ 4.5:1，交互区 ≥ 44px
[ ] `:focus-visible` 有可见样式
[ ] 断点 ≤ 3~4 个，按内容命名
[ ] 动画只用 transform / opacity
```
