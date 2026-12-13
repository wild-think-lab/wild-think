---
title: 可访问性与国际化：语义、焦点与复数规则（手把手）
module: 工程篇
summary: 从"键盘用户按 Tab 跳不到按钮、屏幕阅读器读不出表单"讲起，先讲清语义化标签、ARIA 的三条铁律与焦点管理，再动手把一堆 div 改成可访问的组件、用键盘走通全流程、加 aria-live 播报、做一套最小 i18n（含复数与日期），最后用浏览器无障碍树与对比度自检。
minutes: 135
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：本章只需浏览器 + `python3 -m http.server`，**不需要 Node**。可选的自动化检测 `pa11y` 需要 Node 18+（CentOS 7 需按上一章 NodeSource 换源），不用也可用 Chrome DevTools 的 Lighthouse/Accessibility 面板替代。中文界面测试不用装语言包，只要在浏览器里切换 `navigator.language` 或页面语言。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 浏览器 | DevTools 的 Accessibility 面板 |
| 静态服务器 | `python3 -m http.server` |
| 屏幕阅读器（可选） | Windows 讲述人 / NVDA |

```bash
mkdir -p ~/fe-lab/a11y && cd ~/fe-lab/a11y
python3 -m http.server 8006 &
sleep 1
curl -s -o /dev/null -w 'server=%{http_code}\n' http://127.0.0.1:8006/
# 预期：server=404（目录空）
```

### 装法与发行版差异（Node 与包管理器）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Node 20 | 先加 NodeSource 源：`curl -fsSL https://rpm.nodesource.com/setup_20.x \| bash -` 再 `yum install -y nodejs` | `dnf module install nodejs:20` | 22.04 自带 Node 12 不够，用 nvm 或 NodeSource：`curl -fsSL https://deb.nodesource.com/setup_20.x \| sudo -E bash - && sudo apt install -y nodejs` | 12 自带 Node 18 可用；要 20 用 NodeSource |
| 装 pnpm | `npm i -g pnpm` | 同左 | 同左 | 同左 |
| 换 npm 源 | `npm config set registry https://registry.npmmirror.com` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 自带 Node 太老且 `dnf module` 不存在，必须走 NodeSource 或 nvm；Ubuntu 22.04 自带 Node 12 装不了 vite 5 / vue 3.4 的新特性，务必升到 18+ 再动手。

## 一、先弄懂：语义、ARIA、焦点

### 语义化优先

| 用这个 | 不要用 |
| --- | --- |
| `<button>` | `<div onclick>` |
| `<a href>` | `<span onclick>` 当链接 |
| `<label for>` | 占位符当标签 |
| `<nav>/<main>/<header>` | 一堆 `div` |
| `<table>`（数据） | `div` 拼表格 |

**原生元素自带键盘行为、焦点、角色**：用 `div` 就全部要自己补，且极易漏。

### ARIA 三条铁律

| 铁律 | 说明 |
| --- | --- |
| 能用原生就不用 ARIA | 原生语义最完整 |
| 加了 `role` 就要补键盘行为 | `role="button"` 必须能 Enter/Space 触发 |
| 不要覆盖错误状态 | 例如给 `disabled` 元素又加 `aria-disabled="true"` 混淆 |

### 焦点管理

| 场景 | 做法 |
| --- | --- |
| 键盘可见焦点 | `:focus-visible` 描边，别用 `outline:none` |
| 打开对话框 | 焦点移入首个可聚焦元素 + 焦点陷阱 |
| 关闭对话框 | 焦点还给触发按钮 |
| 单页路由切换 | 焦点移到页面标题（`tabindex="-1"`） |

### i18n 三个坑

| 坑 | 说明 |
| --- | --- |
| 拼接句子 | `"共 " + n + " 项"` 在别的语言语序不同 |
| 自己算复数 | 英语 2 种、中文 1 种、俄语 3 种、阿拉伯语 6 种 |
| 自己格式化日期/数字 | 用 `Intl.DateTimeFormat` / `Intl.NumberFormat` |

## 二、动手 A：把不可访问的组件改好

### 第 1 步：先看"坏"的版本

```bash
cat > bad.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>坏的写法</title>
<style>body{font-family:system-ui;padding:24px}
.fake-btn{display:inline-block;padding:8px 14px;background:#ff8a3d;color:#14171d;cursor:pointer;user-select:none}
input{border:1px solid #ccc;padding:6px}</style>
</head>
<body>
  <div class="fake-btn" onclick="alert('提交了')">提交</div>
  <div>
    <input placeholder="邮箱">
  </div>
  <div class="fake-btn" onclick="alert('删除')">删除</div>
  <img src="missing.png">
</body>
</html>
EOF
curl -s -o /dev/null -w 'bad=%{http_code}\n' http://127.0.0.1:8006/bad.html
# 预期：bad=200
```

**用键盘 Tab 走一遍**：三个可点元素一个都聚焦不到；输入框没有可读标签；图片没有替代文本。

### 第 2 步：改成原生语义

```bash
cat > good.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>好的写法</title>
<style>
  body{font-family:system-ui;padding:24px;background:#0f1115;color:#e6e8ee}
  button{font:inherit;padding:8px 14px;background:#ff8a3d;color:#14171d;border:0;border-radius:6px;cursor:pointer}
  button:focus-visible{outline:2px solid #ffa766;outline-offset:2px}
  .danger{background:#e5484d;color:#fff}
  label{display:block;margin:16px 0 4px;font-size:14px;color:#9aa4b2}
  input{font:inherit;padding:6px 10px;border:1px solid #2a2f3a;border-radius:6px;background:#1b1f27;color:inherit;width:260px}
  input:focus-visible{outline:2px solid #ffa766;outline-offset:1px}
  .hint{font-size:12px;color:#9aa4b2;margin-top:4px}
  form{margin-top:24px}
</style>
</head>
<body>
  <h1>可访问表单</h1>

  <form id="f" novalidate>
    <label for="email">邮箱<span aria-hidden="true"> *</span></label>
    <input id="email" name="email" type="email" required
           aria-describedby="email-hint" autocomplete="email">
    <p class="hint" id="email-hint">用于接收通知，不会公开。</p>

    <label for="name">名字</label>
    <input id="name" name="name" autocomplete="name">

    <p style="margin-top:16px">
      <button type="submit">提交</button>
      <button type="button" class="danger" id="del">删除</button>
    </p>
  </form>

  <p role="status" id="msg" aria-live="polite" style="margin-top:16px"></p>

  <img src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='80' height='40'%3E%3Crect width='80' height='40' fill='%23ff8a3d'/%3E%3C/svg%3E"
       alt="示例装饰图" width="80" height="40">

<script>
var form = document.getElementById('f');
var msg = document.getElementById('msg');

form.addEventListener('submit', function (e) {
  e.preventDefault();
  var email = document.getElementById('email');
  if (!email.value.includes('@')) {
    msg.textContent = '邮箱格式不正确';
    email.setAttribute('aria-invalid', 'true');
    email.focus();
    return;
  }
  email.removeAttribute('aria-invalid');
  msg.textContent = '已提交：' + email.value;
});

document.getElementById('del').addEventListener('click', function () {
  msg.textContent = '已删除（这只是一次演示）';
});
</script>
</body>
</html>
EOF
curl -s -o /dev/null -w 'good=%{http_code}\n' http://127.0.0.1:8006/good.html
# 预期：good=200
```

**验收动作**：Tab 依次聚焦三个控件 → 回车触发按钮 → 提交空邮箱 → 焦点自动回到邮箱且状态区播报。

### 第 3 步：用 DevTools 无障碍树核对

打开 `good.html` → `F12` → **Elements → Accessibility**（或在 Elements 面板右侧选 Accessibility）：
- `input#email` 的 **Name** 应显示"邮箱 *"（由 `label for` 提供）
- **Description** 显示"用于接收通知，不会公开。"（由 `aria-describedby`）
- 两个 button 的 Role 都是 `button`，Name 分别是"提交"/"删除"

| 检查项 | 期望 |
| --- | --- |
| Name | 非空 |
| Role | 与实际行为一致 |
| 状态 | `aria-invalid` 在出错时为 true |

## 三、动手 B：焦点陷阱与对话框

### 第 1 步：一个可用的模态

```bash
cat > modal.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>模态焦点</title>
<style>
  body{font-family:system-ui;padding:24px;background:#0f1115;color:#e6e8ee}
  button{font:inherit;padding:8px 14px;border-radius:6px;border:0;background:#ff8a3d;color:#14171d;cursor:pointer}
  .backdrop{position:fixed;inset:0;background:#000a;display:none;place-items:center;z-index:1000}
  .backdrop[data-open="true"]{display:grid}
  .dialog{background:#1b1f27;border:1px solid #2a2f3a;border-radius:12px;padding:24px;width:min(420px,90vw)}
  .dialog h2{margin:0 0 12px;font-size:18px}
  .dialog .actions{display:flex;gap:8px;justify-content:flex-end;margin-top:20px}
</style>
</head>
<body>
  <h1>模态演示</h1>
  <button id="open">打开对话框</button>

  <div class="backdrop" id="bd" data-open="false">
    <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="dlg-title" id="dlg">
      <h2 id="dlg-title">确认操作</h2>
      <p>焦点应被限制在对话框内，Esc 可关闭。</p>
      <div class="actions">
        <button id="cancel">取消</button>
        <button id="ok">确定</button>
      </div>
    </div>
  </div>

<script>
var bd = document.getElementById('bd');
var dlg = document.getElementById('dlg');
var openBtn = document.getElementById('open');
var lastFocus = null;

function focusables(root) {
  return Array.prototype.slice.call(
    root.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
  ).filter(function (el) { return !el.disabled && el.offsetParent !== null; });
}

function openDialog() {
  lastFocus = document.activeElement;
  bd.dataset.open = 'true';
  var list = focusables(dlg);
  (list[0] || dlg).focus();
  document.addEventListener('keydown', onKey);
}

function closeDialog() {
  bd.dataset.open = 'false';
  document.removeEventListener('keydown', onKey);
  if (lastFocus) lastFocus.focus();      // 焦点还给触发按钮
}

function onKey(e) {
  if (e.key === 'Escape') { e.preventDefault(); closeDialog(); return; }
  if (e.key !== 'Tab') return;
  var list = focusables(dlg);
  if (!list.length) return;
  var first = list[0], last = list[list.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

openBtn.addEventListener('click', openDialog);
document.getElementById('cancel').addEventListener('click', closeDialog);
document.getElementById('ok').addEventListener('click', function () {
  closeDialog();
  console.log('已确认');
});
</script>
</body>
</html>
EOF
curl -s -o /dev/null -w 'modal=%{http_code}\n' http://127.0.0.1:8006/modal.html
# 预期：modal=200
```

**验收动作**：点"打开对话框"→ 焦点进"取消"→ Tab 只在两个按钮间循环 → Esc 关闭 → 焦点回到"打开对话框"。

**生产项目直接用 `<dialog>` 元素**：原生带焦点约束与 `::backdrop`，代码少一半：

```bash
cat > native-dialog.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>原生 dialog</title></head>
<body>
  <button id="o">打开</button>
  <dialog id="d">
    <h2>原生对话框</h2>
    <p>Esc 自动关闭，焦点自动管理。</p>
    <form method="dialog"><button>关闭</button></form>
  </dialog>
<script>
document.getElementById('o').addEventListener('click', function () {
  document.getElementById('d').showModal();
});
</script>
</body>
</html>
EOF
curl -s -o /dev/null -w 'native=%{http_code}\n' http://127.0.0.1:8006/native-dialog.html
# 预期：native=200
```

## 四、动手 C：最小 i18n（复数与日期）

### 第 1 步：用 `Intl` 处理数字与日期

```bash
cat > intl.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Intl</title></head>
<body>
<pre id="out"></pre>
<script>
var rows = [];
function line(label, v) { rows.push(label + ': ' + v); }

var n = 1234567.891;
['zh-CN', 'en-US', 'de-DE', 'ar-EG'].forEach(function (loc) {
  line(loc + ' 数字', new Intl.NumberFormat(loc).format(n));
  line(loc + ' 货币', new Intl.NumberFormat(loc, { style: 'currency', currency: 'CNY' }).format(n));
  line(loc + ' 相对时间', new Intl.RelativeTimeFormat(loc, { numeric: 'auto' }).format(-2, 'day'));
  line(loc + ' 日期', new Intl.DateTimeFormat(loc, { dateStyle: 'medium', timeStyle: 'short' })
        .format(new Date('2026-12-12T09:30:00Z')));
});

// 复数：中文 1 种，英语 2 种，俄语 3 种，阿拉伯语 6 种
['zh-CN', 'en-US', 'ru-RU', 'ar-EG'].forEach(function (loc) {
  var pr = new Intl.PluralRules(loc);
  var forms = [1, 2, 5, 21].map(function (k) { return k + '→' + pr.select(k); });
  line(loc + ' 复数类别', forms.join(' '));
});

document.getElementById('out').textContent = rows.join('\n');
</script>
</body>
</html>
EOF
curl -s -o /dev/null -w 'intl=%{http_code}\n' http://127.0.0.1:8006/intl.html
# 预期：intl=200；页面列出四种语言的数字/货币/日期/复数类别
```

| API | 用途 | 不要自己写 |
| --- | --- | --- |
| `Intl.NumberFormat` | 千分位、货币、百分比 | 手写 `toFixed` + 逗号 |
| `Intl.DateTimeFormat` | 日期时间格式 | 手拼 `YYYY-MM-DD` |
| `Intl.RelativeTimeFormat` | "2 天前" | 手写三元表达式 |
| `Intl.PluralRules` | 复数类别选择 | `n === 1 ? a : b` |

### 第 2 步：一个能跑的字典 + 插值

```bash
cat > i18n.html <<'EOF'
<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>i18n</title>
<style>body{font-family:system-ui;padding:24px}select,button{font:inherit;padding:6px 10px}</style>
</head>
<body>
  <label for="loc">语言</label>
  <select id="loc">
    <option value="zh-CN">中文</option>
    <option value="en-US">English</option>
    <option value="ru-RU">Русский</option>
  </select>
  <p id="out"></p>
  <p><button id="add">+1 项</button></p>

<script>
var dict = {
  'zh-CN': {
    title: '共 {n} 项',
    greeting: '你好，{name}',
    one: '{n} 项',
    other: '{n} 项'
  },
  'en-US': {
    title: 'You have {n} item(s)',
    greeting: 'Hello, {name}',
    one: '{n} item',
    other: '{n} items'
  },
  'ru-RU': {
    title: 'Всего {n}',
    greeting: 'Привет, {name}',
    one: '{n} предмет',
    few: '{n} предмета',
    many: '{n} предметов'
  }
};

var n = 1;
var locSel = document.getElementById('loc');
var out = document.getElementById('out');

function t(loc, key, vars) {
  var s = (dict[loc] && dict[loc][key]) || key;
  return s.replace(/\{(\w+)\}/g, function (_, k) {
    return vars && k in vars ? String(vars[k]) : '{' + k + '}';
  });
}

function pluralForm(loc, count) {
  var cat = new Intl.PluralRules(loc).select(count);   // one/few/many/other
  var d = dict[loc] || {};
  return d[cat] ? cat : (d.other ? 'other' : 'one');
}

function render() {
  var loc = locSel.value;
  document.documentElement.lang = loc;
  var form = pluralForm(loc, n);
  out.textContent = t(loc, 'title', { n: n }) + ' | ' +
                    t(loc, form, { n: n }) + ' | ' +
                    t(loc, 'greeting', { name: '水冰月' });
}

locSel.addEventListener('change', render);
document.getElementById('add').addEventListener('click', function () { n++; render(); });
render();
</script>
</body>
</html>
EOF
curl -s -o /dev/null -w 'i18n=%{http_code}\n' http://127.0.0.1:8006/i18n.html
# 预期：i18n=200；切换语言与 +1 项时，复数形式按语言变化（俄语会出现 предмет/предмета/предметов）
```

**为什么不拼句子**：`"你" + "好"` 在英语里语序不同；插值模板 + 完整句子才是可翻译的。

### 第 3 步：RTL 与语言属性

```bash
cat > rtl.html <<'EOF'
<!doctype html>
<html lang="ar" dir="rtl">
<head><meta charset="utf-8"><title>RTL</title>
<style>
  body{font-family:system-ui;padding:24px}
  .card{background:#1b1f27;color:#e6e8ee;padding:16px;border-radius:10px;max-width:360px}
  /* 用逻辑属性，自动适配 RTL */
  .card{padding-inline-start:20px;margin-inline-start:0;text-align:start}
  .row{display:flex;gap:8px;justify-content:flex-start}
</style>
</head>
<body>
  <div class="card">
    <p>مرحبا، هذه بطاقة تجريبية.</p>
    <div class="row"><button>حسنًا</button><button>إلغاء</button></div>
  </div>
  <p><a href="rtl.html?x=1">切换示例链接</a></p>
</body>
</html>
EOF
curl -s -o /dev/null -w 'rtl=%{http_code}\n' http://127.0.0.1:8006/rtl.html
# 预期：rtl=200；整体从右往左排，按钮顺序镜像
```

| 物理属性 | 逻辑属性（推荐） |
| --- | --- |
| `margin-left` | `margin-inline-start` |
| `padding-right` | `padding-inline-end` |
| `text-align: left` | `text-align: start` |
| `left: 0` | `inset-inline-start: 0` |

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 键盘 Tab 跳不到 | 用 `div` + onclick | 换 `<button>` |
| 输入框无标签 | 只用 placeholder | 加 `<label for>` |
| 焦点看不见 | `outline:none` | `:focus-visible` |
| 模态开着还能 Tab 出去 | 没焦点陷阱 | 用 `<dialog>` 或手写 |
| 读屏不播报错误 | 没有 `aria-live` | 加 `role=status` |
| 复数在俄语错 | 自己写 `n===1` | `Intl.PluralRules` |
| 日期格式各国不一 | 手拼字符串 | `Intl.DateTimeFormat` |
| RTL 布局错位 | 用了 `margin-left` | 换逻辑属性 |

## 六、五个坑

1. **`<div>` 冒充按钮**
   现象：键盘、读屏全废。
   怎么避免：原生元素优先。

2. **`aria-label` 覆盖可见文本**
   现象：语音控制说不出、读屏与视觉不一致。
   怎么避免：可见文本即名称。

3. **`placeholder` 当标签**
   现象：输入后提示消失，读屏无名称。
   怎么避免：真 `label`。

4. **`outline: none` 全球重置**
   现象：键盘用户迷路。
   怎么避免：只改样式不删焦点。

5. **拼接句子做翻译**
   现象：语序错、无法复用翻译。
   怎么避免：整句模板 + 插值。

## 七、本章要点与练习

**要点**

- 原生语义优先，ARIA 只补缺口且必须配键盘行为；
- 焦点要可见、模态要陷阱、关闭要归还；
- 状态用 `aria-live` 播报，错误用 `aria-invalid`；
- 数字/日期/复数一律 `Intl.*`；
- 布局用逻辑属性，天然支持 RTL。

**练习**

1. 用 Tab 走 `bad.html` 与 `good.html`，记录能聚焦的元素差异。
2. 在 DevTools Accessibility 面板核对 `input#email` 的 Name 与 Description。
3. 给 `modal.html` 加"点击遮罩关闭"，并保证焦点仍正确归还。
4. 用 `Intl.PluralRules` 打印 `zh/en/ru/ar` 在 1/2/5/21 下的类别。
5. 把 `rtl.html` 里的 `margin-left` 全部换成逻辑属性，验证 RTL 下位置正确。
