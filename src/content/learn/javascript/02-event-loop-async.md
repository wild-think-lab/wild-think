---
title: 事件循环与异步：Promise 到底排在哪一队（手把手）
module: 熟练篇
summary: 从一个"输出顺序猜错"的小脚本讲起，先讲清宏任务、微任务、渲染时机三队列的关系，再动手用 Node 逐步验证每一个顺序、把回调地狱改成 Promise、写出带超时与并发的请求、最后排一次真实的"接口偶发超时"。
minutes: 125
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：需要 Node 18+（自带 `fetch`，省掉装 axios）。Rocky/CentOS 8+：`dnf module install nodejs:20`；Ubuntu 22.04 自带 Node 12（**没有 fetch**），要 `apt` 换 NodeSource 源或 `nvm`；Debian 12 自带 Node 18 可用；CentOS 7 必须 NodeSource。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Node 18+ | `fetch`、`AbortController`、`Promise.allSettled` |
| 浏览器（可选） | 对比渲染时机 |

```bash
node -e "console.log(process.version, typeof fetch)"
# 预期：v20.x function（若显示 undefined，换 Node 18+）
mkdir -p ~/js-lab/async && cd ~/js-lab/async
```

## 一、先弄懂：一条主线程，三条队列

### 执行顺序总纲

```text
同步代码 → 清空所有微任务 → 可能渲染 → 下一个宏任务 → ...
```

| 队列 | 放什么 | 例子 |
| --- | --- | --- |
| 宏任务 | 一轮一个 | `setTimeout`、`setInterval`、I/O、`MessageChannel` |
| 微任务 | 一轮全清 | `Promise.then`、`queueMicrotask`、`MutationObserver`、`await` 之后的代码 |
| 渲染 | 浏览器每帧 | 微任务清完才可能渲染 |

**一句话**：`await` 后面的代码是微任务；`setTimeout(0)` 一定晚于所有已就绪的微任务。

### Promise 三状态

| 状态 | 能否再变 |
| --- | --- |
| pending | 可以流向 fulfilled / rejected |
| fulfilled | 不可变 |
| rejected | 不可变 |

## 二、动手 A：把顺序一条条验证出来

### 第 1 步：经典输出题

```bash
cat > order1.js <<'EOF'
console.log('1 同步');

setTimeout(function () { console.log('5 宏任务'); }, 0);

Promise.resolve().then(function () { console.log('3 微任务'); });

queueMicrotask(function () { console.log('4 又一个微任务'); });

console.log('2 同步');
EOF
node order1.js
# 预期：1 同步 / 2 同步 / 3 微任务 / 4 又一个微任务 / 5 宏任务
```

### 第 2 步：`await` 等价于 then

```bash
cat > order2.js <<'EOF'
async function a() {
  console.log('a1');
  await null;               // 之后的代码进入微任务
  console.log('a3（await 之后）');
}
async function b() {
  console.log('b1');
  await null;
  console.log('b2（await 之后）');
}

console.log('start');
a();
b();
console.log('end');
EOF
node order2.js
# 预期：start / a1 / b1 / end / a3（await 之后） / b2（await 之后）
```

### 第 3 步：微任务会"插队"宏任务

```bash
cat > order3.js <<'EOF'
setTimeout(function () {
  console.log('宏 1');
  queueMicrotask(function () { console.log('宏 1 里的微任务'); });
}, 0);

setTimeout(function () { console.log('宏 2'); }, 0);

Promise.resolve().then(function () {
  console.log('微 1');
  return Promise.resolve();
}).then(function () { console.log('微 2（链式，仍在同一轮清空）'); });
EOF
node order3.js
# 预期：微 1 / 微 2（链式，仍在同一轮清空） / 宏 1 / 宏 1 里的微任务 / 宏 2
```

| 你的直觉 | 实际 |
| --- | --- |
| setTimeout 0 立刻执行 | 等所有微任务清完 |
| then 链要跨轮 | 同一轮清空，会一直排 |

## 三、动手 B：从回调地狱到 async/await

### 第 1 步：回调地狱长什么样

```bash
cat > callback-hell.js <<'EOF'
function getUser(id, cb) { setTimeout(function () { cb(null, { id: id, name: '水冰月' }); }, 50); }
function getOrders(user, cb) { setTimeout(function () { cb(null, ['订单A', '订单B']); }, 50); }
function getDetail(order, cb) { setTimeout(function () { cb(null, order + '-详情'); }, 50); }

getUser(1, function (e1, u) {
  if (e1) return console.error(e1);
  getOrders(u, function (e2, os) {
    if (e2) return console.error(e2);
    getDetail(os[0], function (e3, d) {
      if (e3) return console.error(e3);
      console.log('结果:', u.name, d);
    });
  });
});
EOF
time node callback-hell.js
# 预期：结果: 水冰月 订单A-详情；耗时约 150ms（串行）
```

### 第 2 步：改写成 Promise + await

```bash
cat > async-rewrite.js <<'EOF'
function getUser(id) {
  return new Promise(function (res) {
    setTimeout(function () { res({ id: id, name: '水冰月' }); }, 50);
  });
}
function getOrders() { return new Promise(function (res) { setTimeout(function () { res(['订单A', '订单B']); }, 50); }); }
function getDetail(o) { return new Promise(function (res) { setTimeout(function () { res(o + '-详情'); }, 50); }); }

async function main() {
  const u = await getUser(1);
  const os = await getOrders();
  const d = await getDetail(os[0]);
  console.log('结果:', u.name, d);
}
main();
EOF
time node async-rewrite.js
# 预期：同样的输出，同样约 150ms；代码平铺直下
```

### 第 3 步：能并行的别串行

```bash
cat > parallel.js <<'EOF'
const wait = (ms, v) => new Promise(function (r) { setTimeout(() => r(v), ms); });

async function serial() {
  const a = await wait(100, 'A');
  const b = await wait(100, 'B');
  return a + b;
}
async function parallel() {
  const [a, b] = await Promise.all([wait(100, 'A'), wait(100, 'B')]);
  return a + b;
}

(async function () {
  let t = Date.now(); await serial();   console.log('串行:', Date.now() - t, 'ms');
  t = Date.now();    await parallel();  console.log('并行:', Date.now() - t, 'ms');
})();
EOF
node parallel.js
# 预期：串行: 约 200 ms / 并行: 约 100 ms
```

| 写法 | 何时用 |
| --- | --- |
| `await` 逐个 | 后一步依赖前一步结果 |
| `Promise.all` | 全部成功才算成功，任一失败即失败 |
| `Promise.allSettled` | 要拿到每个结果（成功/失败都要） |
| `Promise.race` | 取最快（常用于超时） |

## 四、动手 C：错误处理、超时与并发控制

### 第 1 步：`await` 必须配 try/catch

```bash
cat > errors.js <<'EOF'
function fail(msg) { return new Promise(function (_, rej) { setTimeout(() => rej(new Error(msg)), 20); }); }

async function main() {
  try {
    await fail('下游 500');
  } catch (e) {
    console.log('捕获到:', e.message);
  }

  // 反例：忘了 catch 会变成 unhandledRejection
  Promise.reject(new Error('没人接的拒绝'));
}

process.on('unhandledRejection', function (e) { console.log('unhandledRejection:', e.message); });
main();
EOF
node errors.js
# 预期：捕获到: 下游 500 / unhandledRejection: 没人接的拒绝
```

### 第 2 步：给任何 Promise 加超时

```bash
cat > timeout.js <<'EOF'
function withTimeout(p, ms, label) {
  const timeout = new Promise(function (_, rej) {
    const t = setTimeout(function () { rej(new Error((label || '任务') + ' 超时 ' + ms + 'ms')); }, ms);
    // 主 promise 结束就清掉定时器，避免句柄泄漏
    p.finally(function () { clearTimeout(t); });
  });
  return Promise.race([p, timeout]);
}

const slow = new Promise(function (r) { setTimeout(() => r('慢任务完成'), 400); });
const fast = new Promise(function (r) { setTimeout(() => r('快任务完成'), 50); });

(async function () {
  console.log(await withTimeout(fast, 200, '快任务'));
  try { await withTimeout(slow, 200, '慢任务'); }
  catch (e) { console.log('超时捕获:', e.message); }
})();
EOF
node timeout.js
# 预期：快任务完成 / 超时捕获: 慢任务 超时 200ms
```

### 第 3 步：限制并发（别一次打 1000 个请求）

```bash
cat > concurrency.js <<'EOF'
async function runPool(tasks, limit) {
  const results = new Array(tasks.length);
  let cursor = 0, running = 0, done = 0;

  return new Promise(function (resolve, reject) {
    function next() {
      if (done === tasks.length) return resolve(results);
      while (running < limit && cursor < tasks.length) {
        const i = cursor++;
        running++;
        tasks[i]()
          .then(function (v) { results[i] = v; })
          .catch(reject)
          .finally(function () { running--; done++; next(); });
      }
    }
    next();
  });
}

const mk = (id) => () => new Promise(function (r) {
  setTimeout(function () { console.log('完成', id); r(id); }, 50 + Math.random() * 50);
});

(async function () {
  const ids = [1, 2, 3, 4, 5, 6, 7, 8];
  const out = await runPool(ids.map(mk), 3);
  console.log('结果:', out.join(','));
})();
EOF
node concurrency.js
# 预期：任意时刻最多 3 个"完成"打印，最终 结果: 1,2,...,8
```

### 第 4 步：真实场景——偶发超时怎么排查

| 现象 | 可能原因 | 验证方法 |
| --- | --- | --- |
| 偶发 5s 超时 | 没有超时控制，默认无限等 | 加 `withTimeout` |
| 批量接口全挂 | 一口气并发太多，被限流 | 并发池 `limit=5~10` |
| 页面白屏但接口成功 | 长任务阻塞主线程 | Performance 火焰图找 >50ms 任务 |
| 定时器越来越慢 | 每轮都创建新定时器不清 | `clearTimeout` / `clearInterval` |

```bash
cat > block.js <<'EOF'
// 演示：同步长任务会卡住定时器与微任务
const t0 = Date.now();
setTimeout(function () { console.log('定时器实际延迟:', Date.now() - t0 - 100, 'ms（预期≈0）'); }, 100);

const end = Date.now() + 300;
while (Date.now() < end) {}     // 阻塞主线程 300ms
EOF
node block.js
# 预期：定时器实际延迟约 200ms 以上，说明主线程被同步代码占住
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 输出顺序猜错 | 微任务在宏任务之前清空 | 画队列图 |
| `await` 之后代码晚于另一个函数的同步部分 | 它就是微任务 | 看 order2 |
| 请求很慢但 CPU 不高 | 串行等待 | 改 `Promise.all` |
| 内存持续上涨 | 定时器/监听未清 | `clearTimeout`、`AbortController` |
| `unhandledRejection` | 忘了 catch | 全局监听 + 逐个 try |
| 页面卡顿 | 同步长任务 | 拆成多帧 / Worker |

## 六、五个坑

1. **`forEach` 里 `await` 无效**
   现象：以为串行，其实全并发。
   怎么避免：`for...of` + `await`，或显式 `Promise.all`。

2. **`Promise.all` 里一个失败全失败**
   现象：部分成功的数据也丢了。
   怎么避免：需要全量结果用 `allSettled`。

3. **不带超时的外部请求**
   现象：一个慢依赖拖死整个请求。
   怎么避免：`race` + 超时兜底。

4. **`setInterval` 不清理**
   现象：组件卸载后还在跑、内存泄漏。
   怎么避免：组件销毁时 `clearInterval`。

5. **`async` 函数里 `return` 忘了 `await` 的错误**
   现象：错误跑到外层变成 unhandled。
   怎么避免：`return await` 或外层统一 catch。

## 七、本章要点与练习

**要点**

- 顺序：同步 → 清空微任务 → 渲染 → 下一个宏任务；
- `await` 之后就是微任务，`setTimeout(0)` 一定更晚；
- 能并行别串行，`all` / `allSettled` / `race` 各有用处；
- 异步必须有超时和并发上限；
- 同步长任务会拖慢一切定时器。

**练习**

1. 不看答案先猜 `order1.js` 的输出，再运行对照。
2. 把 `callback-hell.js` 改成 `Promise.all` 并行版本，测耗时。
3. 用 `withTimeout` 给 `fetch` 加 3 秒超时（Node 18 用 `AbortSignal.timeout`）。
4. 把 `runPool` 的 `limit` 改成 1 和 8，观察完成打印的节奏。
5. 用 `AbortController` 取消一个进行中的 `fetch`，打印 `AbortError`。
