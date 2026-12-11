---
title: 可访问性与国际化：语义、焦点与复数规则
module: 进阶篇
summary: 语义标签与焦点管理的取舍、对比度与 ARIA 正确边界，以及 i18n 复数日期货币的本地格式化。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「frontend」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

可访问性（a11y）让键盘、读屏器与不同能力的用户都能用页面；国际化（i18n）让同一套界面按语言、地区、复数规则和排版方向正确显示。两者都落在标签语义、焦点顺序、颜色对比与文案组织上，而不是事后加一套补丁。本章讲语义标签与 ARIA 的优先级、焦点管理、对比度门槛、`Intl` 格式化与 RTL 排版。

### 语义标签优先于 ARIA

能用语义化原生标签就别套 div 加 ARIA：`<button>` 自带键盘激活、焦点态与读屏语义，ARIA 只是补原生标签表达不了的部分。优先级是原生语义 > 正确结构 > ARIA 属性；给 div 加 `role="button"` 不会自动带来回车空格激活与焦点态。ARIA 用于描述状态、关联关系与可见性，不重复原生已有的语义。

### 焦点管理与 tabindex

键盘按 Tab 顺序走焦点，顺序要和视觉顺序一致。`tabindex="0"` 进入自然 Tab 序，`tabindex="-1"` 可编程聚焦但不进自然序，正数值会打乱顺序、应避免。弹窗打开时焦点移进对话框，关闭后归还到触发元素；焦点不能落到背景页面，焦点环不要直接 `outline: none` 抹掉。

### 颜色对比度门槛

正文与背景对比度至少 4.5:1，大字至少 3:1；不能只靠颜色传达信息，错误状态要配图标或文字。低对比在弱光、色盲与放大场景下直接导致读不出。检查对比时用实际字号与颜色，不拿浅灰小字凑。

### Intl 三件：日期、数字与复数

`Intl.DateTimeFormat` 按地区格式化日期时间，`Intl.NumberFormat` 处理货币、千分位与单位，`Intl.PluralRules` 判断当前语言的复数类别（one/other 等）。不要自己拼日期字符串或按"加 s"处理复数，不同语言复数规则差别很大。格式化对象按语言与地区构造，文案和数值分离。

### 文案外置与占位符顺序

界面文案抽到字典按语言存放，代码里不硬编码中文句子。带变量的文案用占位符，且占位符顺序要允许不同语言调整语序；不能假设词序和中文一致。复数、性别、单位等变体在字典里按语言的规则组织，而不是在 JS 里拼字符串。

### RTL 与 dir 属性

阿拉伯语、希伯来语等从右向左排版，页面设 `dir="rtl"`，文本对齐、图标方向、表单顺序随之翻转。布局优先用逻辑属性（inline-start/end）而不是写死 left/right；图标与箭头要随方向镜像。同一页面混排时按文本块设置方向。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 语义标签 | button/nav/label 等原生带语义与交互的标签 |
| ARIA | 补充原生标签表达不了的状态、关系与可见性属性 |
| tabindex | 控制元素是否进 Tab 序与编程聚焦 |
| 对比度 | 正文与背景亮度比，正文至少 4.5:1 |
| Intl | 按地区格式化日期、数字与复数的标准 API |
| 文案外置 | 界面句子抽到语言字典，代码不硬编码 |
| RTL | 从右向左排版，用 dir 属性与逻辑属性适配 |

合格可访问与国际化实现和事后补丁的差别在语义优先、焦点闭环、对比达标、文案与格式化分离：

- 合格：原生标签打底，焦点进出弹窗有归还，对比达标，Intl 处理日期数字复数，文案外置并适配 RTL。
- 不合格：div 套 ARIA，焦点丢失，只靠颜色报错，手写日期复数，文案硬编码，布局写死左右。

**底线：原生语义优先于 ARIA；焦点可走键盘、弹窗进出有归还；对比正文 4.5:1；日期数字复数走 Intl；文案外置占位符可调序；RTL 用 dir 与逻辑属性。**

## 二、动手：实现弹窗焦点移动与归还，并写一份带复数规则的 i18n 字典

1. 用语义标签搭一个可聚焦的触发按钮：

原生 button 自带键盘激活与焦点态，不要用 div 模拟。

```html
<button id="open-dialog">打开弹窗</button>
```

```javascript
const btn = document.getElementById('open-dialog');
btn.addEventListener('click', () => openDialog(btn));
```

2. 弹窗打开把焦点移进，关闭归还到触发元素：

焦点不能留在背景，关闭后回到原按钮。

```javascript
function openDialog(trigger) {
  const dlg = document.getElementById('dialog');
  dlg.showModal();              // 原生对话框管理焦点拦截
  dlg.querySelector('input').focus();
  dlg.addEventListener('close', () => trigger.focus());
}
```

`showModal` 自带焦点圈定；自定义对话框要在 Tab 循环内移动焦点，关闭时 `trigger.focus()` 归还。

3. 用 Intl 格式化日期、货币与复数：

不拼字符串，按语言地区交给标准 API。

```javascript
const dt = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' }).format(new Date());
const money = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' }).format(1234.5);
const pr = new Intl.PluralRules('en-US');
const word = pr.select(2) === 'one' ? 'item' : 'items';
// 预期：日期、货币按地区格式化；复数按当前语言类别选择词形
```

4. 写外置文案字典，占位符可调序：

句子按语言存，变量用具名占位符，语序允许外语调整。

```javascript
const dict = {
  'zh-CN': { cart: '购物车有 {count} 件商品' },
  'en-US': { cart: '{count} {items} in cart' }
};
function t(lang, key, vars) {
  return dict[lang][key].replace(/\{(\w+)\}/g, (_, k) => vars[k]);
}
```

RTL 页面在根元素设 `dir="rtl"`，布局用 inline-start/end 逻辑属性，箭头图标按方向镜像。

5. 核对对比度与键盘焦点顺序：

用对比度工具量正文与背景，正文至少 4.5:1；按 Tab 走一遍表单与弹窗，焦点顺序要和视觉顺序一致，焦点环不能被 `outline: none` 抹掉。

```html
<div dir="rtl" lang="ar">
  <label for="name">الاسم</label>
  <input id="name" type="text">
</div>
```

```css
.field { margin-inline-start: 1rem; }  /* 逻辑边距，随 dir 翻转 */
```

状态提示除颜色外补文字或图标；读屏依赖标签、标题层级与按钮文本，不只看视觉样式。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 键盘进不去自定义按钮 | 用 div 模拟，缺 tabindex 与键盘事件 | 换成原生 button，或补 tabindex 与回车空格激活 |
| 弹窗关闭后焦点丢失 | 没把焦点归还到触发元素 | close 时对原触发按钮 focus() |
| 浅灰小字读不清 | 正文对比不足 4.5:1 | 用对比工具核对字号与颜色，加深文字或背景 |
| 英文复数漏掉复数形式 | 手写"加 s"，没用 PluralRules | 按语言用 Intl.PluralRules 选复数类别 |
| 外语语序错乱 | 占位符写死顺序，词序不可调 | 文案用具名占位符，字典允许调整语序 |
| RTL 页面图标与对齐反了 | 布局写死 left/right，未设 dir | 根元素设 dir=rtl，改用逻辑属性并镜像图标 |
| 读屏器念不出按钮含义 | 只加视觉样式，缺可访问名 | 补 label 或 aria-label，优先原生标签文本 |

## 四、五个坑

1. **用 div 加 ARIA 冒充按钮**
   现象：键盘回车空格不触发，读屏语义不全。
   原因：ARIA 不带来原生交互与焦点态。
   怎么避免：优先用原生 button，ARIA 只补原生表达不了的部分。

2. **弹窗打开后焦点留在背景**
   现象：键盘用户操作不到对话框内容。
   原因：打开时没把焦点移进对话框。
   怎么避免：打开聚焦首个控件，Tab 圈定在弹窗内，关闭归还触发元素。

3. **只靠颜色表达错误或状态**
   现象：色盲或弱光用户读不出状态。
   原因：信息仅由颜色区分，无图标文字辅助。
   怎么避免：状态配文字或图标，同时保证对比达标。

4. **手写日期、货币与复数**
   现象：地区格式错误，复数词形不对。
   原因：没走 Intl，自己拼字符串和加 s。
   怎么避免：日期数字用 DateTimeFormat/NumberFormat，复数用 PluralRules。

5. **文案硬编码、布局写死左右**
   现象：换语言要改代码，RTL 排版错乱。
   原因：句子写在组件里，样式用死 left/right。
   怎么避免：文案外置字典占位符调序，布局用逻辑属性，RTL 设 dir。

## 五、检查清单

```text
[ ] 知道原生语义标签优先于 ARIA，ARIA 只补原生表达不了的部分
[ ] 会用 tabindex 管理焦点顺序，避免正数值打乱 Tab 序
[ ] 弹窗打开焦点移进、关闭归还触发元素，焦点不丢背景
[ ] 核对正文对比度至少 4.5:1，状态不只靠颜色传达
[ ] 会用 DateTimeFormat、NumberFormat、PluralRules 做本地格式化
[ ] 文案外置到语言字典，变量用具名占位符且语序可调
[ ] 理解 RTL 用 dir 属性与 inline-start/end 逻辑属性适配
[ ] 图标与箭头在 RTL 下按方向镜像
[ ] 能为自定义控件补可访问名，不靠纯视觉样式
[ ] 在练习目录保留弹窗焦点与 i18n 字典示例
```
