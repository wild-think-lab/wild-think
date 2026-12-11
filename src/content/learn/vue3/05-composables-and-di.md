---
title: 组合式 API 进阶：composable、清理与依赖注入
module: 进阶篇
summary: 讲清 composable 本质、ref 解构丢响应式、副作用清理时机与 provide/inject 的使用边界。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「vue3」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

把 composable 想成可复用的功能套件：把一段带状态与副作用的逻辑从组件里抽出来，像搭积木一样在多个组件里拼装；套件要用完拆干净，留下的定时器、监听、订阅都要回收。依赖注入则是跨层级传递共享上下文，避免一层一层 props 透传。

一句话定义：本章讲 composable 抽离判据与返回约定、`onScopeDispose`/`onUnmounted` 清理副作用、`provide/inject` 的 key 设计与默认值、`shallowRef` 与响应式开销、composable 内异步与取消、测试方式。边界：不讲响应式系统底层实现。

### composable 的本质与抽离判据

composable 是一个函数，内部用响应式状态与生命周期钩子封装可复用逻辑，返回状态与操作方法。抽离判据：同一逻辑在两个以上组件出现，或组件内状态与副作用复杂到影响可读性；只是单次使用的局部变量不必硬抽。命名以 `use` 开头，函数内建立的状态随调用独立，多次调用互不串扰。抽离后组件只负责视图与调用，逻辑集中在 composable 里便于测试与复用。

### 返回约定与响应式保持

composable 返回响应式引用或方法，不要把 ref 直接解构出去——解构会丢掉响应式，需要保持响应式时返回 ref 本身，或用 `toRefs` 拆包。返回值命名清晰：状态用名词，操作用动词。内部状态不对外暴露可变引用让外部随意改，暴露必要的方法封装变更。组合多个 composable 时，依赖关系在函数内组装，组件只调顶层入口。

### 副作用清理时机

定时器、事件监听、订阅、连接这类副作用必须在作用域结束时回收。`onUnmounted` 在组件卸载时清理；`onScopeDispose` 在 effect scope 结束时触发，适用于独立 composable 与被多次调用的场景。清理动作要幂等：重复解绑、停止定时不会报错。监听窗口大小、鼠标位置这类全局事件，组件销毁后不摘除会持续触发回调，造成内存泄漏与逻辑串扰。

### provide/inject 的 key 与默认值

`provide` 把依赖提供给后代，`inject` 跨层级取用，省去 props 逐层透传。key 用独立常量或符号定义，避免字符串重名冲突；inject 给默认值与类型约定，缺提供者时回退到默认实现。provide 的值若需响应式，提供 ref 或 computed，不要提供普通对象后指望深层响应。依赖注入适合主题、配置、服务实例这类跨层共享；强耦合的显式 props 仍比隐式 inject 更易追踪。

### shallowRef 与响应式开销

`ref` 对对象做深度响应式代理，`shallowRef` 只在 `.value` 替换时触发，内部属性变化不触发。大对象、表格数据、外部库实例用 `shallowRef` 可避免深度代理的开销；需要改内部属性时手动触发 `.value` 替换。响应式不是越深越好：深层代理在大对象上有遍历与代理成本，按数据规模选择 ref 与 shallowRef。`reactive` 适合对象整体，`shallowRef` 适合大块只读或外部管理的数据。

### 异步、取消与测试方式

composable 内的异步要处理取消：组件卸载后回调不应再写状态，用取消标记或 AbortController 在清理时中止。异步竞态按最新一次结果处理，过期响应丢弃。测试 composable 时在独立作用域调用，断言返回状态与方法行为，模拟定时器与事件；清理钩子在测试结束触发，验证无残留监听。可复用逻辑脱离组件后，测试面更集中，不必挂载完整组件。

## 二、动手：useMouse、useInterval 与一个故意泄漏的对照版

1. 写一个鼠标位置 composable：

监听全局 mousemove，返回坐标，卸载时摘除监听。

```js
import { ref, onScopeDispose } from 'vue'

export function useMouse() {
  const x = ref(0)
  const y = ref(0)
  function onMove(e) { x.value = e.clientX; y.value = e.clientY }
  window.addEventListener('mousemove', onMove)
  onScopeDispose(() => window.removeEventListener('mousemove', onMove))
  return { x, y }
}
```

```vue
<script setup>
const { x, y } = useMouse()
</script>
```

监听在作用域结束时摘除；多次调用各自独立，坐标不串扰。

2. 写一个定时计数 composable：

用 interval 周期更新计数，清理时停止定时器。

```js
import { ref, onScopeDispose } from 'vue'

export function useInterval(step = 1000) {
  const count = ref(0)
  const timer = setInterval(() => { count.value++ }, step)
  onScopeDispose(() => clearInterval(timer))
  return { count }
}
```

清理动作幂等；组件卸载后定时器不再触发回调。

3. 对照一个故意泄漏的版本：

只加监听不清理，观察反复挂载卸载后回调累积。

```js
// 反例：缺少 onScopeDispose 清理
export function useLeak() {
  const log = ref(0)
  window.addEventListener('resize', () => { log.value++ })
  return { log }
}
```

```text
# 对照现象
# 反复挂载卸载后，resize 回调数量累积，log 增长异常快
# 补上 removeEventListener 后回调随卸载回收
```

泄漏多发生在全局事件、定时器与订阅未在结束时回收。

4. 用 provide/inject 传主题配置：

key 用独立常量，inject 给默认值，提供响应式引用。

```js
// keys.js
export const themeKey = Symbol('theme')
```

```js
// 祖先组件
import { provide, ref } from 'vue'
import { themeKey } from './keys'
const theme = ref('dark')
provide(themeKey, theme)
```

```js
// 后代组件
import { inject } from 'vue'
import { themeKey } from './keys'
const theme = inject(themeKey, ref('light'))
```

提供 ref 保持响应式；缺提供者时回退默认值，key 用符号避免重名。

5. 给 composable 写独立测试：

在作用域内调用，断言状态变化与清理行为。

```text
# 测试要点
# 调用 useMouse/useInterval，模拟事件或快进时间，断言 count 与坐标
# 结束作用域后触发清理，断言监听与定时器已回收
# 异步 composable 模拟卸载，断言过期回调不再写状态
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 解构后状态不更新 | ref 被解构丢了响应式 | 返回 ref 或用 toRefs，核对返回约定 |
| 卸载后回调仍触发 | 事件/定时器/订阅未清理 | 查 onScopeDispose/onUnmounted 是否回收副作用 |
| 多次调用状态互相串扰 | 状态建在函数外部或共享单例 | 确认状态在函数内部建立，每次调用独立 |
| 大对象更新卡顿 | 深度响应式代理开销过大 | 评估改用 shallowRef，手动替换 .value 触发 |
| 后代拿不到注入值 | key 不一致或缺默认值 | 核对 provide/inject 的 key 与 inject 默认值 |
| 卸载后异步回调写状态 | 异步未处理取消 | 用取消标记或 AbortController，清理时中止 |
| composable 难以测试 | 逻辑与组件视图耦合 | 抽离后在独立作用域断言状态与方法行为 |

## 四、五个坑

1. **把 ref 解构出去丢响应式**
   现象：模板里值不变，状态更新不反映到视图。
   原因：返回时直接解构 ref，丢失引用绑定。
   怎么避免：返回 ref 本身，或用 toRefs 拆包后再使用。

2. **全局事件不做清理**
   现象：反复挂载卸载后回调累积，内存占用上升。
   原因：监听只加不摘，缺少作用域结束回收。
   怎么避免：在 onScopeDispose/onUnmounted 里解绑，清理动作幂等。

3. **provide 普通对象指望深层响应**
   现象：后代改配置不触发更新。
   原因：提供的是普通对象，不是 ref/computed。
   怎么避免：provide 响应式引用，inject 取 ref 并给默认值。

4. **大对象一律用深度 ref**
   现象：表格或大块数据更新时代理遍历卡顿。
   原因：深度响应式在大对象上代理成本过高。
   怎么避免：大块数据用 shallowRef，改属性后手动替换 .value。

5. **composable 内异步不取消**
   现象：组件卸载后晚到的响应继续写已销毁状态。
   原因：缺少取消标记或控制器，过期回调照常执行。
   怎么避免：清理时中止异步，过期结果丢弃，不写已卸载状态。

## 五、检查清单

```text
[ ] 抽离判据清晰：复用两次以上或逻辑复杂影响可读性才抽 composable
[ ] composable 以 use 命名，状态在函数内建立，多次调用互不串扰
[ ] 返回 ref 或方法，解构不丢响应式，对外变更走封装方法
[ ] 定时器、事件监听、订阅在 onScopeDispose/onUnmounted 回收
[ ] 清理动作幂等，重复解绑与停止定时不报错
[ ] provide/inject 用独立 key 或符号，inject 给默认值与类型约定
[ ] provide 响应式引用，后代更新能触发视图
[ ] 大对象与外部库实例评估 shallowRef，控制深度代理开销
[ ] 异步 composable 有取消机制，卸载后过期回调不再写状态
[ ] composable 可在独立作用域测试，断言状态、方法与清理行为
```
