---
title: 动画与交互细节：合成层、FLIP 与降级
module: 进阶篇
summary: 讲清渲染三阶段与便宜属性边界、will-change 的层代价、FLIP 量首末帧思路与减弱动效降级。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「frontend」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

动画卡顿往往不是动画时长问题，而是触发布局重排或频繁合成。这一章讲渲染三阶段、为什么只动画 `transform`/`opacity`、合成层与 `will-change` 的代价、FLIP 手法四步，以及 `prefers-reduced-motion` 降级。布局基础在前端布局章节，这里聚焦动画性能与可访问性细节。

### 渲染三阶段

```
布局：计算元素几何位置与大小
绘制：填充颜色、阴影、图像等像素内容
合成：把各图层按顺序合并上屏
```

改宽高位置会触发布局，再重绘再合成；改 `transform` 与 `opacity` 可跳过布局与绘制，直接在合成层处理，帧更稳。动画尽量放在合成阶段完成，避免每帧走完整渲染管线。

### 为什么只用 transform 与 opacity

`transform` 改位移旋转缩放，`opacity` 改透明度，两者由合成器处理，不触发布局与绘制。动画 `top/left/width/height` 会每帧触发布局，主线程压力大、易掉帧。需要位移动画时用 `transform: translate`，显隐过渡用 `opacity`。

### 合成层与 will-change 的代价

提升为合成层能独立合入，但每层占显存与内存，层过多会有合成成本。`will-change` 提前告知浏览器将变化的属性，便于预创建层；但滥用会预留过多层，反而耗资源。只对确实要动画的元素短时使用，动画结束后移除，不要全局常开。

### FLIP 手法四步

```
First：记录元素初始位置与尺寸
Last：让元素变到最终状态，记录末帧几何
Invert：用 transform 把元素摆回初始位置
Play：过渡 transform 到 0，播放出从首到末的动画
```

FLIP 先直接得到末帧布局，再用反向变换抵消，动画只走合成。适合列表重排、位置交换这类首末位置已知的场景；省去动画过程中反复计算布局。

### prefers-reduced-motion 降级

部分用户系统开启减弱动效偏好，大位移与闪烁动画可能引发不适。用媒体查询 `prefers-reduced-motion` 检测，为这些用户关闭或简化动画，保留必要的状态反馈。动画是增强而非必需，降级后功能仍要可用。

### 交互细节的反馈

悬停、按下、加载状态要有清晰反馈；过渡时长与缓动保持克制。动画应辅助理解状态变化，不做纯装饰的长动画。复杂动画先保证功能正确，再优化观感与性能。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 布局 | 计算元素几何位置大小的阶段 |
| 绘制 | 填充像素内容的阶段 |
| 合成 | 图层合并上屏的阶段 |
| transform | 位移旋转缩放的合成属性 |
| opacity | 透明度的合成属性 |
| 合成层 | 独立合并的图层，占显存 |
| FLIP | 记录首末帧再反向播放的手法 |
| reduced-motion | 减弱动效的系统偏好 |

合格动画与堆效果的差别在避开布局属性、层代价克制、FLIP 用对场景、照顾减弱动效偏好：

- 合格：动画只用 transform/opacity，will-change 按需短时使用，FLIP 四步做重排，reduced-motion 下降级，反馈克制清晰。
- 不合格：动画 top/left 触发重排，全局常开 will-change 占显存，不懂首末帧直接动布局，忽略减弱动效用户。

**底线：动画走合成阶段，只动 transform/opacity；合成层与 will-change 有代价、按需短时；FLIP 先记末帧再反向播放；检测 reduced-motion 降级；动画辅助状态理解。**

## 二、动手：用 FLIP 实现列表重排，并加一条 reduced-motion 降级分支

1. 只动画合成属性：

```css
.card {
  transform: translate(0, 0);
  transition: transform 0.3s ease, opacity 0.2s ease;
}
/* 位移动画用 transform，不用 top/left；显隐用 opacity */
```

2. FLIP 四步：

```js
function flip(el, nextRect) {
  const first = el.getBoundingClientRect()
  // Last：元素已在新位置，取末帧几何
  const last = nextRect
  // Invert：摆回初始位置
  el.style.transform = `translate(${first.left - last.left}px, ${first.top - last.top}px)`
  // Play：下一帧过渡到 0
  requestAnimationFrame(() => {
    el.style.transform = 'translate(0, 0)'
  })
}
```

先记录首帧，末帧得到后反向偏移，再过渡回零，动画只改 transform。

3. 监听减弱动效偏好：

```css
@media (prefers-reduced-motion: reduce) {
  .card {
    transition: none;
  }
}
```

```js
const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
if (reduce) {
  // 直接到位，不播放过渡
}
```

用户开启减弱动效时跳过过渡，状态直接切换。

4. 按需使用 will-change：

```css
.card.animating {
  will-change: transform;
}
/* 动画结束后移除 animating 类，不要全局常驻 */
```

5. 核对动画属性：

```bash
# 浏览器性能面板录制一次交互，看是否出现布局抖动
# 预期：动画帧只走合成，无每帧 Layout 或 Paint
```

出现布局记录就检查是否动了几何属性。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 动画每帧掉帧 | 动了 top/left/宽高触发布局 | 改为 transform 与 opacity |
| 内存显存占用偏高 | 合成层或 will-change 过多 | 检查层数量，移除常驻 will-change |
| 列表重排动画闪烁 | 未按 FLIP 记录首末帧 | 用 FLIP 先取末帧再反向播放 |
| 减弱动效用户仍受大动画干扰 | 未做 reduced-motion 降级 | 加媒体查询与偏好判断关闭过渡 |
| 动画结束后层未释放 | will-change 一直保留 | 动画结束移除对应类 |
| 缓动与时长不统一 | 过渡参数散落各处 | 统一动效时长与缓动约定 |
| 合成前仍重绘 | 动画属性含绘制相关属性 | 核对只保留 transform/opacity |
| 状态反馈缺失 | 悬停按下无过渡提示 | 补克制的过渡与可见反馈 |

## 四、五个坑

1. **动画几何属性触发重排**
   现象：移动元素时主线程每帧布局，卡顿。
   原因：用 top/left/宽高做位移动画。
   怎么避免：位移用 transform，显隐用 opacity，动画走合成阶段。

2. **全局常开 will-change**
   现象：显存占用升高，层管理成本变大。
   原因：预创建过多合成层不释放。
   怎么避免：只对动画元素短时加 will-change，结束后移除。

3. **不记首末帧直接改布局**
   现象：重排过程中反复布局计算，位置跳动。
   原因：没用 FLIP 先得到末帧再反向播放。
   怎么避免：按 First/Last/Invert/Play 四步实现重排动画。

4. **忽略减弱动效偏好**
   现象：开启减弱动效的用户仍看到大位移动画。
   原因：未检测 prefers-reduced-motion。
   怎么避免：媒体查询与 JS 判断降级，减弱偏好下直接到位。

5. **动画盖过功能本身**
   现象：纯装饰长动画拖慢交互，状态反而不清。
   原因：把动画当装饰而非反馈。
   怎么避免：动画辅助状态理解，时长克制，先保证功能可用。

## 五、检查清单

```
[ ] 说得出布局、绘制、合成三阶段的差别
[ ] 知道改 transform/opacity 可跳过布局与绘制
[ ] 理解为什么动画 top/left 容易掉帧
[ ] 知道合成层占显存、层过多有代价
[ ] 会按需短时使用 will-change 并在结束后移除
[ ] 掌握 FLIP 的 First、Last、Invert、Play 四步
[ ] 知道 FLIP 适合首末位置已知的重排场景
[ ] 会用 prefers-reduced-motion 做动效降级
[ ] 理解动画是状态反馈而非纯装饰
[ ] 有练习目录，敢用 FLIP 实现列表重排并加减弱动效分支
```
