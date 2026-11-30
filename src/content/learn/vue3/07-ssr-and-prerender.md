---
title: SSR 与预渲染：hydration、同构限制与 SSG
module: 进阶篇
summary: 讲清 CSR/SSR/SSG 取舍、hydration 阶段、mismatch 成因、同构限制与 Nuxt 取数预渲染。
minutes: 50
---

## 一、先弄懂它是什么

**SSR 不是服务器每次都跑完整应用，而是首屏把组件渲染成 HTML 字符串发给浏览器，客户端再在这份已有 DOM 上接管。**

```
CSR：浏览器下载空壳 HTML → 下载 JS → 执行应用 → 请求数据 → 渲染
SSR：服务器渲染组件成 HTML 字符串 → 浏览器先看到内容 → 下载 JS → hydration 接管
SSG：构建期把页面渲染成静态 HTML → 每次请求直接返回文件
```

### 三种产物的取舍

| 维度 | CSR | SSR | SSG |
| --- | --- | --- | --- |
| 首屏可见 | 慢，依赖 JS 执行完 | 快，HTML 直出 | 最快，静态文件 |
| SEO | 弱，依赖爬虫执行 JS | 好，内容在 HTML 里 | 好，内容在 HTML 里 |
| 服务器成本 | 低，纯静态托管 | 高，每次请求渲染 | 低，静态托管 |
| 内容更新 | 实时 | 实时 | 需重新构建 |
| 典型场景 | 后台系统、重交互应用 | 内容门户、电商详情 | 文档站、博客、营销页 |

### SSR 两阶段与 hydration mismatch

第一阶段在服务端：组件执行一次，输出 HTML 字符串；第二阶段在浏览器：HTML 先被解析显示，Vue 下载后复用已有 DOM，绑定事件、建立响应式连接，这个过程叫 hydration。hydration 要求服务端和客户端渲染出的标签结构、属性尽量一致。

```
hydration 不重建 DOM：
  服务端 HTML：<div><p>正文</p></div>
  浏览器复用同一棵 DOM，只补事件监听与响应式绑定
  对比 CSR：JS 执行后从零创建整棵 DOM
```

服务端取数结果会随 HTML 序列化下发，客户端激活时直接复用，避免二次请求；序列化数据里不能放函数、浏览器对象这类无法序列化的内容。

```
服务端渲染结果：<p>当前时间：10:00:01</p>
客户端 hydration：<p>当前时间：10:00:03</p>  ← 文本不一致，告警 mismatch
```

mismatch 的典型成因：

- 时间戳、随机数在两端各算一次，结果天然不同；
- 代码访问了浏览器专属 API（`window`、`document`、`navigator`、`localStorage`），服务端没有；
- 服务端与客户端请求到的数据不同（鉴权态、缓存、接口超时、时区差异）；
- 条件渲染依赖端专属信息（视口宽度、设备类型、鼠标位置）；
- 日期、数字格式化在两端时区或语言环境下输出不同。

出现 mismatch 时，开发环境控制台会告警，严重时 hydration 失败，事件绑定不上，页面看起来能看但点不动。

### 同构限制：哪些代码两端都跑

- 服务端环境没有 `window`、`document`、`navigator`、`localStorage`、`location` 这类浏览器对象；
- 组合式 API 的 setup 函数体在服务端和客户端各执行一次；选项式的 `beforeCreate`、`created` 也在服务端跑，`mounted` 及之后的钩子只在浏览器跑；
- 第三方库若在模块顶层访问浏览器 API，SSR 阶段就会崩溃，需要确认其 SSR 兼容性，或延迟到浏览器侧加载；
- 浏览器专属逻辑放进 `onMounted`，或用 `ClientOnly` 包裹，只在客户端渲染；
- 取数要走框架提供的服务端可执行入口（Nuxt 的 `useAsyncData` / `useFetch`），数据随 HTML 一起序列化下发，客户端复用，避免首屏 HTML 里没有正文。

### SSG 的适用边界

SSG 在构建期把页面渲染成静态 HTML，适合内容相对固定的站点：文档、博客、产品介绍。代价是内容变更必须重新构建部署；个性化、实时性强的页面（按用户渲染、频繁变动的仪表盘）不适合 SSG。

**三条判据**：第一，hydration 对齐的是标签结构与属性，纯交互行为（事件、动画）在 hydration 后才生效，不要在服务端阶段假设 DOM 已可操作；第二，只在浏览器工作的组件（地图、图表、富文本编辑器）必须放 `ClientOnly` 或挂载后加载；第三，首屏 SEO 依赖的内容必须在服务端渲染阶段就拿到，放在 `onMounted` 里取数的内容不会出现在直出 HTML 中。

## 二、动手：复现"服务端访问 window 报错"，再用 onMounted 与 ClientOnly 修掉

```vue
<!-- pages/index.vue（反例：setup 顶层访问 window，SSR 阶段直接报错） -->
<script setup>
// 错误写法：setup 在服务端也会执行，此时没有 window
const width = window.innerWidth
</script>

<template>
  <p>视口宽度：{{ width }}</p>
</template>
```

```vue
<!-- pages/index.vue（修正版：浏览器 API 放到 onMounted 里读取） -->
<script setup>
import { ref, onMounted } from 'vue'

const width = ref(0)

onMounted(() => {
  width.value = window.innerWidth
})
</script>

<template>
  <p>视口宽度：{{ width }}</p>
</template>
```

```vue
<!-- 只能在浏览器渲染的重型组件，用 ClientOnly 包裹并给占位 -->
<template>
  <ClientOnly>
    <MapChart />
    <template #fallback>
      <p>图表加载中…</p>
    </template>
  </ClientOnly>
</template>
```

```vue
<!-- pages/articles.vue：服务端取数，数据随 HTML 下发，客户端复用 -->
<script setup>
const { data } = await useFetch('https://api.internal/articles')
</script>

<template>
  <article v-for="item in data" :key="item.id">
    <h2>{{ item.title }}</h2>
    <p>{{ item.summary }}</p>
  </article>
</template>
```

```bash
npm install nuxt vue
nuxi dev
# 构建期预渲染静态页面：
nuxi generate
```

**观察点**：反例在终端 SSR 日志里报 `window is not defined`；修正版首屏 HTML 中宽度为 0，hydration 完成后才填入真实视口值，控制台无 mismatch 告警；`useFetch` 拿到的正文出现在直出 HTML 里，查看页面源码即可看到。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 报 `window is not defined` / `document is not defined` | setup 顶层访问浏览器 API | 浏览器对象是否放进 onMounted |
| 控制台 hydration mismatch 告警 | 两端渲染结果不一致 | 时间、随机数、接口数据、时区差异 |
| 查看源码首屏 HTML 没有正文 | 数据在 onMounted 里取 | 是否改用 useAsyncData/useFetch |
| 页面能看但按钮点不动 | hydration 失败，DOM 结构被破坏 | 服务端与客户端标签是否一致 |
| 图表/地图库在 SSR 阶段崩溃 | 第三方库顶层依赖浏览器环境 | 是否用 ClientOnly 延迟到客户端 |
| SSG 页面更新后线上仍是旧内容 | 未重新构建部署 | 是否重新执行 generate 并发布产物 |
| 读 localStorage 在 SSR 报错 | 顶层读取浏览器存储 | 是否判断 SSR 环境或移到挂载后 |

## 四、五个坑

1. **setup 顶层直接用 window/document/localStorage**：服务端没有这些对象，首屏渲染直接崩。
2. **用 Date.now() 或 Math.random() 决定渲染内容**：两端各算一次，结果必然不一致，触发 mismatch。
3. **服务端与客户端请求到不同数据**：鉴权态、缓存、超时或时区差异导致直出内容与接管后内容对不上。
4. **把只能浏览器跑的组件直接塞进 SSR 页面**：第三方库初始化时访问 DOM，SSR 阶段崩溃，应 ClientOnly 隔离。
5. **用 SSR 渲染纯交互重型页面**：服务器渲染成本高、收益低，这类后台应用更适合 CSR。

## 五、检查清单

```text
[ ] 按 SEO、更新频率、服务器成本选定 CSR/SSR/SSG 方案
[ ] 浏览器专属 API 放在 onMounted 或 ClientOnly 内访问
[ ] 服务端取数走 useAsyncData/useFetch，状态随 HTML 下发
[ ] 排查 mismatch 时逐项核对时间、随机数、接口数据、时区与格式化
[ ] 第三方浏览器库确认 SSR 兼容性，必要时延迟加载
[ ] SSG 内容变更有对应的重新构建与部署流程
```
