---
title: Vue 3 的响应式：ref 与 reactive 凭什么自动更新
module: 入门篇
summary: Proxy 拦截了哪些操作、track 与 trigger 怎么配对、为什么解构会丢响应性，讲清原理再用 API。
minutes: 50
---

## 一、先弄懂它是什么

**Vue 3 的响应式没有任何魔法，就是"读的时候记录依赖，写的时候通知依赖"。**

```
reactive(obj) → new Proxy(obj, { get, set, deleteProperty, ... })
  get  → track（把当前正在执行的副作用记到该 key 的依赖表里）
  set  → trigger（把该 key 的副作用全部重新执行）
```

**两个 API 的差别只在"能不能换成别的值"**：

| API | 存的是什么 | 能否整体替换 | 解构是否保留响应性 |
| --- | --- | --- | --- |
| `ref(x)` | `{ value: x }` 包装对象 | 可以（`r.value = 新对象`） | 否（解构出的是普通值） |
| `reactive(x)` | Proxy 代理原对象 | 不能（换了就丢代理） | 否（解构出的原始值） |

```js
const r = ref(0);
r.value++;                 // 通过 .value 访问才被追踪

const s = reactive({ n: 0 });
s.n++;                     // 直接属性访问
// const { n } = s;        // 解构后 n 是普通数字，不再响应
```

**判据**："模板里没更新" → 你把响应式对象解构了，或者整体替换了 reactive。

### 副作用（effect）与调度

```
组件渲染函数 = 一个 effect（会收集依赖）
数据变 → 对应 effect 被放进调度队列 → 微任务里批量刷新（同一 tick 多次改只渲染一次）
```

**这解释了"连改三次只渲染一次"**：Vue 的调度器把更新合并了。

### 深度监听与懒执行

```
reactive 是深层的：访问嵌套对象时，get 时再对子对象建立代理（惰性递归）
所以"改深层属性也能响应"，但代价是"深层对象全部被代理"
```

### 三个工具函数

```js
import { computed, watch, watchEffect } from 'vue';

const double = computed(() => r.value * 2);         // 派生值，缓存
watch(r, (v, old) => {}, { deep: true });           // 显式监听
watchEffect(() => console.log(r.value));            // 自动收集依赖
```

| 函数 | 依赖收集 | 时机 |
| --- | --- | --- |
| `computed` | 自动 | 懒求值 + 缓存 |
| `watch` | 显式指定源 | 变化后回调 |
| `watchEffect` | 自动（执行时收集） | 立即执行一次再监听 |

## 二、动手：手写一个最小响应式

```js
// mini-reactivity.mjs
let activeEffect = null;
const targetMap = new WeakMap();

function track(target, key) {
  if (!activeEffect) return;
  let depsMap = targetMap.get(target);
  if (!depsMap) targetMap.set(target, (depsMap = new Map()));
  let dep = depsMap.get(key);
  if (!dep) depsMap.set(key, (dep = new Set()));
  dep.add(activeEffect);
}

function trigger(target, key) {
  const dep = targetMap.get(target)?.get(key);
  if (dep) dep.forEach((eff) => eff());
}

function reactive(obj) {
  return new Proxy(obj, {
    get(t, k, recv) { track(t, k); return Reflect.get(t, k, recv); },
    set(t, k, v, recv) { const ok = Reflect.set(t, k, v, recv); trigger(t, k); return ok; },
  });
}

function effect(fn) {
  activeEffect = fn;
  fn();                 // 首次执行，顺便收集依赖
  activeEffect = null;
}

const state = reactive({ n: 0 });
effect(() => console.log('render', state.n));
state.n = 1;
state.n = 2;
```

```bash
node mini-reactivity.mjs
```

**观察点**：输出 `render 0 / render 1 / render 2`，与 Vue 的"读时收集、写时触发"完全同构。再试着在 effect 里 `console.log(state)` 外面读一次，验证依赖只在 effect 内部被收集。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 改了数据视图不动 | 解构 / 丢代理 / 用了非响应式副本 | 是否 `.value`、是否 `reactive` 原对象 |
| 深层修改不响应 | 用了 `shallowRef`/`markRaw` | API 选择 |
| computed 不更新 | 依赖的源不是响应式 | 依赖链 |
| 视图更新两次 | 同一 tick 未合并（跨 await） | 用 `nextTick` 观察 |
| 内存增长 | 大量 `reactive` 深层对象 + 未释放 | 用 `shallowRef` 装大对象 |
| 大列表卡顿 | 深层代理开销 | `shallowRef` + `markRaw` |

## 四、五个坑

1. **`const { a } = reactive(obj)`**：解构即失去响应性，用 `toRefs`。
2. **整体替换 reactive**：`obj = {...}` 换的是变量，不是代理。
3. **把 `ref` 当普通值传**：模板里自动解包，JS 里必须 `.value`。
4. **对第三方大对象 `reactive`**：全部属性被代理，性能塌方；用 `shallowRef` + `markRaw`。
5. **在 `watchEffect` 里做异步写**：依赖收集跨越 await 会漏。

## 五、检查清单

```
[ ] 基本类型用 `ref`，对象用 `reactive`
[ ] 需要解构时用 `toRefs`
[ ] 不需要深层响应用 `shallowRef` / `markRaw`
[ ] 派生值一律 `computed`，不在模板里算重逻辑
[ ] 依赖外部大对象前先问"真的需要响应吗"
```
