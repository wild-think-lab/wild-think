---
title: 测试与调试：vitest、mock 与断点定位
module: 进阶篇
summary: 单元测试边界是可替换的副作用，讲清 vitest 用例组织与三类 mock、覆盖率盲区和 DevTools 断点类型。
minutes: 55
---

## 一、先弄懂它是什么

**单元测试的边界是"可替换的副作用"：纯函数直接测，时间、网络、随机数、时钟这些外部依赖必须在测试里固定住。**

```
被测单元
  ├─ 纯函数（输入 → 输出）：直接喂输入、断言输出
  ├─ 带时间依赖：fake timers 固定时钟
  ├─ 带网络依赖：mock 掉 fetch / 接口层
  └─ 带随机/系统依赖：注入可替换的实现
```

**划分边界的判据**：一段逻辑如果不碰外部世界，就应该成组地被纯函数覆盖；凡是碰外部世界的部分（网络、存储、定时器、DOM），通过参数或注入点替换，而不是在测试里真实等待、真实请求。

### 测试边界怎么划

| 类型 | 测什么 | 不测什么 |
| --- | --- | --- |
| 纯函数 | 正常输入、边界值、异常输入 | 时钟、网络 |
| 边界适配层 | 调用参数、返回结构、错误分支 | 外部系统真实行为 |
| 外部依赖 | 用 mock 固定其行为与返回 | 不假设 mock 与实现永远一致 |

- 边界太宽（整个页面当一个单元测）：断言碎、定位慢；边界太窄（每个小函数都单测）：测的是实现细节，重构就改测试。
- 测试在隔离环境跑：用例之间不能共享可变状态，公共准备放在 `beforeEach`，清理放在 `afterEach`。

### vitest 的基本组织

```
describe  一组用例（按模块/函数分组）
it / test 单个用例：给定条件 → 执行 → expect 断言
expect    匹配器：toBe / toEqual / toHaveBeenCalledWith ...
vi        工具：mock 函数、spy、fake timers、替换全局
```

- `describe` 只是分组与嵌套作用域，不改变执行语义；`it` 里的每个断言都应指向一个可观察行为。
- 断言要落到可观察结果：返回值、调用参数、抛出的错误，而不是内部变量。
- 异步用例返回 Promise 或 `await`，避免用例提前结束、断言被跳过。

### 三类 mock 的分工

| mock 方式 | 用途 | 典型 API |
| --- | --- | --- |
| spy / 桩函数 | 观察调用并替换返回值 | `vi.spyOn`、`vi.fn` |
| 替换模块 | 整个模块导出用假实现代替 | `vi.mock` |
| 拦截全局 | 固定全局对象（fetch、定时器、localStorage） | `vi.stubGlobal`、`vi.useFakeTimers` |

- **spy** 包装原方法：可记录调用，必要时再决定是否调用原实现。
- **模块 mock** 用于把重依赖从单元测试里整体拿掉；代价是 mock 与真实实现可能漂移。
- **全局拦截**固定网络与时钟：测试不真实等待、不真实发请求，速度快且结果稳定。

### fake timers 的纪律

```
vi.useFakeTimers()        之后：setTimeout/setInterval 由假时钟接管
vi.advanceTimersByTimeAsync(ms)   推进时间并跑到期回调
vi.useRealTimers()        必须恢复，否则污染后续用例
```

- 假时钟下测试不会真实等待，用例毫秒级跑完；但异步回调要配合 `advanceTimersByTimeAsync` 才会执行。
- 假时钟与 mock 都要配对清理：`beforeEach` 启用、`afterEach` 恢复，避免用例间状态残留。

### 覆盖率的盲区

覆盖率统计的是"代码有没有被执行到"，分三类：

- **行覆盖**：某行语句是否跑到。
- **分支覆盖**：if/else、短路逻辑的每个分支是否走到。
- **函数覆盖**：函数是否被调用过。

**覆盖率 100% 不等于测试正确**：跑到了不代表断言了；边界值、异常路径、返回值正确性可能完全没验。凑覆盖率的常见做法是只调用不断言，数字好看但线上照样出 bug。

### DevTools 断点类型与 console 之外的手段

| 断点类型 | 触发条件 | 适用场景 |
| --- | --- | --- |
| 行断点 | 执行到指定行 | 已知可疑代码位置 |
| 条件断点 | 满足表达式才暂停 | 循环里只在特定值时停下 |
| 异常断点 | 抛错时自动暂停 | 找不到报错入口 |
| DOM 断点 | 指定属性/子树被改动 | 排查谁改了元素 |
| 事件断点 | 指定事件触发时停下 | 追踪事件链路 |

- 除了 `console.log`：Source 面板的 watch 观察表达式、Scope 看当前作用域变量、Call Stack 还原调用链。
- 压缩代码难断点时，先确认 source map 是否加载、是否用的开发构建。
- 异步问题靠日志定位往往慢：异常断点 + 调用栈通常比反复加打印更快。

## 二、动手：给含 setTimeout 与 fetch 的模块写 vitest 用例

```js
// notify.js
export function delayedGreeting(name, delayMs) {
  return new Promise((resolve) => {
    setTimeout(() => resolve(`hi, ${name}`), delayMs);
  });
}

export async function fetchUser(id, fetchImpl = fetch) {
  const res = await fetchImpl(`http://api.internal/users/${id}`);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return res.json();
}
```

```js
// notify.test.js
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { delayedGreeting, fetchUser } from './notify.js';

describe('delayedGreeting', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('延迟到点后返回问候语', async () => {
    const pending = delayedGreeting('robin', 500);
    await vi.advanceTimersByTimeAsync(500);
    await expect(pending).resolves.toBe('hi, robin');
  });
});

describe('fetchUser', () => {
  it('把响应解析成用户对象，并带上正确请求地址', async () => {
    const fakeFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ id: 1, name: 'robin' }),
    }));

    const user = await fetchUser(1, fakeFetch);

    expect(user).toEqual({ id: 1, name: 'robin' });
    expect(fakeFetch).toHaveBeenCalledWith('http://api.internal/users/1');
  });

  it('响应状态码失败时抛出错误', async () => {
    const fakeFetch = vi.fn(async () => ({ ok: false, status: 500 }));
    await expect(fetchUser(2, fakeFetch)).rejects.toThrow('HTTP 500');
  });
});
```

```bash
# 依赖：项目已安装 vitest（npm i -D vitest）
npx vitest run
```

**观察点**：fake timers 下用例不真实等待 500ms；`toHaveBeenCalledWith` 能确认请求地址拼对了；失败分支单独成一条用例，覆盖状态码非成功的路径。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 测试卡在等待 setTimeout / 网络 | 用了真实时钟与真实网络 | 接 fake timers，注入 mock fetch |
| mock 之后其他用例行为异常 | 桩未恢复、状态残留 | `afterEach` 恢复 timers 与 spy |
| 覆盖率 100% 线上仍出 bug | 只执行没断言，边界值缺失 | 补断言、边界值与异常路径 |
| 单测全绿，集成时接口对不上 | mock 与真实实现漂移 | 补少量契约/集成测试 |
| 断点打在压缩代码上无法对应 | source map 未加载 | 检查 sourcemap 与是否开发构建 |
| 异步报错抓不到调用栈 | 异常断点未覆盖异步 | DevTools 异常断点配置 |
| 用例间数据互相污染 | 共享可变状态未隔离 | 准备与清理挪进 beforeEach/afterEach |

## 四、五个坑

1. **mock 网络层却不测真实契约**：接口字段变了，测试照样全绿。
2. **fake timers 忘记恢复**：后续用例时间错乱，现象随机难复现。
3. **把覆盖率当正确性指标**：补空断言凑百分比，掩盖真实盲区。
4. **把复杂组件整体当单元测**：边界太宽，断言碎、重构必改测试。
5. **只靠浏览器手点验证**：没有自动化回归，改动靠运气兜底。

## 五、检查清单

```text
[ ] 纯函数直接测，外部依赖通过注入点替换
[ ] 每个用例断言可观察结果（返回值、调用参数、错误）
[ ] fake timers 与 spy 在 afterEach 配对恢复
[ ] 网络请求用桩函数固定返回，不真实发请求
[ ] 失败、边界值、异常分支都有对应用例
[ ] 覆盖率数字之外，抽查断言是否真正校验了内容
[ ] 关键链路保留少量集成/契约测试约束 mock 漂移
```
