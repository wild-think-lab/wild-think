---
title: 布局底盘：盒模型、flex、grid 与层叠
module: 入门篇
summary: 为什么高度不生效、为什么 z-index 设了没用、为什么 flex 子元素撑不回去，这三个问题的根都在"格式化上下文"。
minutes: 50
---

## 一、先弄懂它是什么

**CSS 布局的底层只有两个概念：盒子的尺寸怎么算，盒子放在哪。**

```
box-sizing: content-box  → width 只算内容
box-sizing: border-box   → width 含 padding + border（工程上统一用这个）
```

```css
*, *::before, *::after { box-sizing: border-box; }
```

### BFC（块级格式化上下文）

**BFC 是一个"内部布局与外部隔离"的区域**，触发条件包括：`overflow` 非 visible、`display: flow-root`、`float`、`position: absolute/fixed`、`display: flex/grid` 的子项等。

**它能解决三个经典问题**：

```
① 外边距折叠（父子 margin 合并）→ 父元素加 `display: flow-root`
② 浮动导致父高度塌陷 → 父元素形成 BFC
③ 文字环绕浮动元素 → 需要环绕的元素形成 BFC
```

### flex 的三条硬规则

```
① 主轴方向由 flex-direction 决定，justify 沿主轴，align 沿交叉轴
② flex: 1 = flex-grow:1 flex-shrink:1 flex-basis:0%（不是 auto！）
③ 子元素默认 min-width:auto，内容不可压缩 → 需要 `min-width: 0` 才能省略号生效
```

**判据**："flex 子项里的长文本把布局撑破" → 加 `min-width: 0` 或 `overflow: hidden`。

### grid 比 flex 更适合什么

| 需求 | 选择 |
| --- | --- |
| 一维排列（一行或一列） | flex |
| 二维对齐（行 + 列同时控制） | grid |
| 卡片瀑布/仪表盘 | grid + `grid-template-areas` |
| 内容驱动、不定数量 | flex + `flex-wrap` |

```css
.layout {
  display: grid;
  grid-template-columns: repeat(12, 1fr);
  gap: 16px;
}
.card { grid-column: span 4; }
```

### 层叠上下文：z-index 为什么不管用

```
只有"定位元素（非 static）或 flex/grid 子项"参与 z-index 比较
一旦父元素形成层叠上下文（transform/opacity<1/filter/will-change 等）
  子元素的 z-index 只在父上下文内比较，无法超过父级
```

**判据**："弹窗被遮住，z-index 提到 99999 也没用" → 祖先有 `transform`/`opacity`，形成了新的层叠上下文。

## 二、动手：三个布局的最小验证

```html
<div class="wrap">
  <div class="sidebar">侧栏</div>
  <div class="main">
    <p class="long">这是一段非常非常长的文本用来测试省略号是否生效以及是否会把布局撑破撑破撑破撑破撑破</p>
  </div>
</div>
```

```css
.wrap { display: flex; gap: 12px; }
.sidebar { width: 180px; flex: none; }
.main { flex: 1; min-width: 0; }          /* 关键：min-width:0 */
.long {
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}

/* 父子 margin 折叠 */
.parent { background: #eee; }
.child { margin-top: 24px; }
/* 修复：.parent { display: flow-root; } */

/* 层叠上下文陷阱 */
.hero { transform: translateZ(0); }        /* 意外形成层叠上下文 */
.modal { position: fixed; z-index: 9999; } /* 仍可能被 hero 之后的元素盖住 */
```

**观察点**：删掉 `min-width: 0` 后，长文本不再省略而是把侧栏挤窄——这就是 flex 默认 `min-width: auto` 的作用。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 设了高度不生效 | 行内元素 / 父容器高度未定 | `display`、父高度 |
| 百分比高度无效 | 父元素高度为 auto | 逐层往上查高度链 |
| flex 子项撑破容器 | `min-width: auto` | 加 `min-width: 0` |
| z-index 无效 | 祖先形成层叠上下文 | 查 `transform/opacity/filter` |
| margin 上下合并 | 同属一个 BFC | `flow-root` / padding |
| grid 项溢出 | `minmax(0, 1fr)` 未用 | 轨道定义 |

## 四、五个坑

1. **不设 `box-sizing: border-box`**：padding 一加宽度就超。
2. **用 `position: absolute` 做整页布局**：响应式全崩。
3. **`height: 100%` 链路没打通**：从 html/body 一路都要有高度。
4. **用 `float` 做栅格**：清浮动、塌陷一堆后遗症。
5. **无脑加 z-index**：数值竞赛，最后没人知道层级关系。

## 五、检查清单

```
[ ] 全局 border-box
[ ] 一维用 flex，二维用 grid
[ ] flex 子项需要压缩时加 `min-width: 0`
[ ] 布局不用 float 与绝对定位硬撑
[ ] 层级用变量管理（--z-modal 等），不写 99999
```
