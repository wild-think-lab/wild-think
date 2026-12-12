---
title: 设计系统：从设计变量到暗色模式（手把手）
module: 基础篇
summary: 从"改一个主色要翻十几个文件"讲起，先讲清 token 的三层结构（原始值/语义/组件）与主题切换的原理，再动手用 CSS 变量搭一套配色与间距、做一个深浅双主题切换（含 localStorage 记忆）、写按钮/输入框/卡片三个基础组件，最后加焦点样式与对比度自检。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：只需要浏览器 + 静态服务器，`python3 -m http.server 8000` 即可；**不需要 Node、npm、Tailwind**。若你想用 `sass`（可选），Rocky `dnf install sassc`，Ubuntu `apt install sassc`——但本章全程原生 CSS 变量，装了也用不上。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 浏览器 | 支持 CSS 变量（2017 后都支持） |
| 静态服务器 | `python3 -m http.server` |
| 对比度工具 | 浏览器 DevTools 或在线计算 |

```bash
mkdir -p ~/fe-lab/ds && cd ~/fe-lab/ds
python3 -m http.server 8001 &
sleep 1
curl -s -o /dev/null -w 'server=%{http_code}\n' http://127.0.0.1:8001/
# 预期：server=404（目录空）
```

## 一、先弄懂：token 三层与主题切换

### 三层 token

| 层 | 例子 | 谁用 |
| --- | --- | --- |
| 原始值（primitive） | `--orange-500: #ff8a3d` | 只被语义层引用 |
| 语义（semantic） | `--color-accent: var(--orange-500)` | 组件用 |
| 组件（component） | `--btn-bg: var(--color-accent)` | 只在该组件内 |

**为什么分层**：换品牌色只改语义层指向；暗色模式只改语义层取值，组件一行不动。

### 主题切换的三种做法

| 做法 | 原理 | 优点 | 缺点 |
| --- | --- | --- | --- |
| `html.dark` 类 | 类选择器覆盖变量 | 简单、可控 | 需 JS 改类 |
| `[data-theme]` 属性 | 属性选择器 | 语义清晰 | 同上 |
| `@media (prefers-color-scheme)` | 系统偏好 | 零 JS | 用户无法手动切 |

**生产常见组合**：默认跟随系统，用户手动切换后写 `data-theme` 覆盖。

### 变量的作用域

```css
:root { --color-bg: #fff; }          /* 全局 */
.card { --color-bg: #f5f5f5; }       /* 只在 .card 内覆盖 */
```

**变量会继承**：子元素拿不到父级已覆盖的值以外的东西，但能拿到父级的值。

## 二、动手 A：搭一套 token

### 第 1 步：原始值 + 语义层

```bash
cat > tokens.css <<'EOF'
:root {
  /* ① 原始值：调色板与刻度，只在这里出现具体数值 */
  --orange-400: #ffa766;
  --orange-500: #ff8a3d;
  --orange-600: #e9762c;
  --gray-50:  #f7f8fa;
  --gray-100: #eceef2;
  --gray-300: #c7cdd8;
  --gray-600: #5b6472;
  --gray-800: #232833;
  --gray-900: #14171d;
  --gray-950: #0f1115;

  --space-1: 4px;
  --space-2: 8px;
  --space-3: 12px;
  --space-4: 16px;
  --space-6: 24px;
  --space-8: 32px;

  --radius-sm: 6px;
  --radius-md: 10px;
  --radius-lg: 16px;

  --font-sans: system-ui, -apple-system, "Segoe UI", "Noto Sans SC", sans-serif;
  --text-sm: 13px;
  --text-base: 15px;
  --text-lg: 18px;
  --text-xl: 24px;

  /* ② 语义层：组件只认这些名字 */
  --color-bg: var(--gray-50);
  --color-surface: #ffffff;
  --color-border: var(--gray-300);
  --color-text: var(--gray-900);
  --color-text-muted: var(--gray-600);
  --color-accent: var(--orange-500);
  --color-accent-hover: var(--orange-600);
  --color-focus: var(--orange-400);
}

/* ③ 暗色主题：只改语义层 */
[data-theme="dark"] {
  --color-bg: var(--gray-950);
  --color-surface: var(--gray-900);
  --color-border: var(--gray-800);
  --color-text: var(--gray-50);
  --color-text-muted: var(--gray-300);
  --color-accent: var(--orange-500);
  --color-accent-hover: var(--orange-400);
}

/* 跟随系统（用户未手动选择时生效） */
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --color-bg: var(--gray-950);
    --color-surface: var(--gray-900);
    --color-border: var(--gray-800);
    --color-text: var(--gray-50);
    --color-text-muted: var(--gray-300);
  }
}
EOF
wc -l tokens.css
# 预期：约 60 行
```

### 第 2 步：验证变量能取到

```bash
cat > check.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<link rel="stylesheet" href="tokens.css">
<style>
  body { background: var(--color-bg); color: var(--color-text); font-family: var(--font-sans); padding: var(--space-8); }
  .box { background: var(--color-surface); border: 1px solid var(--color-border); border-radius: var(--radius-md); padding: var(--space-6); }
  .swatch { display: flex; gap: var(--space-2); margin-top: var(--space-4); }
  .swatch span { width: 48px; height: 48px; border-radius: var(--radius-sm); display: grid; place-items: center; font-size: 11px; }
</style>
</head>
<body>
  <div class="box">
    <h1>token 自检</h1>
    <p style="color: var(--color-text-muted)">这段文字用 muted 色</p>
    <div class="swatch">
      <span style="background: var(--gray-100); color:#000">100</span>
      <span style="background: var(--gray-600); color:#fff">600</span>
      <span style="background: var(--gray-900); color:#fff">900</span>
      <span style="background: var(--orange-500); color:#000">accent</span>
    </div>
  </div>
</body>
</html>
EOF
curl -s -o /dev/null -w 'check=%{http_code}\n' http://127.0.0.1:8001/check.html
# 预期：check=200；浏览器里能看到四个色块
```

## 三、动手 B：主题切换 + 记忆

### 第 1 步：三个基础组件

```bash
cat > components.css <<'EOF'
*, *::before, *::after { box-sizing: border-box; margin: 0; }
body { background: var(--color-bg); color: var(--color-text); font-family: var(--font-sans); transition: background .2s, color .2s; }

.btn {
  --btn-bg: var(--color-accent);
  --btn-fg: #14171d;
  display: inline-flex; align-items: center; gap: var(--space-2);
  padding: var(--space-2) var(--space-4);
  background: var(--btn-bg); color: var(--btn-fg);
  border: 1px solid transparent; border-radius: var(--radius-sm);
  font-size: var(--text-base); cursor: pointer;
  transition: background .15s, transform .05s;
}
.btn:hover { --btn-bg: var(--color-accent-hover); }
.btn:active { transform: translateY(1px); }
.btn:focus-visible { outline: 2px solid var(--color-focus); outline-offset: 2px; }
.btn--ghost {
  --btn-bg: transparent; --btn-fg: var(--color-text);
  border-color: var(--color-border);
}
.btn--ghost:hover { --btn-bg: var(--gray-800); }

.field { display: flex; flex-direction: column; gap: var(--space-1); }
.field label { font-size: var(--text-sm); color: var(--color-text-muted); }
.field input {
  padding: var(--space-2) var(--space-3);
  background: var(--color-surface); color: var(--color-text);
  border: 1px solid var(--color-border); border-radius: var(--radius-sm);
  font-size: var(--text-base);
}
.field input:focus { outline: 2px solid var(--color-focus); outline-offset: 1px; border-color: var(--color-focus); }

.card {
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  padding: var(--space-6);
}
EOF
echo ok
# 预期：ok
```

### 第 2 步：页面 + 切换脚本

```bash
cat > index.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>设计系统</title>
<link rel="stylesheet" href="tokens.css">
<link rel="stylesheet" href="components.css">
<style>
  .wrap { max-width: min(880px, 92vw); margin-inline: auto; padding: var(--space-8) var(--space-4); }
  .row { display: flex; gap: var(--space-3); flex-wrap: wrap; margin-block: var(--space-4); }
  h1 { font-size: var(--text-xl); margin-bottom: var(--space-2); }
  .muted { color: var(--color-text-muted); font-size: var(--text-sm); }
</style>
</head>
<body>
  <div class="wrap">
    <h1>组件自检</h1>
    <p class="muted">改主题时，组件一行都不用动。</p>

    <div class="row">
      <button class="btn" id="themeBtn">切换主题</button>
      <button class="btn btn--ghost">次要按钮</button>
    </div>

    <div class="row">
      <div class="field" style="flex:1; min-width:220px">
        <label for="name">名字</label>
        <input id="name" placeholder="水冰月">
      </div>
    </div>

    <div class="card" style="margin-top: var(--space-6)">
      <strong>卡片标题</strong>
      <p class="muted">正文用 muted 色，背景用 surface。</p>
    </div>
  </div>

<script>
(function () {
  const KEY = 'ds-theme';
  const root = document.documentElement;
  const btn = document.getElementById('themeBtn');

  function apply(theme) {
    if (theme === 'light' || theme === 'dark') {
      root.setAttribute('data-theme', theme);
    } else {
      root.removeAttribute('data-theme');
    }
    const cur = root.getAttribute('data-theme')
      || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    btn.textContent = cur === 'dark' ? '切到浅色' : '切到深色';
  }

  const saved = localStorage.getItem(KEY);
  apply(saved || '');

  btn.addEventListener('click', function () {
    const cur = root.getAttribute('data-theme')
      || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const next = cur === 'dark' ? 'light' : 'dark';
    localStorage.setItem(KEY, next);
    apply(next);
  });
})();
</script>
</body>
</html>
EOF
curl -s -o /dev/null -w 'index=%{http_code}\n' http://127.0.0.1:8001/index.html
# 预期：index=200
```

**验证步骤**：打开页面 → 点按钮 → 背景与文字颜色整体变化 → 刷新页面 → 主题保持。DevTools 里 `Application → Local Storage` 能看到 `ds-theme`。

### 第 3 步：防闪烁（首屏就定主题）

```bash
python3 - <<'PY'
p = 'index.html'
s = open(p, encoding='utf-8').read()
inject = '''<script>
(function () {
  try {
    var t = localStorage.getItem('ds-theme');
    if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
  } catch (e) {}
})();
</script>
</head>'''
s = s.replace('</head>', inject, 1)
open(p, 'w', encoding='utf-8').write(s)
PY
grep -n "ds-theme" index.html | head -3
# 预期：第一处脚本在 </head> 前（阻塞式，先定主题再渲染）
```

**必须放在 `<head>` 里、样式之前**：否则会先按默认色画一帧再跳变（白闪）。

## 四、动手 C：可访问性与对比度

### 第 1 步：焦点必须可见

```bash
cat > a11y.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<link rel="stylesheet" href="tokens.css">
<link rel="stylesheet" href="components.css">
<style>
  .wrap { padding: var(--space-8); display: grid; gap: var(--space-4); max-width: 520px; }
  .bad-focus:focus { outline: none; }        /* 反例：去掉焦点框 */
</style>
</head>
<body>
  <div class="wrap">
    <button class="btn">好：focus-visible 有橙色描边</button>
    <button class="btn bad-focus">坏：去掉了 outline</button>
    <div class="field">
      <label for="e">邮箱</label>
      <input id="e" placeholder="you@example.com">
    </div>
    <p class="muted">用 Tab 键依次聚焦，观察是否有明显边框。</p>
  </div>
</body>
</html>
EOF
curl -s -o /dev/null -w 'a11y=%{http_code}\n' http://127.0.0.1:8001/a11y.html
# 预期：a11y=200
```

**用 Tab 键走一遍**：第一个按钮有橙框，第二个没有——后者是不可接受的。

### 第 2 步：算一次对比度

```bash
cat > contrast.py <<'PY'
def lum(hex_color):
    h = hex_color.lstrip('#')
    r, g, b = (int(h[i:i+2], 16) / 255 for i in (0, 2, 4))
    def f(c): return c/12.92 if c <= 0.03928 else ((c+0.055)/1.055) ** 2.4
    return 0.2126*f(r) + 0.7152*f(g) + 0.0722*f(b)

def ratio(a, b):
    la, lb = lum(a), lum(b)
    hi, lo = max(la, lb), min(la, lb)
    return (hi + 0.05) / (lo + 0.05)

pairs = [
    ("正文 深色主题", "#f7f8fa", "#0f1115"),
    ("正文 浅色主题", "#14171d", "#f7f8fa"),
    ("muted 浅色",    "#5b6472", "#f7f8fa"),
    ("accent 上黑字", "#14171d", "#ff8a3d"),
    ("muted 深色",    "#c7cdd8", "#0f1115"),
]
for name, fg, bg in pairs:
    r = ratio(fg, bg)
    grade = "AAA" if r >= 7 else ("AA" if r >= 4.5 else ("AA-大字" if r >= 3 else "不达标"))
    print(f"{name:14s} {fg} on {bg} = {r:.2f}  {grade}")
PY
python3 contrast.py
# 预期：正文与 accent 均 ≥ 4.5（AA）；若有低于 4.5 的，说明该组合只能用于大字或需调整
```

| 等级 | 正文对比度 | 大字（≥18pt/14pt粗） |
| --- | --- | --- |
| AA | ≥ 4.5 | ≥ 3.0 |
| AAA | ≥ 7.0 | ≥ 4.5 |

**`opacity` 调文字颜色是常见陷阱**：它会让对比度不可预测，用具体色值代替。

### 第 3 步：间距一致性的自检

```bash
cat > spacing.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<link rel="stylesheet" href="tokens.css">
<style>
  body { background: var(--color-bg); color: var(--color-text); font-family: var(--font-sans); padding: var(--space-8); }
  .demo { display: grid; gap: var(--space-2); }
  .bar { background: var(--color-accent); height: 12px; border-radius: 3px; }
</style>
</head>
<body>
  <div class="demo">
    <div class="bar" style="width: var(--space-1)"></div>
    <div class="bar" style="width: var(--space-2)"></div>
    <div class="bar" style="width: var(--space-3)"></div>
    <div class="bar" style="width: var(--space-4)"></div>
    <div class="bar" style="width: var(--space-6)"></div>
    <div class="bar" style="width: var(--space-8)"></div>
  </div>
</body>
</html>
EOF
curl -s -o /dev/null -w 'spacing=%{http_code}\n' http://127.0.0.1:8001/spacing.html
# 预期：spacing=200；六条长度递增的条
```

**只用 4/8/12/16/24/32 这几档**：随意出现 `13px`、`27px` 就是设计系统失守的开始。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 换主题颜色不变 | 组件写了硬编码色值 | 全项目搜 `#` |
| 刷新后主题丢失 | 没写 localStorage 或没读 | `Application` 面板 |
| 首屏白闪 | 主题脚本在 `body` 后 | 移到 `<head>` |
| 暗色下文字看不清 | 语义层没覆盖 | `[data-theme=dark]` 里补 |
| 系统深色但站内浅色 | `:root:not([data-theme])` 写错 | 检查选择器 |
| 焦点看不见 | `outline:none` | 用 `:focus-visible` |
| 间距杂乱 | 不用 token 写死 px | 换 `var(--space-*)` |

## 六、五个坑

1. **组件里写死颜色**
   现象：切主题一半不变。
   怎么避免：组件只用语义变量。

2. **主题脚本放 `<body>` 末尾**
   现象：首屏白闪。
   怎么避免：`<head>` 内阻塞执行。

3. **只做 `@media` 不做手动切换**
   现象：用户想切切不了。
   怎么避免：`data-theme` + 存储。

4. **`outline: none` 去焦点框**
   现象：键盘用户无法导航。
   怎么避免：`focus-visible` + 可见描边。

5. **`opacity: .6` 调文字**
   现象：背景一变对比度就崩。
   怎么避免：用专门的 muted 色值。

## 七、本章要点与练习

**要点**

- token 三层：原始值 → 语义 → 组件，切换只动语义层；
- 主题用 `data-theme` + 存储，脚本放 `<head>` 防闪烁；
- 焦点样式用 `:focus-visible`，绝不去掉；
- 对比度正文 ≥ 4.5，大字 ≥ 3；
- 间距只用刻度值。

**练习**

1. 打开 `check.html`，用 DevTools 改 `--color-accent` 观察全站变化。
2. 切换主题后刷新，确认 `localStorage` 记住选择。
3. 删掉 `<head>` 里的主题脚本，观察白闪现象。
4. 用 `contrast.py` 检查你自选的三个配色，标出不达标的。
5. 把 `13px/27px` 这类"魔数"全部换成 token，列出替换前后行数。
