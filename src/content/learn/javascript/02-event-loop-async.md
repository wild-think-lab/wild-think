---
title: 事件循环与异步：Promise 到底排在哪一队
module: 熟练篇
summary: 宏任务、微任务、渲染时机三者的顺序决定了一切"诡异"的定时器行为，讲清再看 async/await。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「javascript」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

**JS 是单线程执行，但"单线程"不等于"一次只能做一件事"——它靠事件循环排队。** 这一章讲宏任务/微任务顺序、`await` 的等价改写、并发 API 的错误处理差异，以及 Node 与浏览器的执行顺序区别；作用域、`this` 与原型在语言底座那一章，这里不展开。

```
调用栈（同步代码）
   ↓ 空了
微任务队列（Promise.then、queueMicrotask、MutationObserver）
   ↓ 清空
渲染（浏览器每帧一次：样式 → 布局 → 绘制）
   ↓
宏任务（setTimeout、setInterval、I/O 回调、消息事件）
```

**关键事实：每轮事件循环先把微任务队列完全清空，才可能进入渲染和下一个宏任务。** 这就是"Promise 永远比 setTimeout 先执行"的原因。

```js
setTimeout(() => console.log('timeout'), 0);
Promise.resolve().then(() => console.log('promise'));
console.log('sync');
// 输出：sync → promise → timeout
```

### 宏任务与微任务各有哪些

```
微任务：Promise.then/catch/finally、await 后续、queueMicrotask、MutationObserver
宏任务：setTimeout、setInterval、setImmediate（Node）、I/O、message、UI 事件
```

判据：判断一段回调排在哪一队，先看它由谁产生；同一轮同步代码执行完，先清微任务，再取宏任务。

### await 的等价改写

```
await x 等价于把后续代码挂到 x 的 then 上：
  async 函数体在 await 处暂停，后续进入微任务队列
  x 非 thenable 时，后续照样排队进微任务，不是同步继续
```

```js
async function f() {
  console.log('before');
  await 1;
  console.log('after');
}
// 等价于：console.log('before'); Promise.resolve(1).then(() => console.log('after'));
```

判据："await 之后代码怎么跑到别的请求前面了"——你以为它是同步的，其实让出了控制权，后续在微任务里排队。

### Promise.all 与 allSettled 的错误差异

```
Promise.all：任一 reject，整体立即 reject，其它结果丢弃
Promise.allSettled：全部结束后返回每个结果的 fulfilled/rejected 状态
Promise.any：取第一个 fulfilled，全部失败才 reject
```

```js
// all：一个失败全失败
Promise.all([ok(), fail()]).then(onOk).catch(onErr);

// allSettled：逐个看状态，部分成功也能处理
Promise.allSettled([ok(), fail()]).then(rs => rs.map(r =>
  r.status === 'fulfilled' ? r.value : r.reason));
```

判据：需要"全部成功才算成功"用 all；需要"不管成败都汇总结果"用 allSettled。

### Node 与浏览器的顺序差异

```
浏览器：宏任务之间夹渲染，微任务清空后可能绘制一帧
Node：事件循环分阶段（timers / pending / poll / check / close），没有浏览器渲染帧
setImmediate 在 poll 阶段后执行，与 setTimeout 0 的先后取决于进入时机
```

判据：浏览器里要在绘制前做事用微任务或 `requestAnimationFrame`；Node 里别依赖 setTimeout 0 与 setImmediate 的先后顺序做逻辑。

### 为什么 setTimeout(fn, 0) 不是 0ms

浏览器有最小间隔限制（嵌套 4 层后 ≥ 4ms），加上渲染与其它宏任务排队，实际延迟远大于 0。需要"尽快但在当前同步代码之后"，用 `queueMicrotask` 或 `Promise.resolve().then`。

一套合格的异步理解与一套不合格的，差别在队列顺序清楚、并发 API 选对、运行环境分清：

- 合格：微任务先于宏任务，await 知道让出控制权，并发按成败要求选 all/allSettled，Node 与浏览器顺序不混。
- 不合格：forEach 里 await 以为串行完成，all 里一个失败拖垮整批，setTimeout 0 当立即执行，微任务里死循环卡死页面。

**底线：先清微任务再进宏任务；await 后续走微任务；部分成功用 allSettled；重计算切出微任务；Node 与浏览器顺序分别判断。**

## 二、动手：看清执行顺序

1. 写一段混合同步、微任务、宏任务的脚本，在 Node 里跑：

```js
// loop.js
console.log('1 sync start');

setTimeout(() => console.log('5 macro timeout'), 0);

Promise.resolve().then(() => console.log('3 micro promise'));

queueMicrotask(() => console.log('4 micro queueMicrotask'));

(async () => {
  console.log('2 async start');
  await null;
  console.log('6 after await');
})();

console.log('1 sync end');
```

```
$ node loop.js
1 sync start
2 async start
1 sync end
3 micro promise
4 micro queueMicrotask
6 after await
5 macro timeout
```

预期：同步段先打印 1/2/1，清空微任务队列打印 3/4/6，最后才取宏任务 5；`await` 后续 6 排在微任务里，早于 setTimeout。

2. 对照 all 与 allSettled 的错误行为：

```js
// settle.js
const ok = () => Promise.resolve('v');
const bad = () => Promise.reject(new Error('x'));

Promise.all([ok(), bad()]).then(
  v => console.log('all ok', v),
  e => console.log('all rejected', e.message));

Promise.allSettled([ok(), bad()]).then(rs =>
  console.log('settled', rs.map(r => r.status)));
```

```
$ node settle.js
all rejected x
settled [ 'fulfilled', 'rejected' ]
```

预期：`all` 遇到 bad 直接 reject，放弃 ok 结果；`allSettled` 返回两条状态，部分成功可保留。

3. 验证微任务不被宏任务插队：把上面脚本里的 `setTimeout` 换成 `queueMicrotask`，观察两者都排在同步段后、宏任务前；再注释掉微任务，确认宏任务在同步代码结束后才执行。

4. 浏览器侧核对渲染顺序：在 DevTools Performance 面板录制一次点击，看任务、微任务与绘制帧的先后；微任务链过长时帧被推迟。

**演练要求**：能口头说出同步→微任务→宏任务顺序；await 后续知道进微任务；all 与 allSettled 按成败要求选；Node 与浏览器顺序差异分得清；重计算不留在微任务里。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| setTimeout 0 延迟很大 | 宏任务排队加最小间隔 | 是否应改用微任务或 rAF |
| Promise 里抛错没被捕获 | 未 catch 或未 await | 全局 unhandledrejection 事件 |
| 循环里 await 很慢 | 串行逐个让出 | 是否应并发 Promise.all |
| 页面卡顿但 CPU 不高 | 微任务无限链饿死渲染 | 是否有递归 then 链 |
| await 后状态被覆盖 | 竞态，后发先至 | 是否缺请求序号或取消令牌 |
| all 一个失败丢全部结果 | 误用 all 处理部分成功 | 是否应改用 allSettled |
| map 里 await 得到 Promise 数组 | 回调未被等待 | 是否漏包 Promise.all |
| Node 里定时器顺序不符合预期 | 事件循环阶段差异 | setTimeout 与 setImmediate 进入时机 |

## 四、五个坑

1. **forEach 里写 async 回调**
   现象：循环"瞬间结束"，后续代码没等异步完成。
   原因：forEach 不等待回调返回的 Promise。
   怎么避免：需要串行用 for...of 加 await，并发用 Promise.all。

2. **await 放在 map 里不收口**
   现象：拿到一堆未 resolve 的 Promise，取值是 undefined。
   原因：map 返回 Promise 数组，没有再包一层 all。
   怎么避免：`await Promise.all(arr.map(async x => ...))`。

3. **用 all 处理允许部分失败的场景**
   现象：一个请求失败，整批结果全部丢弃。
   原因：all 任一 reject 即整体 reject。
   怎么避免：需要逐条汇总状态时用 allSettled，再区分成败。

4. **then 里忘了 return**
   现象：下一个 then 拿到 undefined。
   原因：回调没有把值或 Promise 返回出去。
   怎么避免：链式回调显式 return 值或 Promise，复杂逻辑拆成命名函数。

5. **在微任务里做重计算**
   现象：页面白屏、定时器也不再触发。
   原因：微任务队列不清空，渲染与宏任务被饿死。
   怎么避免：重计算分片到宏任务、rAF 或 Worker，微任务只做轻量收尾。

## 五、检查清单

```
[ ] 说得出同步→微任务→宏任务→渲染的顺序
[ ] await 后续被识别为微任务而非同步
[ ] 并发用 Promise.all / allSettled，不用 forEach+await
[ ] all 与 allSettled 按成败要求选择
[ ] 所有 async 调用有 catch 或全局兜底
[ ] then 回调显式 return 值
[ ] 长任务切分到宏任务 / rAF / Worker
[ ] 竞态请求带序号或 AbortController
[ ] 需要尽快异步用 queueMicrotask
[ ] Node 与浏览器的事件循环顺序分别判断
```
