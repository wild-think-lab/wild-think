---
title: 状态与数据请求：fetch 封装、取消与乐观更新
module: 进阶篇
summary: 一次请求是 pending、成功、失败、取消的状态机，讲清 fetch 的反直觉拒绝规则、竞态防护、缓存取舍与乐观回滚。
minutes: 55
---

## 一、先弄懂它是什么

**一次数据请求是一个有限状态机：UI 必须为 pending、成功、失败、取消四种状态分别准备表现，缺一种就会在边界条件下露馅。**

```
                ┌──────── 成功（拿到响应，解析数据）
                │
pending ────────┼──────── 失败（网络错误 / 业务状态码 / 解析失败）
                │
                └──────── 取消（abort / 超时 / 组件卸载 / 被更新请求取代）
```

**状态机思维的价值**：loading 只在 pending 期间显示；失败要区分"可重试"与"不可重试"；取消不是失败，不应弹错误提示。

### fetch 最反直觉的一点：它只拒绝网络错误

```
fetch(url)
  ├─ 断网、DNS 失败、CORS 拦截、URL 不可达  →  Promise reject
  ├─ HTTP 404 / 500 / 401 / 403           →  Promise resolve（不 reject）
  └─ 响应体 JSON 解析失败                   →  解析那一步才 reject
```

- **4xx/5xx 不会让 fetch 抛错**：必须读 `res.ok` 或 `res.status`，手动抛业务错误。
- 响应头、状态码在 resolve 时就可用；真正抛错的是网络层与解析层。
- 把"HTTP 错误"和"网络错误"混在一个 catch 里，是重试逻辑写错的常见根源。

### AbortController 的传播路径

```
调用方创建 AbortController
   │  controller.signal 传给 fetch 的 signal 选项
   ▼
需要取消时调用 controller.abort()
   │  fetch 的 Promise 以 AbortError reject
   ▼
业务层识别 AbortError，按"取消"处理而不是按"失败"处理
```

- 信号可以从外层传入（组件卸载、路由切换），也可以由封装函数内部创建并与超时组合。
- 取消之后不要再更新对应的 UI 状态，否则就是在已废弃的上下文里写数据。
- `AbortSignal.timeout(ms)` 直接产出一个超时信号；`AbortSignal.any` 可以把多个信号（外部取消 + 超时）组合成一个。

### 竞态：旧请求覆盖新结果

```
t0 用户搜 "a" → 请求 A 发出（慢，300ms 回）
t1 用户改搜 "b" → 请求 B 发出（快，100ms 回）
t2 B 结果先到，页面显示 b
t3 A 结果才到，覆盖掉 b —— 页面显示的是过期数据
```

- **代次（generation）防护**：每次请求领一个序号，响应回来时比对序号，过期响应直接丢弃。
- **请求去重**：同一个 in-flight 请求被多个调用方复用时，共享同一个 Promise，不重复发。
- **内存缓存与 HTTP 缓存是两层东西**：

| 层级 | 生命周期 | 作用范围 | 适用内容 |
| --- | --- | --- | --- |
| 内存缓存（Map/变量） | 页面存活期间 | 当前标签页当前上下文 | 会话内重复读、去重结果 |
| HTTP 缓存头（Cache-Control / ETag） | 按头规定的有效期 | 浏览器 / 中间层 | 静态资源、可复用的公开数据 |

- 内存缓存刷新即失效，不跨标签页；把它当长期缓存用，会出现"刷新后数据变了"的错觉。

### 乐观更新与回滚

```
① 先把 UI 改成预期结果（乐观态），同时记下旧值快照
② 发出请求
   ├─ 成功：标记为已确认
   └─ 失败：用快照回滚 UI，再提示错误
```

- 乐观更新适合"写操作可重试、短暂不一致可接受"的场景（点赞、收藏、勾选）。
- 没有快照的回滚等于没做回滚；并发编辑下，回滚还要注意别覆盖别人刚写的值。
- 待同步状态（本地已改、服务端未确认）要和已确认状态区分开，避免反复重试丢失。

### 边界与失效条件

1. **取消不是回滚**：abort 终止的是请求，本地乐观态需要单独处理。
2. **超时必须显式设置**：不设超时，慢接口会一直挂着，pending 永不结束。
3. **重试要有上限与退避**：故障环境下无限重试会放大流量，雪上加霜。
4. **缓存键要带齐维度**：相同 URL 但身份、地区、版本不同，不能共用一份缓存。

## 二、动手：封装带超时、可取消、丢弃过期响应的 request

```js
// request.mjs
export async function request(url, { signal, timeoutMs = 5000 } = {}) {
  const ctrl = new AbortController();

  // 外层信号触发时，联动 abort 内部控制器
  if (signal) {
    if (signal.aborted) {
      ctrl.abort();
    } else {
      signal.addEventListener('abort', () => ctrl.abort(), { once: true });
    }
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = AbortSignal.any([ctrl.signal, timeoutSignal]);

  let res;
  try {
    res = await fetch(url, { signal: combined });
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error('请求已取消或超时', { cause: err });
    }
    throw err;
  }

  // 业务状态码手动判错，fetch 本身不拒绝 4xx/5xx
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`, { cause: res });
  }
  return res.json();
}
```

下面用代次序号演示竞态丢弃（本地用延迟模拟慢请求，不依赖真实服务）：

```js
// race.mjs（本地用延迟模拟慢请求；真实场景把 sleep 换成上面的 request）
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let token = 0;

async function query(label, delay) {
  const mine = ++token;
  await sleep(delay);
  if (mine !== token) {
    console.log(`${label} 已过期，响应丢弃`);
    return;
  }
  console.log(`${label} 生效，结果 delay=${delay}`);
}

query('先发出（慢）', 300);
query('后发出（快）', 100);
```

```bash
# 依赖：Node 18+（内置 fetch、AbortSignal.timeout、AbortSignal.any）
node race.mjs
```

**观察点**：先发出的慢请求先排队、后返回，被代次序号判定为过期并丢弃；后发出的快请求生效。真实场景把 `sleep` 换成 `request('http://api.internal/...')`，防护逻辑不变。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 接口返回 404/500 却没进入 catch | fetch 不拒绝业务状态码 | 先判 `res.ok` 与 `res.status` |
| 切换页面后旧请求返回并更新了新页面 | 无竞态防护、未 abort | 代次 token 比对或卸载时取消 |
| abort 后的 AbortError 被当成网络错误上报 | 取消与失败未区分 | 识别 `err.name === 'AbortError'` |
| 慢接口一直转圈，pending 永不结束 | 未设超时 | `AbortSignal.timeout` 兜底 |
| 重复点击触发多个相同请求 | 未做 in-flight 去重 | 共享 Promise，相同键合并请求 |
| 乐观更新失败后 UI 停留在错误状态 | 未存快照、无回滚 | 改前记旧值，失败时恢复 |
| 刷新页面后内存缓存还在生效 | 缓存键或生命周期判断错 | 区分内存缓存与 HTTP 缓存头 |

## 四、五个坑

1. **把 4xx/5xx 当 reject**：fetch 不会拒绝，必须先自检 `res.ok`。
2. **组件卸载不 abort**：回调继续写已卸载上下文，状态错乱。
3. **乐观更新不留回滚快照**：失败后直接变成脏数据。
4. **内存缓存当长期缓存用**：刷新即失效，不跨标签页，别混用。
5. **重试无上限无退避**：服务端故障时重试把流量进一步放大。

## 五、检查清单

```text
[ ] 每个请求都有 pending、成功、失败、取消四态处理
[ ] 业务状态码在封装层统一判断并抛错
[ ] 慢请求设置超时，外部取消信号可传入
[ ] 列表/搜索场景用代次序号丢弃过期响应
[ ] 写操作做乐观更新前先存旧值快照，失败可回滚
[ ] 缓存键带齐身份、地区、版本等维度
[ ] 重试带上限、退避与可重试错误白名单
```
