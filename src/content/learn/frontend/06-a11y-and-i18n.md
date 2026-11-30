---
title: 可访问性与国际化：语义、焦点与复数规则
module: 进阶篇
summary: 语义标签与焦点管理的取舍、对比度与 ARIA 正确边界，以及 i18n 复数日期货币的本地格式化。
minutes: 50
---

## 一、先弄懂它是什么

**可访问性不是"给残障用户做的补丁"，而是让键盘、读屏软件、不同语言的用户都能完成同一件事。**

语义标签同时服务四类消费者：读屏软件读角色与状态、键盘按文档顺序遍历、搜索引擎理解结构、后续维护者一眼看清区块职责。`div` 汤把这四样一起丢掉，再靠手写 ARIA 补回来，成本高且容易漏。

### 语义优先，而不是先堆 ARIA

| 需求 | 原生做法 | div 汤要手工补的东西 | 漏一项的风险 |
| --- | --- | --- | --- |
| 可点控件 | `button` | 角色、`tabindex`、键盘事件 | 鼠标能用、键盘走不通 |
| 导航区块 | `nav` 等地标 | 地标名称与层级 | 读屏器无法跳转区块 |
| 开关状态 | `button` 配 `aria-expanded` | 状态同步到可读属性 | 读屏器念不出开合状态 |
| 数据表头 | `th` 与 `scope` | 单元格与表头关联 | 表格内容无法被朗读 |

**判据**：能选原生标签就不选通用容器；原生标签已经自带角色、可聚焦性与默认键盘行为，自己用 `div` 补角色时，这三样都得重写一遍。

### 焦点管理：tabindex 三档的差别

```
tabindex="-1"  可编程聚焦，不进 Tab 序列（弹窗容器、刚打开要定位的节点）
tabindex="0"   自然可聚焦，进 Tab 序列（非交互元素上补一个焦点入口）
tabindex="正整数" 按数值改变 Tab 顺序，破坏文档流，几乎不要使用
```

**边界**：正整数把焦点顺序从文档流里抽出来，页面一改版就错位；绝大多数场景只有 `-1` 与 `0` 两档够用。

弹窗的焦点生命周期是一条完整链路，不能只做"打开"：

```
打开前：记录触发按钮，留作归还目标
打开时：焦点移入弹窗，优先落到标题或首个可操作控件
停留中：Tab / Shift+Tab 循环被困在弹窗内部（焦点陷阱）
关闭时：Esc 或关闭按钮触发 → 内容卸载 → 焦点归还给原触发元素
```

**判据**：关闭弹窗后焦点"消失"或落到背景页上，说明没有归还触发元素；读屏器还在朗读遮罩下的内容，说明焦点没有进入弹窗。

### 对比度与 role/aria 的正确边界

```
颜色：正文与背景的对比度按当前无障碍标准区分正文与大字号阈值
状态：不只靠颜色传达对错，同时给图标、文字或形状提示
ARIA：表达原生标签没有的状态与关系；原生已有的语义不要覆盖
```

**判据**：`role` 不能改写原生语义——给原生链接再套一个错误角色只会制造冲突；`aria-hidden` 不要把可聚焦元素藏起来，否则键盘焦点会进入一个读屏器看不见的节点。

### i18n：结构外置，格式交给本地格式化 API

文案必须外置成字典，组件里不硬编码字符串。数字、日期、复数不能自己拼，要交给 `Intl` 系列：

| 场景 | API | 不要做的事 |
| --- | --- | --- |
| 复数 | `Intl.PluralRules` | 只判断数量是否等于 1 |
| 日期时间 | `Intl.DateTimeFormat` | 手写 `yyyy/mm/dd` 拼接 |
| 货币数字 | `Intl.NumberFormat` | 手工拼货币符号与千分位 |

**复数边界**：复数类别由语言决定。英语区分 `one`/`other`，中文基本只有 `other`，俄语还有更多类别；按"是不是 1"判断在多语言下必然出错。

**文案膨胀**：德语、英语常比中文长，固定宽度的按钮和单列布局会被挤裂。布局要留弹性，文案长度纳入设计约束，而不是上线后才补样式。

## 二、动手：实现弹窗焦点移动与归还，并写一份带复数规则的 i18n 字典

实验依赖：现代浏览器即可运行；`Intl.PluralRules` 与 `Intl.DateTimeFormat` 为浏览器内置 API，无需装包。

```html
<div id="app">
  <button id="open-dialog" type="button">打开确认弹窗</button>

  <div id="dialog" role="dialog" aria-modal="true" aria-labelledby="dialog-title" hidden>
    <h2 id="dialog-title">确认操作</h2>
    <p>这段内容只在弹窗打开时可操作。</p>
    <button id="cancel" type="button">取消</button>
    <button id="confirm" type="button">确认</button>
  </div>

  <div id="result" aria-live="polite"></div>
</div>
```

```js
const dialog = document.querySelector('#dialog')
const openTrigger = document.querySelector('#open-dialog')
const result = document.querySelector('#result')
let lastTrigger = null

const FOCUSABLE = 'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])'

function trapFocus(event) {
  const nodes = Array.from(dialog.querySelectorAll(FOCUSABLE))
  if (nodes.length === 0) return
  const first = nodes[0]
  const last = nodes[nodes.length - 1]
  if (event.key !== 'Tab') return
  if (event.shiftKey && document.activeElement === first) {
    last.focus()
    event.preventDefault()
  } else if (!event.shiftKey && document.activeElement === last) {
    first.focus()
    event.preventDefault()
  }
}

function onKeydown(event) {
  if (event.key === 'Escape') closeDialog()
  trapFocus(event)
}

function openDialog(trigger) {
  lastTrigger = trigger
  dialog.hidden = false
  dialog.addEventListener('keydown', onKeydown)
  const first = dialog.querySelector(FOCUSABLE)
  ;(first || dialog).focus()
}

function closeDialog() {
  dialog.hidden = true
  dialog.removeEventListener('keydown', onKeydown)
  if (lastTrigger) lastTrigger.focus()
}

openTrigger.addEventListener('click', () => openDialog(openTrigger))
document.querySelector('#cancel').addEventListener('click', closeDialog)
document.querySelector('#confirm').addEventListener('click', () => {
  closeDialog()
  result.textContent = '已确认'
})
```

下面是带复数与日期格式化的字典，`formatCount` 按语言取复数类别，`formatDate` 走 `Intl.DateTimeFormat`：

```js
const dict = {
  zh: {
    item: (n) => `${n} 条记录`,
    empty: '暂无记录',
  },
  en: {
    item: (n) => {
      const rule = new Intl.PluralRules('en').select(n)
      return rule === 'one' ? `${n} item` : `${n} items`
    },
    empty: 'No items',
  },
}

function formatCount(locale, n) {
  return dict[locale].item(n)
}

function formatDate(locale, date) {
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }).format(date)
}

console.log(formatCount('en', 1))
console.log(formatCount('en', 2))
console.log(formatCount('zh', 2))
console.log(formatDate('en', new Date(2026, 0, 1)))
```

在浏览器控制台执行上述字典函数，或把弹窗脚本挂到页面上手动走一遍。

**观察点**：打开弹窗后按 Tab，焦点应在取消、确认之间循环，不会落到遮罩下；按 Esc 关闭后焦点回到"打开确认弹窗"按钮；`formatCount('en', 1)` 输出 `1 item`、`2` 输出 `2 items`，而 `zh` 两种数量同形。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 读屏器念不出"这是按钮" | 用了 `div` 且未补角色 | 控件标签、`role` 与可读状态 |
| 键盘 Tab 进不到某个控件 | 缺 `tabindex` 或用了非交互元素 | 焦点序列、元素可聚焦性 |
| 弹窗关闭后焦点丢到页面外 | 未把焦点归还触发元素 | 是否记录 `lastTrigger` 并 `focus()` |
| 弹窗打开后仍能操作背景内容 | 焦点未被困在弹窗内 | 焦点陷阱循环、遮罩层处理 |
| 对比度检查标红 | 前景背景配色过浅 | 对比度工具、是否只靠颜色表意 |
| 英文显示 `2 item` | 手写 `n === 1` 判复数 | 是否改用 `Intl.PluralRules` |
| 长译文把按钮挤变形 | 宽度写死、布局无弹性 | 按钮与容器的宽度约束 |

## 四、五个坑

1. **`role="button"` 配 `div` 却不接键盘事件**：鼠标点得到，键盘和读屏器走不通，原生 `button` 一行就解决。
2. **弹窗打开后焦点留在背景页**：读屏器继续朗读遮罩内容，必须把焦点移入弹窗并困住。
3. **用正整数 `tabindex` 排 Tab 顺序**：顺序脱离文档流，改版即错位，只用 `-1` 与 `0`。
4. **状态只靠颜色区分**：色弱用户看不出对错，要同时给图标、文字或形状提示。
5. **文案硬编码在组件里**：翻译要改代码，复数与日期还要重写判断，统一外置字典走 `Intl`。

## 五、检查清单

```text
[ ] 优先使用原生标签，地标区块与表头语义齐全
[ ] 所有可点控件键盘可聚焦、可被 Enter 与 Space 激活
[ ] 弹窗打开时移入焦点、停留时困住、关闭后归还触发元素
[ ] 状态不只靠颜色，对比度达到当前无障碍标准
[ ] ARIA 只补原生缺失的状态与关系，不覆盖原生语义
[ ] 文案全部外置，复数、日期、货币走 Intl 格式化
[ ] 布局能容纳更长译文，不写死固定宽度
```
