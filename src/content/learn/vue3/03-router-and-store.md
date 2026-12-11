---
title: 路由与状态：vue-router 与 Pinia 的正确姿势
module: 熟练篇
summary: 前端路由到底劫持了什么、为什么刷新 404、Pinia 为什么比 Vuex 简单、状态该放哪一层。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「vue3」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

单页应用里，点击链接不刷新整页，由前端路由把路径映射到组件；跨页面复用的数据放进状态管理。这一章讲 vue-router 的守卫与懒加载、`useRoute`/`useRouter` 的边界，Pinia 的 setup 式 store 与 `storeToRefs`，全局状态与本地状态的分界，以及刷新后状态丢失怎么处理。组件通信在组件章节，这里聚焦路由与状态。

### 前端路由劫持了什么

浏览器地址变化默认会请求服务器整页刷新；前端路由劫持了历史记录与地址变化，在本地把路径解析成组件，不再向服务器要整页。`history` 模式好看但刷新要服务器回退到入口页，否则会 404；`hash` 模式用 `#` 分段，刷新天然落到同一入口。

### 路由守卫

```
全局守卫：在路由跳转前后做登录校验、重定向
路由守卫：挂在单条路由元信息上做专属判断
组件内守卫：组件内响应进入离开时机
```

守卫返回值决定放行、重定向还是取消；守卫里异步拉用户信息要处理失败分支。守卫顺序是全局前置、路由前置、组件内、全局后置，改动跳转逻辑先理清落在哪一层。

### 懒加载与打包

路由组件按需加载，进入对应路径才下载该 chunk，首屏体积更小。把组件导入写成动态导入形式，构建时拆成独立分包；配合加载提示与错误兜底。首屏路由懒加载收益最大，次级页面按需拆包。

### useRoute 与 useRouter 的边界

`useRoute` 拿到当前路由对象（路径、参数、查询），是只读快照；`useRouter` 拿到路由实例，用来编程式跳转。组件里取参数用 `useRoute`，不要把路由对象直接当响应式源反复解构；跳转用 `router.push`/`replace`。两者职责分开：一个读当前位置，一个驱动导航。

### Pinia setup 式 store

```
defineStore 传入 setup 函数，内部用 ref/computed 定义状态与方法
storeToRefs 取出保持响应式的状态引用，避免直接解构丢响应性
```

setup 式 store 直接写组合式语法，状态、计算、动作内聚在一处；从 store 解构状态必须过 `storeToRefs`，方法可直接解构。Pinia 不需要 Vuex 那样的 mutation 层，动作里直接改状态。

### 全局状态与本地状态分界

组件私有状态留在组件内；跨组件共享、需要多处读取或持久化的数据进 store。不要把所有数据都塞全局：仅本页使用的表单、展示态放本地，避免 store 臃肿、状态互相污染。判断标准：换一个入口还需不需要这份数据。

### 刷新丢失的状态处理

store 默认存在内存，刷新页面后重建，内存状态丢失。需要保留的状态走持久化：把关键状态同步到本地存储或会话存储，启动时回填；会话类状态随登录态重置。后端可查的数据优先重新拉取，而不是全量依赖前端存储。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 前端路由 | 本地把路径映射到组件，不整页刷新 |
| 路由守卫 | 跳转前后执行校验与重定向的钩子 |
| 懒加载 | 路由组件按需下载分包 |
| useRoute | 读当前路由参数与查询 |
| useRouter | 编程式驱动导航跳转 |
| storeToRefs | 保持响应式地取出 store 状态 |
| 全局状态 | 跨组件共享、需持久化的数据 |
| 本地状态 | 组件私有、不共享的展示与表单态 |

合格路由状态用法与乱用的差别在守卫分层、参数只读、store 解构保响应、状态分全局本地、刷新有回填：

- 合格：守卫按层级校验，参数用 useRoute 读，跳转用 useRouter，store 状态过 storeToRefs，私有态留组件，持久化状态启动回填。
- 不合格：守卫逻辑堆满跳转处，直接解构 store 丢响应性，什么都塞全局，刷新后依赖内存不回填。

**底线：路由映射组件、守卫分层校验；useRoute 读、useRouter 跳；Pinia 用 setup store，状态经 storeToRefs；跨页共享才进全局；持久化状态启动回填。**

## 二、动手：守卫 + 持久化 + 路由懒加载

1. 配置路由与懒加载：

```js
import { createRouter, createWebHistory } from 'vue-router'

const routes = [
  { path: '/login', component: () => import('@/views/Login.vue') },
  { path: '/home', component: () => import('@/views/Home.vue'), meta: { auth: true } }
]

const router = createRouter({ history: createWebHistory(), routes })
```

动态导入写法让对应组件成为独立分包；`meta` 标记需要登录的路由。

2. 写全局前置守卫：

```js
router.beforeEach((to) => {
  const user = useUserStore()
  if (to.meta.auth && !user.loggedIn) {
    return { path: '/login', query: { redirect: to.fullPath } }
  }
  return true
})
```

守卫里先判断目标是否需要登录，未登录重定向登录页并带回原路径；放行返回 true。

3. 在组件里读参数与跳转：

```js
import { useRoute, useRouter } from 'vue-router'

const route = useRoute()
const router = useRouter()
const id = route.params.id

function goBack() {
  router.push('/home')
}
```

`route` 读当前参数，`router` 驱动跳转；不要解构整个 route 对象。

4. 写 setup 式 store 并持久化：

```js
import { defineStore } from 'pinia'
import { ref } from 'vue'

export const useUserStore = defineStore('user', () => {
  const token = ref(localStorage.getItem('token') || '')
  const loggedIn = ref(!!token)

  function setToken(t) {
    token.value = t
    loggedIn.value = true
    localStorage.setItem('token', t)
  }
  return { token, loggedIn, setToken }
})
```

启动时从本地存储回填 token；登录成功后同步写入存储。

5. 组件内取状态保响应式：

```js
import { storeToRefs } from 'pinia'
const user = useUserStore()
const { loggedIn } = storeToRefs(user)
```

直接解构 `user.loggedIn` 会丢响应性，必须经 `storeToRefs`；动作方法可直接从 store 取。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 刷新页面路由 404 | history 模式服务器未回退入口 | 核对服务器是否把未知路径回退到入口页 |
| 守卫跳转死循环 | 重定向目标又触发守卫 | 检查守卫条件与目标路由是否互斥 |
| 首屏包体积过大 | 路由组件未懒加载 | 改为动态导入，核对分包是否生成 |
| 组件取到旧参数 | 直接解构 route 对象 | 用 useRoute 实时读取 params 与 query |
| store 解构后页面不更新 | 未用 storeToRefs | 状态经 storeToRefs 取出，方法可直接解构 |
| 刷新后登录态丢失 | 内存状态未持久化 | 关键状态同步本地存储并启动回填 |
| 全局 store 臃肿混乱 | 本地状态误塞进全局 | 按跨页共享标准拆分私有与全局状态 |
| 守卫异步拉用户失败 | 未处理加载失败分支 | 补失败重定向与错误兜底 |

## 四、五个坑

1. **history 模式不做服务器回退**
   现象：刷新二级路径报 404。
   原因：服务器把路径当真实文件请求，未回退到前端入口。
   怎么避免：配置服务器把未知路径回退到入口页，或评估用 hash 模式。

2. **直接解构 store 状态**
   现象：状态变了界面不更新。
   原因：解构出的普通值脱离了响应式引用。
   怎么避免：状态用 storeToRefs 取出，动作方法可直接解构。

3. **把私有状态塞进全局 store**
   现象：store 越来越大，页面间状态互相影响。
   原因：没按跨页共享标准划分状态归属。
   怎么避免：仅本页使用的表单与展示态留组件内，跨页共享才进 store。

4. **守卫里漏处理异步失败**
   现象：拉用户信息超时后卡在空白页。
   原因：守卫只写成功分支，未处理失败。
   怎么避免：异步守卫补失败重定向与兜底，超时按未登录处理。

5. **刷新后依赖内存状态不回填**
   现象：刷新后页面显示未登录或数据为空。
   原因：store 状态只在内存，未持久化。
   怎么避免：需保留的状态写本地存储，启动时回填，可查数据重新拉取。

## 五、检查清单

```
[ ] 说得出前端路由劫持历史记录与地址变化的原理
[ ] 理解 history 与 hash 模式刷新 404 的差别
[ ] 会用全局守卫做登录校验与重定向
[ ] 知道守卫顺序与返回值的作用
[ ] 会用动态导入做路由懒加载分包
[ ] 分得清 useRoute 读参数与 useRouter 驱动跳转
[ ] 会写 setup 式 Pinia store 定义状态与动作
[ ] 会用 storeToRefs 保持状态响应式
[ ] 能划分全局状态与组件本地状态的边界
[ ] 有练习目录，敢写守卫、懒加载与持久化回填的最小示例
```
