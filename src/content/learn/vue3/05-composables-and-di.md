---
title: 组合式 API 进阶：composable、清理与依赖注入
module: 进阶篇
summary: 讲清 composable 本质、ref 解构丢响应式、副作用清理时机与 provide/inject 的使用边界。
minutes: 50
---

## 一、先弄懂它是什么

**composable 不是框架注入的新魔法，它就是一个普通函数：内部建响应式状态、注册副作用，再把状态和方法返回给调用方。**

```
组件 setup
  └─ const { x, y } = useMouse()
        ├─ 内部 ref(x) / ref(y)
        ├─ addEventListener 注册监听
        ├─ onUnmounted 注册清理
        └─ return { x, y }
组件卸载 → onUnmounted 回调统一执行，监听被移除
```

每次调用 composable 都会得到一份独立状态，这是它和选项式 mixin 的根本区别：mixin 把选项混入同一个组件实例，命名容易冲突；composable 是函数调用，状态隔离、来源可追溯。

### ref 解构为什么会丢响应式

```
ref(0)  →  { value: 0 }            包装对象，更新靠 .value
const n = ref(0)
const a = n                        // a 拿到包装对象，仍响应式
const { value } = n                // 解构出当时的原始值 0，断开联系
```

- `ref` 是带 `.value` 的包装对象；模板里自动解包只对 setup 作用域顶层的 ref 生效。
- 把 ref 直接解构出去，拿到的是那一刻的原始值，后续 `.value` 再变，解构出来的变量不会跟着变。
- `reactive` 对象同理：解构出的属性是普通副本。要保留响应式，用 `toRefs` 把对象每个属性转成 ref 再解构。

### 副作用由谁创建，就由谁清理

| 副作用 | 注册方式 | 清理方式 |
| --- | --- | --- |
| 定时器 | `setInterval` / `setTimeout` | `clearInterval` / `clearTimeout` |
| 事件监听 | `addEventListener` | `removeEventListener` |
| 订阅 | `store.subscribe` / 总线订阅 | 调用返回的 unsubscribe |
| watch | `watch(...)` | 调用返回的 stop 句柄 |
| 请求 | fetch / XHR | `AbortController` 取消 |

`onMounted`、`onUnmounted` 这类钩子必须在 setup 的同步执行期调用，此时组件实例上下文是绑定好的。在 `setTimeout`、Promise 回调里再调用钩子，会拿到空实例上下文并报警告。

**清理责任的划分原则：谁在 composable 内部创建了副作用，谁就在同一个 composable 里注册 `onUnmounted` 清理**，调用方不用重复清理；嵌套调用的多个 composable 共享当前组件实例上下文，卸载时各自的清理钩子依次执行。

不清理的直接后果：组件反复挂载卸载后，监听器和定时器只增不减（内存泄漏）；组件已经卸载，回调还在改已销毁实例上的状态，出现幽灵回调和控制台告警。

### provide/inject 解决逐层透传

```
App ── theme ──> Page ──> Layout ──> Header ──> Button
props 方案：每一层都要声明、转发，中间层只是过路管道
provide/inject：App 直接 provide，Button 直接 inject
```

- 适合跨层级稳定共享的配置：主题、语言、尺寸、当前登录用户的只读信息。
- key 用 `Symbol` 生成，避免不同模块字符串撞名；`inject` 第二个参数给默认值，防止上层没 provide 时拿到 `undefined`。
- 注入响应式数据时，建议在 provide 侧用 `readonly` 包一层暴露，深层组件只通过暴露的方法修改，避免子层直接改坏上层状态。
- 频繁变化、需要派生计算或持久化的业务数据，不该走依赖注入，用 Pinia。

### 几种共享手段的边界

| 手段 | 适用场景 | 边界 |
| --- | --- | --- |
| props / emit | 直接父子、数据契约显式 | 层级深了就变成逐层透传 |
| provide / inject | 跨层配置、主题类静态信息 | 隐式依赖，追溯链路不直观 |
| Pinia | 跨页面业务状态、需要缓存与持久化 | 不要把临时表单状态塞进去 |
| composable 内 ref | 组件本地逻辑复用 | 模块级变量会变成全局单例 |

**三条判据**：第一，composable 里需要共享给所有实例的数据，不能写成模块级 ref，那会变成全局单例；第二，`inject` 拿到 ref 后在脚本里取值仍要写 `.value`，只有模板自动解包；第三，composable 在普通工具函数（非组件 setup 上下文）里调用生命周期钩子，不会自动绑定组件，必须确认调用位置在 setup 同步期内。

## 二、动手：useMouse、useInterval 与一个故意泄漏的对照版

```js
// composables/useMouse.js
import { ref, onUnmounted } from 'vue'

export function useMouse() {
  const x = ref(0)
  const y = ref(0)
  function onMove(e) { x.value = e.clientX; y.value = e.clientY }
  window.addEventListener('mousemove', onMove)
  onUnmounted(() => window.removeEventListener('mousemove', onMove))
  return { x, y }
}
```

```js
// composables/useInterval.js
import { ref, onUnmounted } from 'vue'
export function useInterval(callback, delay) {
  const tick = ref(0)
  const timer = setInterval(() => {
    tick.value += 1
    callback(tick.value)
  }, delay)
  onUnmounted(() => clearInterval(timer))
  return { tick }
}
```

```vue
<!-- components/MouseLeak.vue：故意不清理，用于对照演示 -->
<script setup>
import { ref, onMounted } from 'vue'

const x = ref(0)
const y = ref(0)

onMounted(() => {
  function onMove(e) { x.value = e.clientX; y.value = e.clientY }
  window.addEventListener('mousemove', onMove)
  // 故意不注册 onUnmounted，也不 removeEventListener
})
</script>

<template>
  <p>泄漏版坐标：{{ x }}, {{ y }}</p>
</template>
```

```vue
<!-- components/MountToggle.vue：安全版直接用 useMouse，反复挂载/卸载对照 -->
<script setup>
import { ref } from 'vue'
import { useMouse } from '@/composables/useMouse'
import MouseLeak from '@/components/MouseLeak.vue'
const safe = useMouse()
const showSafe = ref(true)
const showLeak = ref(true)
</script>

<template>
  <button type="button" @click="showSafe = !showSafe">安全版 挂载/卸载</button>
  <p v-if="showSafe">安全版：{{ safe.x }}, {{ safe.y }}</p>
  <button type="button" @click="showLeak = !showLeak">泄漏版 挂载/卸载</button>
  <MouseLeak v-if="showLeak" />
</template>
```

```js
// keys/theme.js —— Symbol key 避免跨模块撞名
export const ThemeKey = Symbol('theme')
```

```vue
<!-- App.vue：provide 主题，方法暴露修改入口 -->
<script setup>
import { provide, ref } from 'vue'
import { ThemeKey } from '@/keys/theme'
const theme = ref('dark')
provide(ThemeKey, {
  theme,
  toggle: () => { theme.value = theme.value === 'dark' ? 'light' : 'dark' },
})
</script>
```

```vue
<!-- Header.vue：inject 主题，给默认值兜底 -->
<script setup>
import { inject } from 'vue'
import { ThemeKey } from '@/keys/theme'

const injected = inject(ThemeKey, { theme: { value: 'light' }, toggle: () => {} })
</script>

<template>
  <p>当前主题：{{ injected.theme.value }}</p>
  <button type="button" @click="injected.toggle()">切换主题</button>
</template>
```

```bash
npm install
npm run dev
```

**观察点**：在浏览器控制台用 `getEventListeners(window)` 查看 `mousemove` 监听；反复挂载/卸载安全版后监听数始终是 1，泄漏版每卸载一次再挂载就多出一个，只增不减。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 组件卸载后回调还在改状态并告警 | 定时器/监听未清理 | composable 内是否注册了 `onUnmounted` |
| 解构出来的值在模板里不更新 | ref 或 reactive 被直接解构 | 是否需要 `toRefs` 保留包装对象 |
| inject 拿到 `undefined` | key 拼写不一致、层级中断、未给默认值 | provide 与 inject 的 Symbol 是否同一个 |
| 报 “onUnmounted is called when there is no active component” | 在异步回调或普通函数里调钩子 | 钩子是否在 setup 同步期调用 |
| 两个实例改一个，另一个跟着变 | composable 内用了模块级 ref | 状态是否写在函数外部 |
| 组件卸载后 watch 还在触发 | 未保存 watch 返回的 stop 句柄 | 是否调用了返回的 stop |
| 深层组件把 provide 的对象改坏 | 暴露时没包 readonly | provide 侧是否限制了写入入口 |

## 四、五个坑

1. **把 composable 当 mixin 复制粘贴进组件**：逻辑散落在多个组件里，副作用清理点各不相同，泄漏排查找不到源头。
2. **解构 ref/reactive 当普通变量用**：丢掉包装对象，模板和脚本里的值都不再联动，且现象隐蔽难查。
3. **只注册监听和定时器，不注册清理**：反复进出页面后内存持续上涨，回调操作已销毁的实例。
4. **provide 直接传可变对象，深层随手改**：状态写入路径不可追溯，问题定位要翻整条组件链。
5. **在 Promise 或 setTimeout 回调里调生命周期钩子**：当前没有组件实例上下文，钩子静默失效或报警告。

## 五、检查清单

```text
[ ] composable 内部的副作用都在 onUnmounted 里注册了清理
[ ] 解构 reactive 对象前先用 toRefs 保留响应式
[ ] watch 保存返回的 stop 句柄并在卸载时调用
[ ] provide 的跨层数据用 Symbol 作 key，inject 给了默认值
[ ] 暴露给下层的响应式数据按需包 readonly，修改走暴露的方法
[ ] 模块级变量只用于真正的全局单例，实例状态写在函数内部
```
