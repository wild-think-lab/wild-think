---
title: 事件循环、微任务与渲染时机：为什么 Promise 比 setTimeout 先跑
description: 事件循环与微任务：宏任务微任务两套队列，浏览器与服务端差异，微任务执行顺序，示例真实输出，渲染时机与常见误判。
date: 2026-05-08
tags: [前端,后端,消息队列]
---

### 起因：一段排序题，输出顺序和直觉完全相反

调试回调链时，把定时器回调和 Promise 回调写一起，直觉谁先注册谁先跑，结果 Promise 先打印，定时器靠后。在 Node 再加 nextTick，顺序又变一层。事件循环不是代码跑完就行，同步、宏任务、微任务分属不同队列，排空规则不同，搞混就判错顺序。本篇拆开浏览器与 Node 模型，写可运行示例标注真实顺序，讲微任务优先级、渲染时机与常见误判。

### 事件循环：宏任务与微任务两套队列

一次循环先执行当前同步代码（调用栈），同步栈清空后，先把**微任务队列**全部排空，再取一个**宏任务**执行，宏任务结束后再次排空微任务，如此往复。微任务里新增的微任务会在当前这一轮全部跑完，不会等到下一个宏任务；这就是 `Promise.then` 排在 `setTimeout` 前面的原因——定时器回调是宏任务，要等下一轮循环，而 Promise 回调属于微任务，当前轮就执行。

常见归属：`setTimeout`、`setInterval`、I/O 回调、UI 事件回调是宏任务；`Promise.then/catch/finally`、`MutationObserver`、`queueMicrotask` 是微任务。同步代码永远最先跑，不受队列影响。

### 浏览器与 Node 的差异

浏览器事件循环在宏任务与微任务之外，还要在合适时机处理渲染：一个宏任务执行完、微任务排空后，可能重排重绘，再进入下一个宏任务。页面里频繁同步触发 DOM 修改，不会每次都立刻渲染，渲染节点由浏览器决定。

Node 的事件循环分阶段：定时器阶段（`setTimeout`）、I/O 回调、闲置/准备、轮询、检查（`setImmediate`）、关闭回调；每个阶段之间执行微任务。`setImmediate` 与 `setTimeout` 的先后在不同上下文里结论不同：I/O 回调内 `setImmediate` 先于定时器，顶层脚本里二者受毫秒精度影响顺序不稳定。浏览器没有这些阶段划分，不能把 Node 的阶段结论直接套到前端。

理解差异的实际意义：前端排查异步顺序时只认微任务与宏任务两层，不要引入 Node 阶段名；Node 服务端写队列逻辑时则要注意 I/O 回调所处阶段，`setImmediate` 用来把回调排到当前轮询之后，和 `setTimeout(0)` 语义接近但阶段不同。跨端共用的工具函数不要依赖某一端的队列细节，避免在浏览器里调用 Node 独有的 API。

### nextTick 与 queueMicrotask 的优先级

Node 里微任务还分两层：`process.nextTick` 队列优先级高于普通微任务（Promise、`queueMicrotask`）。同一个微任务阶段，先全部排空 nextTick 队列，再跑普通微任务。`queueMicrotask` 与 Promise 回调同属普通微任务，按注册顺序执行。

```javascript
console.log('1 sync');
Promise.resolve().then(() => console.log('2 promise'));
queueMicrotask(() => console.log('3 queueMicrotask'));
process.nextTick(() => console.log('4 nextTick'));
setTimeout(() => console.log('5 timeout'), 0);
console.log('6 sync end');
```

Node 中的实际输出顺序是：`1 sync` → `6 sync end` → `4 nextTick` → `2 promise` → `3 queueMicrotask` → `5 timeout`。先跑同步两行，然后 nextTick 先于普通微任务，Promise 与 queueMicrotask 按注册顺序，最后定时器宏任务。浏览器里没有 nextTick，`4 nextTick` 这一行会报错，其余顺序不变。

### 可运行 demo：嵌套回调与循环内排队

嵌套是最容易判断错的场景：宏任务或微任务里再注册新的任务，新任务进对应队列，在本轮或下一轮排空。

```javascript
console.log('A');
setTimeout(() => {
  console.log('B timeout');
  Promise.resolve().then(() => console.log('C promise in timeout'));
}, 0);
Promise.resolve().then(() => {
  console.log('D promise');
  queueMicrotask(() => console.log('E microtask in promise'));
});
console.log('F');
```

输出顺序：`A` → `F` → `D` → `E` → `B` → `C`。第一轮同步打印 A、F；微任务先跑 D，D 里注册的 E 仍属本轮微任务，紧接着跑 E；然后取宏任务跑 B，B 里注册的 C 在这个宏任务后的微任务阶段跑。关键点：Promise 回调里新增的微任务不会插队到当前同步代码前，宏任务里新增的微任务在该宏任务结束后排空。

### 渲染时机与常见误判

浏览器中读取布局再写样式会触发强制同步布局，但这不改变任务队列顺序；`requestAnimationFrame` 在渲染前执行，属于独立的帧回调，不等同于微任务。常见误判有四类：把 `setTimeout(0)` 当成"立刻执行"，实际它仍是宏任务，要排队；认为 Promise 回调异步到下一轮，实际它在当前宏任务结束后的微任务阶段；在循环里用连续 Promise 误以为能让出线程，微任务排空期间页面仍卡住；把 Node 的 nextTick 优先级带到浏览器环境。

另一个容易混淆的点是 `async/await`：`await` 之后的等价于挂在微任务里继续执行，函数在 `await` 处暂停，等待结果后从微任务恢复，不会进入宏任务队列。串行 `await` 多个任务时，每个恢复点都按微任务顺序排队；理解这一点才能判断两个并行请求与串行等待的先后差别。

| 写法 | 所属队列 | 执行时机 |
| --- | --- | --- |
| 同步语句 | 调用栈 | 从上到下立即执行 |
| Promise.then | 微任务 | 当前宏任务结束后排空，先于宏任务 |
| queueMicrotask | 普通微任务 | 与 Promise 同队列，按注册顺序 |
| process.nextTick | Node 高优先级微任务 | 普通微任务之前排空 |
| setTimeout/setImmediate | 宏任务 | 下一轮循环对应阶段执行 |

判断顺序时固定三步：先列同步代码，再标出每个回调属于哪个队列，最后按"同步 → nextTick → 普通微任务 → 宏任务"的层级排；遇到嵌套就把新回调放回它所属的队列，不凭注册先后猜。

实际编码中，需要在当前同步逻辑后、下一个宏任务前执行的收尾动作，用微任务；需要让出线程、等待渲染或计时后再做的，用宏任务。重计算不要塞进微任务循环，否则会一直占住当前排空过程，页面或事件循环被堵住；这种场景应拆成分片，用定时器让出执行权。调试顺序问题时，先在每段回调里打时间戳或序号，对照实际输出再反推队列归属，比在脑子里模拟多层嵌套可靠。

### 本章要点

- 一次循环先跑同步代码，再排空微任务，然后取一个宏任务，宏任务结束后再次排空微任务。
- Promise、queueMicrotask 是微任务，setTimeout、I/O、UI 事件是宏任务，微任务先于下一个宏任务执行。
- Node 微任务分两层，nextTick 优先于 Promise 与 queueMicrotask；浏览器无 nextTick，二者渲染阶段也不同。
- 嵌套回调里新注册的任务回到对应队列，本轮微任务可继续排空，宏任务内新增的微任务在其后排空。
- setTimeout(0) 仍是宏任务，连续微任务不让出线程，rAF 是帧回调不是微任务。
- 判顺序按同步、nextTick、普通微任务、宏任务分层，嵌套回调放回所属队列再排序。
