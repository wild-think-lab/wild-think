---
title: 路由与状态：vue-router 与 Pinia 的正确姿势
module: 熟练篇
summary: 前端路由到底劫持了什么、为什么刷新 404、Pinia 为什么比 Vuex 简单、状态该放哪一层。
minutes: 50
---

## 一、先弄懂它是什么

**前端路由没有请求服务器，它只改 URL 并切换组件。**

```
history 模式：pushState 改路径 → 监听 popstate → 渲染对应组件
hash 模式：改 # 后面的部分 → 监听 hashchange（不需要服务器配合）
```

**这解释了"刷新页面 404"**：`/learn/linux/` 这个路径服务器上不存在，必须配置"所有路径回退到 index.html"。

```
Nginx: try_files $uri $uri/ /index.html;
GitHub Pages: 复制 404.html 为 index.html（或用 hash 模式）
```

**部署在子路径（如 `/wild-think/`）时必须设 base**：

```js
createRouter({ history: createWebHistory(import.meta.env.BASE_URL), routes })
```

否则所有跳转都会跑到域名根目录，线上全 404。

### 路由守卫的执行顺序

```
全局 beforeEach → 路由独享 beforeEnter → 组件内 beforeRouteEnter
（离开：beforeRouteLeave → 全局 beforeEach）
```

**用途**：未登录跳登录页、权限不足跳 403，都写在全局守卫里，避免每个页面复制。

### 三种状态该放哪

```
组件内部状态   → ref（只影响自己）
父子共享       → props / emit
跨页面共享     → Pinia
服务端数据     → 请求库缓存（不要塞进全局 store）
```

**判据**："这个数据刷新后要恢复吗？" 要 → 持久化到 localStorage；不要 → 只放内存 store。

### Pinia 比 Vuex 简单在哪

| 维度 | Vuex | Pinia |
| --- | --- | --- |
| 模块 | 嵌套 modules | 多个 defineStore，天然扁平 |
| 变更 | 必须 commit mutation | 直接改 state |
| TS 支持 | 手写类型 | 自动推导 |
| 组件外使用 | 麻烦 | `useStore()` 直接可用 |

```js
export const useUserStore = defineStore('user', {
  state: () => ({ token: '', name: '' }),
  getters: { logged: (s) => !!s.token },
  actions: { async login(payload) { /* ... */ } },
});
```

**setup 语法（更推荐）**：

```js
export const useUserStore = defineStore('user', () => {
  const token = ref('');
  const logged = computed(() => !!token.value);
  async function login(p) { token.value = await api.login(p); }
  return { token, logged, login };
});
```

### 持久化与 SSR 的坑

```
localStorage 只在浏览器存在 → 在 setup 顶层读取会在 SSR 报错
写法：在 onMounted 或 if (import.meta.env.SSR === false) 里读
```

## 二、动手：守卫 + 持久化 + 路由懒加载

```js
// router/index.js
import { createRouter, createWebHistory } from 'vue-router';
import { useUserStore } from '@/stores/user';

const routes = [
  { path: '/', component: () => import('@/views/Home.vue') },
  { path: '/login', component: () => import('@/views/Login.vue'), meta: { public: true } },
  { path: '/dashboard', component: () => import('@/views/Dashboard.vue') },
  { path: '/:pathMatch(.*)*', component: () => import('@/views/NotFound.vue') },
];

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes,
  scrollBehavior: () => ({ top: 0 }),
});

router.beforeEach((to) => {
  const user = useUserStore();
  if (!to.meta.public && !user.logged) {
    return { path: '/login', query: { redirect: to.fullPath } };
  }
});

router.afterEach((to) => { document.title = to.meta.title || 'App'; });

export default router;
```

```js
// stores/user.js
import { defineStore } from 'pinia';
import { ref } from 'vue';

export const useUserStore = defineStore('user', () => {
  const token = ref(localStorage.getItem('token') || '');
  const setToken = (t) => { token.value = t; localStorage.setItem('token', t); };
  const logout = () => { token.value = ''; localStorage.removeItem('token'); };
  return { token, setToken, logout };
});
```

```bash
npm run dev
# 访问 /dashboard 未登录 → 跳 /login?redirect=/dashboard
# 登录后回到原页面
```

**观察点**：`/:pathMatch(.*)*` 兜底路由必须有，否则未匹配路径是空白页；`import()` 让每个页面单独成 chunk，首屏只加载首页。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 刷新 404 | 服务器未回退 index.html | Nginx `try_files` / 404.html |
| 子路径部署全 404 | 未设 base | `createWebHistory(BASE_URL)` |
| 登录后不跳回原页 | 没带 `redirect` | 守卫里传 `to.fullPath` |
| 状态刷新丢失 | 未持久化 | localStorage/后端 |
| SSR 报 `localStorage is not defined` | 在 setup 顶层读 | onMounted 内读 |
| store 数据被误改 | 直接改 state 未走 action | 约定 mutation 集中在 action |

## 四、五个坑

1. **把服务端数据全塞进全局 store**：缓存失效与并发请求立刻乱套。
2. **守卫里做异步请求却不 return**：路由先跳走再校验，白跑一次。
3. **懒加载组件命名冲突**：同名 chunk 覆盖，加 `webpackChunkName` 或目录前缀。
4. **`$route` 上做 watch 解决一切**：应改为 `onBeforeRouteUpdate`。
5. **登录态只看 localStorage**：token 过期未校验，接口全 401。

## 五、检查清单

```
[ ] history 模式配套服务器回退规则
[ ] base 与部署子路径一致
[ ] 全局守卫 + 兜底 404 路由
[ ] 状态分层清楚：组件 / Pinia / 服务端缓存
[ ] 持久化读写放在挂载后
[ ] 页面级组件全部懒加载
```
