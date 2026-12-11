---
title: 浏览器里发生了什么：DOM、事件与内存
module: 进阶篇
summary: 一次点击到画面刷新之间浏览器做了什么，事件冒泡怎么用，内存泄漏怎么被抓出来。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「javascript」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

**浏览器是一个"输入 → 执行 → 渲染"的循环机**，理解它的时序才能解释"为什么改完样式没立刻生效"。这一章讲浏览器侧：渲染管线里哪些改动触发重排重绘、事件委托怎么用、组件销毁后监听与闭包怎么清理、内存泄漏怎么用堆快照定位，以及浏览器性能 API 的真实读法。模块打包与产物分析在模块化那一章，这里不展开。

```
输入事件 → 事件处理（可 preventDefault）→ 微任务清空
→ 样式计算 → 布局(layout) → 绘制(paint) → 合成(composite) → 上屏
```

这条管线解释三件事：同一段同步代码里连续改样式不会渲染多次；读取 `offsetHeight`/`scrollTop` 会强制同步布局；每帧预算约 16.7ms（60Hz），超了就是掉帧。

### 重排与重绘分别由什么触发

- **重排（layout）**：几何属性变了——宽高、位置、字体大小、增删节点，浏览器要重新计算布局。
- **重绘（paint）**：外观变了但几何没变——颜色、背景、可见性，重新绘制像素。
- **合成（composite）**：只改 `transform`、`opacity`，交给合成层处理，不碰布局与绘制。

动画优先用 `transform`/`opacity`；在循环里读-写几何属性交替，会反复强制同步布局（layout thrashing）。

### 事件流：委托与解绑

```
捕获（capture，从根到目标）→ 目标（target）→ 冒泡（bubble，从目标回到根）
addEventListener(fn, false) 默认冒泡；true 为捕获
```

列表项点击用冒泡做**事件委托**：一个父级监听代替 N 个子级监听，新增子项不用重新绑。组件销毁时，挂在父级或 window 上的监听、定时器、订阅都要清理，否则组件实例被监听持有，无法回收。

### 内存泄漏的四个来源

```
① 全局变量持有 DOM 或大对象
② 闭包持有大对象，且外层长期存活
③ 未移除的事件监听：组件销毁了，监听还在
④ 定时器 / 订阅 / 缓存未清理
```

判据：反复进出页面后，堆快照里同一个类的实例数持续上涨、不回落，就是泄漏信号。

### 定位手段：堆快照与性能 API

DevTools Memory 面板抓堆快照对比实例数；`performance.memory` 看当前堆占用；`PerformanceObserver` 监听长任务与布局耗时。这些工具用来验证假设，而不是凭感觉判断卡不卡。

一套合格的浏览器性能与内存处理与一套不合格的，差别在渲染路径清楚、监听有清理、泄漏有快照证据：

- 合格：动画走合成层，批量读写分离，组件卸载清理监听定时器，泄漏用堆快照三步定位。
- 不合格：循环里读写 DOM 交替，监听挂 window 不清，内存一路涨靠猜，动画改 top/left 触发重排。

**底线：先分清重排/重绘/合成；监听与定时器随组件一起销毁；泄漏用快照对比定位；性能问题用 API 数据验证。**

## 二、动手：看见布局抖动、事件委托与堆增长

1. 事件委托：一个父级监听代替两千个子项监听，新增子项无需重新绑定：

```html
<ul id="list"></ul>
<script>
  const list = document.getElementById('list');
  list.addEventListener('click', (e) => {
    const li = e.target.closest('li');
    if (li) console.log('clicked', li.dataset.id);
  });
</script>
```

预期：点击任意子项都由父级统一处理；`e.target.closest('li')` 向上找到最近的列表项，避免在子项上逐个绑监听。

2. 布局抖动：读-写几何属性交替，每次读都强制重排。先批量读、再批量写：

```js
function thrash(list) {
  for (const li of list.children) {
    li.style.height = li.offsetHeight + 1 + 'px'; // 读 → 写 → 读
  }
}

const heights = [...list.children].map(li => li.offsetHeight); // 先批量读
list.children.forEach((li, i) => { li.style.height = heights[i] + 1 + 'px'; }); // 再批量写
```

预期：读-写交替版本在两千项上明显变慢；批量读后一次性写，布局只算一次。

3. 用 `performance.memory` 观察堆占用，反复进出页面后对比趋势：

```js
console.log(performance.memory);
// { jsHeapSizeLimit: 4294705152, totalJSHeapSize: 18423104, usedJSHeapSize: 15209872 }
```

预期：`usedJSHeapSize` 在一次操作后回落为正常；反复进出页面只涨不跌，再抓堆快照定位持有链。

4. 用 `PerformanceObserver` 监听长任务与布局耗时，量化卡顿来源：

```js
const obs = new PerformanceObserver((entries) => {
  entries.forEach((e) => console.log(e.entryType, e.duration.toFixed(1) + 'ms', e.name));
});
obs.observe({ entryTypes: ['longtask', 'layout-shift'] });
```

预期输出：

```
longtask 86.4ms  OrderList.render
layout-shift 0.08  body
```

预期：长任务时长与来源函数可见；布局偏移量持续偏大，再回头查批量插入与样式改动。

5. 堆快照三步定位泄漏：第一次进出页面后抓快照记基线；再反复进出几次抓第二份快照；按对象类名对比实例数，持续上涨的类沿持有链找到未清理的监听、闭包或全局引用。

**演练要求**：列表交互用事件委托；批量插入走 DocumentFragment；读写分离避免布局抖动；组件卸载移除监听与定时器；动画只改 transform/opacity；堆增长有快照对比证据。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 页面滚动卡顿 | 布局抖动或重绘过多 | Performance 面板的 Layout 与长任务时长 |
| 组件销毁后仍响应事件 | 监听未移除 | 加监听的位置与卸载清理逻辑 |
| 内存一路涨不回落 | 闭包/全局引用/定时器持有实例 | 两份堆快照的实例数对比与持有链 |
| 点击无响应 | 被上层 preventDefault 或元素遮挡 | 事件流与命中测试 |
| 动画不平滑 | 修改了触发布局的属性 | 是否用 top/left，应改 transform/opacity |
| 批量插入列表很慢 | 逐条 append 触发多次布局 | 是否用 DocumentFragment 一次性插入 |
| 离开页面后定时器仍在跑 | 定时器/订阅未随组件清理 | setInterval/订阅的销毁调用 |
| 堆快照同一类实例持续上涨 | 监听或闭包长期持有组件 | 持有链上的外部引用来源 |

## 四、五个坑

1. **循环里读写 DOM 交替**
   现象：两千项遍历后页面明显卡顿，每次读几何属性都触发重排。
   原因：读-写交替让浏览器无法批量合并布局。
   怎么避免：先批量读完几何值，再一次性批量写样式。

2. **事件监听挂在 window 上不清**
   现象：反复进入页面后旧组件仍在响应点击。
   原因：监听持有组件实例，组件销毁后监听未解绑。
   怎么避免：卸载时移除监听，或用 AbortController 统一取消。

3. **闭包持有大对象长期存活**
   现象：页面用久了堆占用只涨不跌。
   原因：外层闭包长期存活，把大对象和 DOM 一起留在内存里。
   怎么避免：用完解除引用，大对象不挂在长期存活的闭包上。

4. **动画用 top/left 做位移**
   现象：动画掉帧，主线程反复布局。
   原因：几何属性变化触发重排重绘。
   怎么避免：位移动画用 `transform`，透明度用 `opacity`，走合成层。

5. **用 setInterval 做动画**
   现象：动画与屏幕刷新不同步，出现抖动丢帧。
   原因：定时器节奏不跟刷新率，后台标签页还会被节流。
   怎么避免：动画用 `requestAnimationFrame`，与帧节奏对齐。

## 五、检查清单

```
[ ] 列表交互一律用事件委托，不在子项逐个绑监听
[ ] 批量修改 DOM 用 DocumentFragment 一次性插入
[ ] 读写分离，避免循环里强制同步布局
[ ] 组件卸载时移除监听、定时器与订阅
[ ] 动画只改 transform / opacity，不碰几何属性
[ ] 全局变量与闭包不长期持有 DOM 和大对象
[ ] 堆增长用两份快照对比实例数与持有链
[ ] performance.memory 与长任务数据用于验证判断
[ ] 批量插入与样式改动先看布局耗时再优化
[ ] 性能结论有 Performance 面板或 API 数据支撑
```
