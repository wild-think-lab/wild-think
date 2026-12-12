---
title: 布局底盘：盒模型、flex、grid 与层叠（手把手）
module: 基础篇
summary: 从"两个 div 为什么并排不了、padding 把宽度撑爆"讲起，先讲清盒模型的四种宽度口径、flex 的主轴交叉轴、grid 的行列定义，再动手用一个 HTML 文件逐步搭出三栏布局、卡片列表与响应式栅格，每步都有可见结果，最后用层叠与定位修掉"弹窗被遮住"。
minutes: 135
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：本章只需要"一个浏览器 + 一个静态服务器"。服务器三选一——`python3 -m http.server 8000`（任何发行版都有）、`sudo dnf install nginx` / `sudo apt install nginx`（Rocky/Ubuntu），或直接用 `file://` 打开（部分特性受限）。**不要求 Node.js**，也不要一上来装 npm 全家桶。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 浏览器 | Chrome/Edge/Firefox 任一 |
| 静态服务器 | `python3 -m http.server` 即可 |
| 编辑器 | 任意 |

```bash
python3 --version
mkdir -p ~/fe-lab/layout && cd ~/fe-lab/layout
python3 -m http.server 8000 &
sleep 1
curl -s -o /dev/null -w 'server=%{http_code}\n' http://127.0.0.1:8000/
# 预期：Python 版本；server=404（目录空，正常）
```

## 一、先弄懂：盒模型与两套布局

### 盒模型的四种宽度

| 属性 | 含义 |
| --- | --- |
| `content` | 内容区宽度（默认 `width` 指它） |
| `padding` | 内边距（加在 content 外） |
| `border` | 边框 |
| `margin` | 外边距（不占自身尺寸，影响布局间距） |

**默认 `box-sizing: content-box`**：`width:100px; padding:10px` 实际占 120px。**全局改成 `border-box`** 后 `width` 就是总宽。

### flex 的两个轴

| 概念 | 说明 |
| --- | --- |
| 主轴（main axis） | 由 `flex-direction` 决定（row 时水平） |
| 交叉轴（cross axis） | 与主轴垂直 |
| `justify-content` | 主轴对齐 |
| `align-items` | 交叉轴对齐 |

### grid 的行列

```css
.grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);  /* 三等分 */
  gap: 16px;
}
```

**flex 管"一维排列"，grid 管"二维网格"**：卡片列表用 grid 最省事，导航条用 flex 最省事。

## 二、动手 A：从零搭一个三栏布局

### 第 1 步：先写"坏"的浮动态

```bash
cat > index.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>布局实验</title>
<style>
  * { margin: 0; }
  body { font-family: system-ui, sans-serif; background: #0f1115; color: #e6e8ee; }
  .bad-side, .bad-main { float: left; }
  .bad-side { width: 25%; background: #1b1f27; height: 200px; }
  .bad-main { width: 75%; padding: 20px; background: #232833; height: 200px; }
  .bad-footer { clear: both; background: #2a2f3a; padding: 12px; }
</style>
</head>
<body>
  <div class="bad-side">侧栏 25%</div>
  <div class="bad-main">主区 75% + padding 20px</div>
  <div class="bad-footer">页脚</div>
</body>
</html>
EOF
curl -s http://127.0.0.1:8000/index.html | head -3
# 预期：返回 HTML 前几行
```

**问题**：`width:75% + padding:20px` 总宽超 100%，主区被挤到下一行。这就是 `content-box` 的经典坑。

### 第 2 步：一行 CSS 修好（border-box）

```bash
sed -i 's|\* { margin: 0; }|*, *::before, *::after { margin: 0; box-sizing: border-box; }|' index.html
grep -n "box-sizing" index.html
# 预期：*, *::before, *::after { margin: 0; box-sizing: border-box; }
```

**现在 `width:75%` 含 padding**，两栏正好占满一行。

### 第 3 步：换成 flex（推荐做法）

```bash
cat > flex.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>flex 三栏</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; }
  body { font-family: system-ui, sans-serif; background: #0f1115; color: #e6e8ee; min-height: 100vh; display: flex; flex-direction: column; }
  .layout { display: flex; flex: 1; gap: 12px; padding: 12px; }
  .side { flex: 0 0 200px; background: #1b1f27; padding: 12px; border-radius: 8px; }
  .main { flex: 1 1 auto; background: #232833; padding: 12px; border-radius: 8px; min-width: 0; }
  .footer { background: #2a2f3a; padding: 12px; text-align: center; }
  @media (max-width: 720px) {
    .layout { flex-direction: column; }
    .side { flex: 0 0 auto; }
  }
</style>
</head>
<body>
  <div class="layout">
    <aside class="side">侧栏（固定 200px，窄屏变横向）</aside>
    <main class="main">主区（自适应，min-width:0 防内容撑破）</main>
  </div>
  <footer class="footer">页脚</footer>
</body>
</html>
EOF
curl -s -o /dev/null -w 'flex=%{http_code}\n' http://127.0.0.1:8000/flex.html
# 预期：flex=200
```

在浏览器打开 `http://127.0.0.1:8000/flex.html`，把窗口拉窄到 720px 以下，侧栏应变成在上方。

| 写法 | 什么时候用 |
| --- | --- |
| `flex: 0 0 200px` | 固定宽度、不伸缩 |
| `flex: 1 1 auto` | 占满剩余空间 |
| `min-width: 0` | 防止长单词/代码块撑破主区 |

## 三、动手 B：grid 卡片列表

### 第 1 步：自动换行的等宽卡片

```bash
cat > grid.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>grid 卡片</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; }
  body { font-family: system-ui, sans-serif; background: #0f1115; color: #e6e8ee; padding: 24px; }
  h1 { font-size: 20px; margin-bottom: 16px; }
  .cards {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
    gap: 16px;
  }
  .card {
    background: #1b1f27; border: 1px solid #2a2f3a; border-radius: 10px;
    padding: 16px; display: flex; flex-direction: column; gap: 8px;
  }
  .card h2 { font-size: 15px; }
  .card p { font-size: 13px; color: #9aa4b2; flex: 1; }
  .card .tag { align-self: flex-start; font-size: 12px; padding: 2px 8px; border-radius: 999px; background: #ff8a3d22; color: #ff8a3d; }
</style>
</head>
<body>
  <h1>课程卡片（自动换行）</h1>
  <div class="cards">
    <article class="card"><h2>Linux 入门</h2><p>从命令行到服务部署。</p><span class="tag">基础</span></article>
    <article class="card"><h2>Shell 脚本</h2><p>把重复操作写成脚本。</p><span class="tag">基础</span></article>
    <article class="card"><h2>Docker</h2><p>镜像、网络与排障。</p><span class="tag">进阶</span></article>
    <article class="card"><h2>Kubernetes</h2><p>从 Pod 到 Operator。</p><span class="tag">进阶</span></article>
    <article class="card"><h2>可观测性</h2><p>日志、指标、追踪三件套。</p><span class="tag">进阶</span></article>
  </div>
</body>
</html>
EOF
curl -s -o /dev/null -w 'grid=%{http_code}\n' http://127.0.0.1:8000/grid.html
# 预期：grid=200
```

**`auto-fill` vs `auto-fit`**：`auto-fill` 保留空列（卡片不会拉伸），`auto-fit` 会折叠空列（少量卡片时撑满）。列数多时用 `auto-fill` 更稳。

### 第 2 步：固定栅格 + 跨列

```bash
cat > grid2.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>12 栅格</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; }
  body { font-family: system-ui, sans-serif; background: #0f1115; color: #e6e8ee; padding: 24px; }
  .row {
    display: grid;
    grid-template-columns: repeat(12, 1fr);
    gap: 12px;
    margin-bottom: 12px;
  }
  .c3 { grid-column: span 3; }
  .c6 { grid-column: span 6; }
  .c9 { grid-column: span 9; }
  .c12 { grid-column: span 12; }
  .box { background: #1b1f27; border: 1px solid #2a2f3a; border-radius: 8px; padding: 12px; font-size: 13px; }
  @media (max-width: 720px) {
    .c3, .c6, .c9 { grid-column: span 12; }
  }
</style>
</head>
<body>
  <div class="row">
    <div class="box c3">侧栏 3/12</div>
    <div class="box c9">主区 9/12</div>
  </div>
  <div class="row">
    <div class="box c4 c6">半宽 6/12</div>
    <div class="box c6">半宽 6/12</div>
  </div>
  <div class="row">
    <div class="box c12">整行 12/12</div>
  </div>
</body>
</html>
EOF
curl -s -o /dev/null -w 'grid2=%{http_code}\n' http://127.0.0.1:8000/grid2.html
# 预期：grid2=200
```

**12 栅格的好处**：3/9、4/8、6/6、2/10 都能组合，媒体查询里统一改成 `span 12` 就完成移动端适配。

## 四、动手 C：层叠、定位与"弹窗被遮住"

### 第 1 步：复现遮不住

```bash
cat > z.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>层叠</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; }
  body { font-family: system-ui, sans-serif; background: #0f1115; color: #e6e8ee; }
  .header { background: #1b1f27; padding: 16px; position: sticky; top: 0; z-index: 10; }
  .content { padding: 16px; }
  .modal {
    position: fixed; inset: 0; display: grid; place-items: center;
    background: #0008;
    z-index: 5;                  /* 比 header 小 → 被盖住 */
  }
  .modal-card { background: #232833; padding: 24px; border-radius: 12px; width: min(420px, 90vw); }
</style>
</head>
<body>
  <div class="header">顶部栏 z-index:10</div>
  <div class="content">正文内容</div>
  <div class="modal"><div class="modal-card">弹窗 z-index:5（被我遮住了吗？）</div></div>
</body>
</html>
EOF
curl -s -o /dev/null -w 'z=%{http_code}\n' http://127.0.0.1:8000/z.html
# 预期：z=200；浏览器里弹窗被顶部栏压住一角
```

### 第 2 步：用层级规范修好

```bash
sed -i 's|z-index: 10;|z-index: 100;|; s|z-index: 5;.*|z-index: 1000;  /* 弹窗层，高于 header */|' z.html
grep -n "z-index" z.html
# 预期：header 100；modal 1000
```

| 层级 | 建议 z-index 区间 | 用途 |
| --- | --- | --- |
| base | 0 | 普通内容 |
| sticky | 100 | 顶部栏、侧边目录 |
| dropdown | 200 | 下拉菜单 |
| overlay | 900 | 遮罩 |
| modal | 1000 | 弹窗 |
| toast | 1100 | 全局提示 |

**为什么不用 `9999`**：只能打补丁，迟早再有更高的；用区间分层才可维护。

### 第 3 步：`position` 五种值速查

```bash
cat > pos.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; }
  body { font-family: system-ui, sans-serif; background: #0f1115; color: #e6e8ee; padding: 24px; }
  .wrap { position: relative; background: #1b1f27; border: 1px dashed #3a4150; height: 160px; margin-bottom: 16px; }
  .static-box { background: #2a2f3a; padding: 8px; }
  .rel { position: relative; top: 8px; left: 8px; background: #ff8a3d33; padding: 8px; display: inline-block; }
  .abs { position: absolute; right: 8px; bottom: 8px; background: #4ea1ff33; padding: 8px; }
  .fix { position: fixed; right: 16px; bottom: 16px; background: #57d98b33; padding: 8px; border-radius: 8px; }
  .sticky-head { position: sticky; top: 0; background: #232833; padding: 8px; }
</style>
</head>
<body>
  <div class="sticky-head">sticky 吸顶（滚动时贴住）</div>
  <div class="wrap">
    <div class="static-box">static（默认，跟着文档流）</div>
    <div class="rel">relative（相对原位偏移）</div>
    <div class="abs">absolute（相对最近的定位祖先）</div>
  </div>
  <div class="fix">fixed（相对视口）</div>
  <div style="height: 800px"></div>
</body>
</html>
EOF
curl -s -o /dev/null -w 'pos=%{http_code}\n' http://127.0.0.1:8000/pos.html
# 预期：pos=200；四个盒子位置符合注释
```

| 值 | 参照物 | 是否脱离文档流 |
| --- | --- | --- |
| `static` | — | 否 |
| `relative` | 自身原位 | 否（占位保留） |
| `absolute` | 最近的非 static 祖先 | 是 |
| `fixed` | 视口 | 是 |
| `sticky` | 滚动容器 + `top` 阈值 | 否（滚动到阈值后固定） |

### 第 4 步：用 `min()` 做"响应式宽度"，不写多套媒体查询

```bash
cat > resp.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; }
  body { font-family: system-ui, sans-serif; background: #0f1115; color: #e6e8ee; padding: 24px; }
  .panel {
    width: min(720px, 92vw);
    margin-inline: auto;
    background: #1b1f27; border: 1px solid #2a2f3a; border-radius: 12px; padding: 20px;
    font-size: clamp(13px, 1.6vw, 16px);
  }
</style>
</head>
<body>
  <div class="panel">宽度 = min(720px, 92vw)，字号 = clamp(13px, 1.6vw, 16px)。拖窗口看变化。</div>
</body>
</html>
EOF
curl -s -o /dev/null -w 'resp=%{http_code}\n' http://127.0.0.1:8000/resp.html
# 预期：resp=200
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 两栏总宽超 100% 换行 | `content-box` + padding | 加 `box-sizing:border-box` |
| flex 子项被内容撑破 | 缺 `min-width:0` | 在子项上加 |
| grid 卡片宽度不一致 | 用了 `auto-fit` 且数量少 | 换 `auto-fill` |
| 弹窗被顶部栏遮住 | z-index 反了 | 按层级区间 |
| `absolute` 跑到页面角落 | 祖先没有 `position` | 给父加 `relative` |
| `sticky` 不生效 | 父级 `overflow:hidden` | 移除或换容器 |
| 移动端横向滚动 | 定宽元素超出 | 用 `min()`/`max-width:100%` |

## 六、五个坑

1. **不写 `box-sizing: border-box`**
   现象：宽度算不准、到处溢出。
   怎么避免：全局一行。

2. **flex 子项不加 `min-width:0`**
   现象：长单词/`pre` 撑破布局。
   怎么避免：主区一律加。

3. **z-index 随手写 9999**
   现象：后人只能写 99999。
   怎么避免：定义层级区间。

4. **`absolute` 找不到参照**
   现象：定位到页面左上角。
   怎么避免：父级 `relative`。

5. **`@media` 断点到处写**
   现象：样式散乱难维护。
   怎么避免：优先 `min()`/`clamp()`/`auto-fill`，断点只留 1–2 个。

## 七、本章要点与练习

**要点**

- 全局 `border-box`，宽度才算得准；
- flex 一维、grid 二维，各取所长；
- `flex: 0 0 200px` 固定、`flex:1` 自适应、`min-width:0` 防撑破；
- 12 栅格 + 一个断点就能覆盖桌面与移动；
- z-index 用区间分层，别打补丁。

**练习**

1. 跑 `index.html`（`content-box`），把窗口拉窄观察主区换行；再加上 `border-box` 对比。
2. 把 `flex.html` 的侧栏从 200px 改成 25%，说明差别。
3. 用 `grid` 做一个 5 张卡片的列表，比较 `auto-fill` 与 `auto-fit`。
4. 复现 `z.html` 的遮挡，改成层级区间后确认弹窗在最上。
5. 用 `min()` 与 `clamp()` 重写一份自适应宽度面板，不写任何 `@media`。
