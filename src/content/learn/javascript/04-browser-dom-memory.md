---
title: 浏览器里发生了什么：DOM、事件与内存
module: 进阶篇
summary: 一次点击到画面刷新之间浏览器做了什么，事件冒泡怎么用，内存泄漏怎么被抓出来。
minutes: 50
---

## 一、先弄懂它是什么

**浏览器是一个"输入 → 执行 → 渲染"的循环机**，理解它的时序才能解释"为什么改完样式没立刻生效"。

```
输入事件 → 事件处理（可 preventDefault）→ 微任务清空
→ 样式计算 → 布局(layout) → 绘制(paint) → 合成(composite) → 上屏
```

**这解释了三件事**：

```
① 在同一段同步代码里连续改样式，不会渲染多次（只有最后一次生效）
② 读取 offsetHeight/scrollTop 会强制同步布局（layout thrashing）
③ 每帧预算约 16.7ms（60Hz），超了就是掉帧
```

### 事件流三个阶段

```
捕获（capture，从根到目标）→ 目标（target）→ 冒泡（bubble，从目标回到根）
addEventListener(fn, false) 默认冒泡；true 为捕获
```

**用途**：列表项点击用冒泡做事件委托（一个父级监听代替 N 个子级监听）。

### 防抖与节流解决什么

| 方法 | 语义 | 场景 |
| --- | --- | --- |
| 防抖 debounce | 最后一次触发后 N ms 才执行 | 搜索联想、窗口 resize |
| 节流 throttle | 每 N ms 最多执行一次 | 滚动位置、鼠标移动 |

### 内存泄漏的四个来源

```
① 全局变量持有 DOM/数据
② 闭包持有大对象（且长期存活）
③ 未移除的事件监听（组件销毁了，监听还在）
④ 定时器/订阅未清理
```

**判据**：反复进出页面后，DevTools Memory 的 heap snapshot 里同一个类的实例数持续上涨。

## 二、动手：看见布局抖动与事件委托

```html
<!-- index.html -->
<ul id="list"></ul>
<script>
  const list = document.getElementById('list');
  for (let i = 0; i < 2000; i++) {
    const li = document.createElement('li');
    li.textContent = `item ${i}`;
    li.dataset.id = i;
    list.appendChild(li);
  }

  // 事件委托：一个监听搞定 2000 项
  list.addEventListener('click', (e) => {
    const li = e.target.closest('li');
    if (li) console.log('clicked', li.dataset.id);
  });

  // 布局抖动：读-写交替，强制同步布局
  function thrash() {
    for (const li of list.children) {
      li.style.height = li.offsetHeight + 1 + 'px';   // 读 → 写 → 读
    }
  }

  console.time('thrash');
  thrash();
  console.timeEnd('thrash');
</script>
```

```bash
# 用浏览器打开，或仅做静态检查
npx http-server . -p 3000
```

**观察点**：`thrash` 在 2000 项上明显变慢（每次读 `offsetHeight` 都强制重排）。修法：先批量读、再批量写，或用 `requestAnimationFrame` 分组。

再看"批量插入"对比：

```js
// 慢：逐条 append 到已挂载的父节点
// 快：先在 DocumentFragment 里组装，一次性 append
const frag = document.createDocumentFragment();
for (let i = 0; i < 2000; i++) {
  const li = document.createElement('li');
  li.textContent = `item ${i}`;
  frag.appendChild(li);
}
list.appendChild(frag);
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 页面滚动卡顿 | 布局抖动 / 重绘过多 | Performance 面板的 Layout 时长 |
| 组件销毁后仍在响应事件 | 监听未移除 | 加 `AbortController` 或解绑 |
| 内存一路涨 | 闭包/全局引用/定时器 | heap snapshot 对比 |
| 点击无响应 | 被上层 `preventDefault`/遮挡 | 事件流、hit test |
| 动画不平滑 | 修改了触发布局的属性 | 用 `transform`/`opacity` |
| 首屏白很久 | JS 阻塞渲染 | 脚本位置、`defer`/`async` |

## 四、五个坑

1. **循环里读写 DOM 交替**：强制同步布局，性能腰斩。
2. **`innerHTML +=` 在循环里**：每次都重新解析整个文档。
3. **事件监听挂在 window 上不清**：跨页面累积。
4. **动画用 `top/left`**：触发布局；用 `transform` 只触发合成。
5. **用 `setInterval` 做动画**：与屏幕刷新不同步，抖动。

## 五、检查清单

```
[ ] 列表交互一律事件委托
[ ] 批量修改 DOM 用 DocumentFragment
[ ] 读写分离，避免 layout thrashing
[ ] 组件卸载时移除监听与定时器
[ ] 动画只改 `transform` / `opacity`
[ ] 用 Performance + Memory 面板验证，而不是感觉
```
