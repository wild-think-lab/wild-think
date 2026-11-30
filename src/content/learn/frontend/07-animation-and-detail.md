---
title: 动画与交互细节：合成层、FLIP 与降级
module: 进阶篇
summary: 讲清渲染三阶段与便宜属性边界、will-change 的层代价、FLIP 量首末帧思路与减弱动效降级。
minutes: 50
---

## 一、先弄懂它是什么

**动画便宜与否，不看"动得酷不酷"，而看每一帧要不要重算布局与重绘像素。**

浏览器每一帧的渲染管线分三段：

```
JS / 样式变更
   → Layout（回流）：计算每个元素的几何位置与尺寸
   → Paint（绘制）：把像素画到各层
   → Composite（合成）：把各层拼合上屏
```

改动几何属性会从头触发 Layout 与 Paint；只动 `transform` 与 `opacity` 时，浏览器可以跳过 Layout 与 Paint，直接在合成阶段完成变化，这是最便宜的动画路径。

### 哪些属性便宜，哪些贵

| 属性 | 触发阶段 | 适用动画 |
| --- | --- | --- |
| `transform` | 仅 Composite | 位移、缩放、旋转 |
| `opacity` | 仅 Composite | 淡入淡出 |
| `width` / `height` / `top` / `left` | Layout + Paint | 避免在动画中持续改动 |
| `margin` / `padding` | Layout + Paint | 避免在动画中持续改动 |
| `background-color` | Paint | 高频切换不适合做动画 |

**判据**：一段位移动画在性能面板里反复出现紫色 Layout 帧，基本就是在动画几何属性；把位移改到 `transform` 上，Layout 帧应明显减少。

### 合成层与 will-change 的代价

```
提升合成层：元素独立持有一张纹理，动画可脱离主线程绘制
代价一：显存占用，每个层纹理都要驻留内存
代价二：层爆炸，同时存在大量层会压垮内存与合成开销
代价三：提升并不保证稳定，失效后仍回退到 Paint
```

**边界**：`will-change` 是给浏览器的预告，不是"永远开启"。只对即将进入动画的元素临时加上，动画结束后移除；给整页、整组列表元素统一加 `will-change`，等于把预告变成常驻开销。

### FLIP：先量首末位置，再反推位移

直接在 DOM 更新后让浏览器补间是没有依据的——新位置已经是最终态。FLIP 的思路是先把位置差量出来，再用 `transform` 播这段差量：

```
First  读取元素当前的 boundingClientRect，记首帧位置
Last   DOM 完成重排，再读一次新位置
Invert 用 transform 把元素倒推回首帧位置（肉眼无变化）
Play   下一帧移除反推变换，过渡到新位置，播放位移
```

**判据**：FLIP 只负责把已知位置差变成合成动画；首末帧读取之间不要触发强制同步布局，批量读写分离，否则动画本身会拖慢主线程。

### 人因判据与降级

```
时长：反馈类动画短于入场类动画，跟随手势的动画要跟手
缓动：避免全程匀速带来的机械感，入场与出场可用不同曲线
降级：prefers-reduced-motion 开启时，跳过位移与视差，只保留必要状态变化
```

**状态一致性**：动画进行中再次触发新动作，要从当前位置或当前进度接续，不能从初态重播；动画结束后清理残留的 `transform` 与回调，避免视觉位置与 DOM 状态打架。

## 二、动手：用 FLIP 实现列表重排，并加一条 reduced-motion 降级分支

实验依赖：现代浏览器即可；`matchMedia` 为内置 API，无需装包。

```html
<ul data-list>
  <li data-id="a">条目 A</li>
  <li data-id="b">条目 B</li>
  <li data-id="c">条目 C</li>
  <li data-id="d">条目 D</li>
</ul>
<button id="reorder" type="button">反转列表</button>
```

```js
const list = document.querySelector('[data-list]')

function fliplize(container, mutate) {
  const first = new Map()
  container.querySelectorAll('[data-id]').forEach((el) => {
    first.set(el.dataset.id, el.getBoundingClientRect())
  })

  mutate()

  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches

  container.querySelectorAll('[data-id]').forEach((el) => {
    const prev = first.get(el.dataset.id)
    if (!prev) return
    const next = el.getBoundingClientRect()
    const dx = prev.left - next.left
    const dy = prev.top - next.top
    if (reduce || (dx === 0 && dy === 0)) return

    el.style.transform = `translate(${dx}px, ${dy}px)`
    el.style.transition = 'none'
    requestAnimationFrame(() => {
      el.style.transition = 'transform 200ms ease'
      el.style.transform = ''
    })
  })
}

function reorder() {
  fliplize(list, () => {
    Array.from(list.children).reverse().forEach((el) => list.appendChild(el))
  })
}

document.querySelector('#reorder').addEventListener('click', reorder)
```

在浏览器里打开页面，连点两次按钮观察效果；再在系统辅助功能里开启"减弱动态效果"后重跑同一段。

**观察点**：普通模式下条目从旧位置滑动到新位置，动画只作用在 `transform` 上；开启减弱动效后分支直接 `return`，列表一次性跳变，没有位移过渡；位置未变的条目 `dx`、`dy` 都为 0，不启动动画。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 动画掉帧、卡顿明显 | 动画了几何属性 | 性能面板的 Layout/Paint 帧 |
| 页面内存占用持续升高 | `will-change` 铺得太满 | 常驻合成层数量、层纹理 |
| 列表重排完全没有动画 | 没量首帧位置 | FLIP 的 First 阶段是否先读旧位置 |
| 动画中途再点击，元素跳回起点 | 未从当前值接续 | 是否残留旧 transform、进度是否保存 |
| 减弱动效用户仍看到大幅位移 | 未查询媒体偏好 | `prefers-reduced-motion` 分支 |
| 动画结束后元素位置错位 | 残留变换或回调未清理 | 结束回调里复位 transform 与 transition |
| 列表越滚越卡 | 每帧强制同步布局 | 读写是否批量分离、是否读后又写 |

## 四、五个坑

1. **用 `top`/`left` 跑位移动画**：每帧触发回流与重绘，改成 `transform` 才走合成。
2. **给整页元素加 `will-change`**：显存被层纹理吃掉，只对即将动画的元素临时预告。
3. **直接改完 DOM 就指望浏览器补间**：没有首末帧差量，先用 FLIP 把位置差量出来。
4. **忽略 reduced-motion 偏好**：前庭敏感用户被大幅位移晃到，必须提供跳变降级分支。
5. **动画回调残留不清**：结束后残留 `transform` 让视觉与 DOM 状态不一致，复位要写进完成回调。

## 五、检查清单

```text
[ ] 动画只动 transform 与 opacity，不持续修改几何属性
[ ] will-change 只在动画前临时添加，结束后移除
[ ] 布局与列表变动用 FLIP 先量首末帧再反推位移
[ ] 读写分离，避免动画过程中强制同步布局
[ ] 反馈动画与入场动画分别控制时长与缓动
[ ] 提供 prefers-reduced-motion 跳变降级分支
[ ] 动画打断时从当前状态接续，结束后清理残留变换
```
