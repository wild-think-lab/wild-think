---
title: Vue 3 的响应式：ref 与 reactive 凭什么自动更新
module: 入门篇
summary: Proxy 拦截了哪些操作、track 与 trigger 怎么配对、为什么解构会丢响应性，讲清原理再用 API。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「vue3」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

**Vue 3 的响应式没有任何魔法，就是"读的时候记录依赖，写的时候通知依赖"。**

```
reactive(obj) → new Proxy(obj, { get, set, deleteProperty, ... })
  get  → track（把当前正在执行的副作用记到该 key 的依赖表里）
  set  → trigger（把该 key 的副作用全部重新执行）
```

### ref 与 reactive 的边界

| API | 存的是什么 | 能否整体替换 | 解构是否保留响应性 |
| --- | --- | --- | --- |
| `ref(x)` | `{ value: x }` 包装对象 | 可以（`r.value = 新对象`） | 否，解构出的是普通值 |
| `reactive(x)` | Proxy 代理原对象 | 不能，换了就丢代理 | 否，解构出原始值 |

```js
const r = ref(0);
r.value++;                 // 通过 .value 访问才被追踪

const s = reactive({ n: 0 });
s.n++;                     // 直接属性访问
// const { n } = s;        // 解构后 n 是普通数字，不再响应
```

判据：模板没更新，先查是否解构了响应式对象，或整体替换了 reactive。基本类型用 ref，对象用 reactive；JS 里 ref 必须 `.value`，模板里自动解包。

### effect 依赖收集与触发

```
组件渲染函数 = 一个 effect（会收集依赖）
数据变 → 对应 effect 进调度队列 → 微任务批量刷新（同一 tick 多次改只渲染一次）
```

连改三次只渲染一次，是调度器把更新合并了。依赖只在 effect 执行期间被读取时收集，effect 外读不会进依赖表。

### watch 与 watchEffect 差别

| 函数 | 依赖收集 | 时机 |
| --- | --- | --- |
| `computed` | 自动 | 懒求值加缓存 |
| `watch` | 显式指定源 | 源变化后回调，可拿新旧值 |
| `watchEffect` | 自动（执行时收集） | 立即执行一次再监听 |

```js
const double = computed(() => r.value * 2);
watch(r, (v, old) => {}, { deep: true });
watchEffect(() => console.log(r.value));
```

判据：需要新旧值对比用 watch；不需要、只想自动跟随用 watchEffect。

### shallowRef 的使用场景

`reactive` 是深层代理，访问嵌套对象时惰性建代理；代价是深层对象全部被代理。大列表、第三方大对象、不需要深层响应的数据，用 `shallowRef` 只代理顶层，配合 `markRaw` 标记不转代理，避免性能塌方。

### 失去响应性的三种写法

```
① 解构：const { n } = reactive(obj)，拿到普通原始值
② 整体替换 reactive：obj = { ... }，换的是变量不是代理
③ 用副本/拷贝：把对象展开或深拷贝后赋给新变量，脱离代理
```

改法：解构用 `toRefs`；整体替换改用 ref；需要保留引用就别拷贝原代理对象。

一套合格的响应式理解与一套不合格的，差别在收集触发清楚、API 边界分明、丢响应能定位：

- 合格：ref/reactive 按类型选，解构用 toRefs，大对象用 shallowRef，watch 按需选，丢响应先查解构与替换。
- 不合格：解构 reactive 当响应式用，整体替换代理，ref 忘 .value，第三方大对象也深层代理。

**底线：读时收集写时触发；基本类型 ref、对象 reactive；解构用 toRefs；大对象 shallowRef；watch 要新旧值、watchEffect 自动跟随。**

## 二、动手：手写一个最小响应式

1. 写最小 track/trigger/reactive/effect：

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
  targetMap.get(target)?.get(key)?.forEach((eff) => eff());
}

function reactive(obj) {
  return new Proxy(obj, {
    get(t, k, recv) { track(t, k); return Reflect.get(t, k, recv); },
    set(t, k, v, recv) { const ok = Reflect.set(t, k, v, recv); trigger(t, k); return ok; },
  });
}

function effect(fn) { activeEffect = fn; fn(); activeEffect = null; }

const state = reactive({ n: 0 });
effect(() => console.log('render', state.n));
state.n = 1;
state.n = 2;
```

```
$ node mini-reactivity.mjs
render 0
render 1
render 2
```

预期：输出 `render 0 / 1 / 2`，与 Vue 的读时收集、写时触发同构；effect 外读对象不进依赖表。

2. 对照三种丢响应写法：

```js
const s = reactive({ n: 0 });
const { n } = s;          // ① 解构：n 是普通数字
// s = { n: 1 };          // ② 整体替换：丢代理
const copy = { ...s };    // ③ 展开副本：脱离代理
```

预期：改 `n`、`copy` 都不触发 effect；改用 `toRefs(s)` 保持引用，或整体替换改用 ref。

3. 观察 watch 与 watchEffect 触发差异：`watch` 只在源变化时回调并给新旧值，`watchEffect` 立即跑一次再收集；大列表数据用 `shallowRef` 只追顶层，避免深层代理开销。

**演练要求**：能说清 track/trigger 配对；ref/reactive 边界分清；解构用 toRefs；watch 与 watchEffect 按是否需要新旧值选；大对象用 shallowRef；三种丢响应写法能改回。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 改了数据视图不动 | 解构/丢代理/用了非响应式副本 | 是否 .value、是否 reactive 原对象 |
| 深层修改不响应 | 用了 shallowRef/markRaw | API 选择是否应为 reactive |
| computed 不更新 | 依赖的源不是响应式 | 依赖链上的 ref/reactive |
| 视图更新两次 | 同一 tick 未合并（跨 await） | nextTick 后观察更新批次 |
| 内存增长 | 大量深层 reactive 对象未释放 | 是否应改 shallowRef |
| 大列表卡顿 | 深层代理开销 | shallowRef + markRaw |
| watchEffect 漏依赖 | 依赖收集跨越 await | 异步前先同步读完依赖 |
| ref 在 JS 里取值是对象 | 忘记 .value | 模板自动解包、JS 必须手动 |

## 四、五个坑

1. **const { a } = reactive(obj)**
   现象：解构出的值改了不触发更新。
   原因：解构拿到普通原始值，脱离代理。
   怎么避免：需要解构用 `toRefs`，保留 ref 引用。

2. **整体替换 reactive**
   现象：重新赋值后视图不更新。
   原因：换的是变量，不是原代理对象。
   怎么避免：整体替换改用 ref，`r.value = 新对象`。

3. **把 ref 当普通值在 JS 里用**
   现象：读到的是包装对象而不是值。
   原因：忘了 JS 侧 `.value`，模板才自动解包。
   怎么避免：JS 代码统一 `.value`，组件模板内才省略。

4. **第三方大对象也 reactive**
   现象：全部属性被代理，大列表性能塌方。
   原因：深层代理遍历整个对象。
   怎么避免：大对象用 shallowRef，必要处 markRaw 标记不转代理。

5. **watchEffect 里跨 await 收集依赖**
   现象：异步后再读的源变化不触发。
   原因：依赖收集在 await 之前已结束。
   怎么避免：同步阶段读完依赖，异步写不放在收集路径里。

## 五、检查清单

```
[ ] 基本类型用 ref，对象用 reactive
[ ] 需要解构时用 toRefs
[ ] ref 在 JS 侧访问带 .value
[ ] 不需要深层响应用 shallowRef / markRaw
[ ] 派生值用 computed，不在模板算重逻辑
[ ] watch 需要新旧值，watchEffect 自动跟随
[ ] 整体替换用 ref，不替换 reactive 代理
[ ] 大列表避免深层代理
[ ] watchEffect 依赖在同步阶段读完
[ ] 丢响应先查解构、替换与副本三种写法
```
