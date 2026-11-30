---
title: 事件循环与异步：Promise 到底排在哪一队
module: 熟练篇
summary: 宏任务、微任务、渲染时机三者的顺序决定了一切"诡异"的定时器行为，讲清再看 async/await。
minutes: 55
---

## 一、先弄懂它是什么

**JS 是单线程执行，但"单线程"不等于"一次只能做一件事"——它靠事件循环排队。**

```
调用栈（同步代码）
   ↓ 空了
微任务队列（Promise.then、queueMicrotask、MutationObserver）
   ↓ 清空
渲染（浏览器每帧一次：样式 → 布局 → 绘制）
   ↓
宏任务（setTimeout、setInterval、I/O 回调、消息事件）
```

**关键事实**：**每轮事件循环先把微任务队列完全清空，才可能进入渲染和下一个宏任务。** 这就是"Promise 永远比 setTimeout 先执行"的原因。

```js
setTimeout(() => console.log('timeout'), 0);
Promise.resolve().then(() => console.log('promise'));
console.log('sync');
// 输出：sync → promise → timeout
```

### async/await 与微任务

```
await x 相当于 then 的语法糖：
  · x 非 thenable → 后面的代码进入微任务队列（不是同步执行）
  · 所以 for 循环里 await 会逐次让出，但仍在本轮微任务链中排队
```

**判据**："await 之后代码怎么跑到别的请求前面了" → 你以为它是同步的，其实让出了控制权。

### 为什么 `setTimeout(fn, 0)` 不是 0ms

```
浏览器最小间隔限制（嵌套 4 层后 ≥ 4ms）
还有渲染、其它宏任务在前 → 实际延迟远大于 0
```

**需要"尽快但在当前同步代码之后"** → 用 `queueMicrotask` 或 `Promise.resolve().then`。

### 渲染时机

```
一个宏任务 → 清空微任务 → 可能渲染 → 下一个宏任务
```

**结论**：在微任务里无限循环会卡死渲染（页面不刷新），在宏任务里 `await` 大循环只是慢。

### 错误传播

```js
// Promise 链：throw 会被最近的 catch 接住
fetch('/api').then(r => r.json()).then(d => use(d)).catch(e => log(e));

// async 函数：返回 rejected Promise，不 catch 就是 unhandledRejection
async function f() { throw new Error('boom'); }
f();                     // 全局 unhandledrejection 事件
```

## 二、动手：看清执行顺序

```js
// loop.js
console.log('1 sync start');

setTimeout(() => console.log('5 macro timeout'), 0);

Promise.resolve().then(() => console.log('3 micro promise'));

queueMicrotask(() => console.log('4 micro queueMicrotask'));

(async () => {
  console.log('2 async start');
  await null;                          // 让出 → 后续进微任务
  console.log('6 after await');
})();

console.log('1 sync end');

process.on('unhandledRejection', (e) => console.log('unhandled:', e.message));
Promise.reject(new Error('nobody catch me'));
```

```bash
node loop.js
```

**观察点**：顺序为 `1 sync start → 2 async start → 1 sync end → 3 → 4 → 6 → 5 macro`，最后才是 `unhandled`。这说明**微任务整体排在宏任务前，且 await 的后续也在微任务队列里排队**。

再验证"微任务饿死渲染"：

```js
function spin() { Promise.resolve().then(spin); }   // 无限微任务
// spin();  // 页面会完全卡住，定时器也不再触发
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| setTimeout 0 延迟很大 | 宏任务排队 + 最小间隔 | 改用微任务/`requestAnimationFrame` |
| Promise 里抛错没被捕获 | 未 `catch` / 未 `await` | 全局 `unhandledrejection` |
| 循环里 await 很慢 | 串行让出 | `Promise.all` 并发 |
| 页面卡顿但 CPU 不高 | 微任务无限链 | 拆成宏任务 / `setTimeout` 分片 |
| `await` 后状态被覆盖 | 竞态（后发先至） | 加请求序号/取消令牌 |

## 四、五个坑

1. **`forEach(async ...)`**：forEach 不等待 async 回调，循环"瞬间结束"。
2. **`await` 放在 `map` 里**：得到一堆 Promise，需 `Promise.all`。
3. **`Promise.all` 里一个失败全失败**：需要部分成功用 `allSettled`。
4. **忘了 `return`**：`then(r => { r.json() })` 后面拿到 undefined。
5. **在微任务里做重计算**：渲染被饿死，用户看到白屏。

## 五、检查清单

```
[ ] 并发用 `Promise.all`/`allSettled`，不用 forEach+await
[ ] 所有 async 调用都有 catch 或全局兜底
[ ] 长任务切分到宏任务/`requestIdleCallback`
[ ] 请求有取消机制（AbortController）
[ ] 需要"立即但异步"用 `queueMicrotask`
```
