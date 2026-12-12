---
title: 路由与状态：vue-router 与 Pinia 的正确姿势（手把手）
module: 熟练篇
summary: 从"点链接跳转正常，刷新就 404"讲起，先讲清前端路由到底劫持了什么、history 与 hash 的差别、状态该放哪一层，再动手配一个三段路由（含动态参数与守卫）、写一个 Pinia store 并解释为什么它比 Vuex 简单，最后把刷新 404 用 nginx 与静态托管两种方式修好。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：需要 Node 18+ 与已有 Vue 3 项目；验证"刷新 404"需要一个能配回退的静态服务器——① nginx（Rocky `dnf install nginx`、Ubuntu/Debian `apt install nginx`，`systemctl enable --now nginx`）；② `npx vite preview`（自带 SPA 回退，最省事）。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Vue 3 项目 | 见第 1 章第 0 步 |
| vue-router 4 / pinia | 本章安装 |
| nginx（可选） | 验证回退配置 |

```bash
cd ~/vue-lab/reactive-demo 2>/dev/null || { echo "先按第 1 章建项目"; exit 1; }
npm i vue-router@4 pinia > /dev/null 2>&1
npm ls vue-router pinia --depth=0 2>/dev/null | tail -3
# 预期：vue-router@4.x.x 与 pinia@2.x/3.x
```

## 一、先弄懂：路由是三件事

### 前端路由到底做了什么

| 事 | 说明 |
| --- | --- |
| 拦截跳转 | `history.pushState` 改地址栏，不发请求 |
| 匹配组件 | 用路径匹配路由表，渲染对应组件 |
| 监听后退 | `popstate` 事件重算 |

**所以刷新会 404**：浏览器真的向服务器请求 `/learn/01`，服务器上并没有这个文件。

### history vs hash

| 模式 | 地址 | 刷新 404 | 需要服务端配合 |
| --- | --- | --- | --- |
| history | `/learn/01` | **会** | 要回退到 `index.html` |
| hash | `/#/learn/01` | 不会 | 不需要 |

### 状态放哪一层

| 状态 | 放哪 |
| --- | --- |
| 输入框、展开收起 | 组件内 `ref` |
| 父子共享 | props / emit |
| 跨页共享（用户、购物车） | Pinia |
| 服务端数据 | Pinia + 请求封装（带缓存策略） |
| 能用 URL 表达的（筛选、分页） | **query 参数**，别放 store |

## 二、动手 A：三段路由 + 动态参数 + 守卫

### 第 1 步：路由表

```bash
mkdir -p src/views src/router
cat > src/views/Home.vue <<'EOF'
<template>
  <div>
    <h2>首页</h2>
    <p>下面三个链接分别演示：静态、动态参数、需要登录。</p>
    <ul>
      <li><RouterLink to="/about">/about（静态）</RouterLink></li>
      <li><RouterLink to="/user/7?tab=profile">/user/7?tab=profile（动态 + query）</RouterLink></li>
      <li><RouterLink to="/admin">/admin（需要登录）</RouterLink></li>
    </ul>
  </div>
</template>
EOF

cat > src/views/About.vue <<'EOF'
<template>
  <div>
    <h2>关于</h2>
    <p>这是一个静态路由页面。</p>
    <button @click="$router.back()">返回</button>
  </div>
</template>
EOF

cat > src/views/User.vue <<'EOF'
<template>
  <div>
    <h2>用户详情</h2>
    <p>路径参数 id = <b>{{ route.params.id }}</b></p>
    <p>查询参数 tab = <b>{{ route.query.tab || '（未指定）' }}</b></p>
    <p>
      <button @click="goTab('profile')">切到 profile</button>
      <button @click="goTab('orders')">切到 orders</button>
    </p>
    <p class="hint">用 query 表达"当前标签页"，刷新和分享都能还原</p>
  </div>
</template>

<script setup>
import { useRoute, useRouter } from 'vue-router';
const route = useRoute();
const router = useRouter();

function goTab(tab) {
  // 只改 query，不新增历史记录（replace）
  router.replace({ query: { ...route.query, tab } });
}
</script>

<style scoped>.hint { color: #9aa4b2; font-size: 13px; }</style>
EOF

cat > src/views/Admin.vue <<'EOF'
<template>
  <div>
    <h2>管理后台</h2>
    <p>只有登录后才能看到这里。</p>
    <button @click="logout">退出登录</button>
  </div>
</template>

<script setup>
import { useRouter } from 'vue-router';
import { useAuth } from '../stores/auth.js';
const auth = useAuth();
const router = useRouter();

function logout() {
  auth.logout();
  router.push('/');
}
</script>
EOF

cat > src/views/NotFound.vue <<'EOF'
<template>
  <div>
    <h2>404</h2>
    <p>没有这个页面：{{ $route.fullPath }}</p>
    <RouterLink to="/">回首页</RouterLink>
  </div>
</template>
EOF

cat > src/router/index.js <<'EOF'
import { createRouter, createWebHistory } from 'vue-router';
import Home from '../views/Home.vue';
import { useAuth } from '../stores/auth.js';

const routes = [
  { path: '/', name: 'home', component: Home },
  { path: '/about', name: 'about', component: () => import('../views/About.vue') },   // 懒加载
  { path: '/user/:id(\\d+)', name: 'user', component: () => import('../views/User.vue') },  // 只要数字
  {
    path: '/admin',
    name: 'admin',
    component: () => import('../views/Admin.vue'),
    meta: { requiresAuth: true },
  },
  { path: '/:pathMatch(.*)*', name: 'notFound', component: () => import('../views/NotFound.vue') },
];

const router = createRouter({
  history: createWebHistory(),
  routes,
  scrollBehavior(to, from, saved) {
    return saved || { top: 0 };
  },
});

router.beforeEach((to) => {
  const auth = useAuth();
  if (to.meta.requiresAuth && !auth.isLoggedIn) {
    return { path: '/about', query: { redirect: to.fullPath } };   // 未登录就去 about 并记录来源
  }
  return true;
});

export default router;
EOF
echo ok
# 预期：三个视图 + 路由表写入
```

### 第 2 步：Pinia store（顺手把 auth 做了）

```bash
mkdir -p src/stores
cat > src/stores/auth.js <<'EOF'
import { defineStore } from 'pinia';
import { ref, computed } from 'vue';

export const useAuth = defineStore('auth', () => {
  const user = ref(null);                     // 状态
  const isLoggedIn = computed(() => !!user.value);   // getter

  function login(name) { user.value = { name, at: Date.now() }; }
  function logout() { user.value = null; }

  return { user, isLoggedIn, login, logout };
});
EOF

cat > src/main.js <<'EOF'
import { createApp } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import router from './router/index.js';
import './style.css';

createApp(App).use(createPinia()).use(router).mount('#app');
EOF

cat > src/App.vue <<'EOF'
<template>
  <main class="wrap">
    <nav class="nav">
      <RouterLink to="/">首页</RouterLink>
      <RouterLink to="/about">关于</RouterLink>
      <RouterLink to="/user/1">用户 1</RouterLink>
      <RouterLink to="/admin">后台</RouterLink>
      <span class="spacer" />
      <button v-if="!auth.isLoggedIn" @click="auth.login('水冰月')">模拟登录</button>
      <span v-else>已登录：{{ auth.user.name }}<button @click="auth.logout()">退出</button></span>
    </nav>
    <RouterView />
  </main>
</template>

<script setup>
import { useAuth } from './stores/auth.js';
const auth = useAuth();
</script>

<style>
body { margin: 0; background: #0f1115; }
.wrap { font-family: system-ui; color: #e6e8ee; padding: 24px; max-width: 760px; }
.nav { display: flex; gap: 12px; align-items: center; padding-bottom: 12px; border-bottom: 1px solid #2a2f3a; }
.nav a { color: #9aa4b2; text-decoration: none; }
.nav a.router-link-active { color: #ff8a3d; }
.spacer { flex: 1; }
button { font: inherit; padding: 4px 10px; border: 0; border-radius: 6px; background: #232833; color: #e6e8ee; cursor: pointer; margin-left: 8px; }
</style>
EOF
sleep 3
curl -s -o /dev/null -w 'app=%{http_code}\n' http://localhost:5173/
# 预期：app=200；导航栏可点，/admin 未登录会被挡到 about
```

### 第 3 步：验证四种行为

| 操作 | 预期 |
| --- | --- |
| 点 `/user/1` | 显示 id=1 |
| 手改地址成 `/user/abc` | 落到 404（正则不许非数字） |
| 未登录点"后台" | 跳到 `/about?redirect=/admin` |
| 点"模拟登录"再点后台 | 进入 Admin |

## 三、动手 B：为什么 Pinia 比 Vuex 简单

### 第 1 步：同一个计数器，两种写法

```bash
cat > src/stores/counter.js <<'EOF'
import { defineStore } from 'pinia';
import { ref, computed } from 'vue';

export const useCounter = defineStore('counter', () => {
  const n = ref(0);
  const double = computed(() => n.value * 2);
  function inc(step = 1) { n.value += step; }
  return { n, double, inc };
});
EOF

cat > src/components/PiniaDemo.vue <<'EOF'
<template>
  <div class="box">
    <h2>Pinia 计数器</h2>
    <p>n = {{ c.n }}，double = {{ c.double }}</p>
    <button @click="c.inc()">+1</button>
    <button @click="c.inc(5)">+5</button>
    <button @click="c.$reset?.() || (c.n = 0)">重置</button>
    <p class="hint">打开 Vue Devtools → Pinia，能看到 state 与 action 调用记录</p>
  </div>
</template>

<script setup>
import { useCounter } from '../stores/counter.js';
const c = useCounter();
</script>

<style scoped>
.box { background: #1b1f27; padding: 16px; border-radius: 10px; font-family: system-ui; color: #e6e8ee; margin-top: 16px; }
button { font: inherit; padding: 6px 12px; margin-right: 8px; border: 0; border-radius: 6px; background: #ff8a3d; cursor: pointer; }
.hint { color: #9aa4b2; font-size: 13px; }
</style>
EOF
echo ok
# 预期：store 与演示组件写入（在路由页面里引入可见）
```

| 对比项 | Vuex 4 | Pinia |
| --- | --- | --- |
| 概念数 | state / getters / mutations / actions / modules | state / getters / actions |
| 改状态 | 必须 `commit` mutation | 直接改，或调 action |
| 类型推断 | 要手写 | 天然推断 |
| 模块 | 嵌套 modules + namespaced | 一个 store 一个文件，扁平 |
| devtools | 有 | 有，且更好读 |

### 第 2 步：解构 store 的正确姿势

```bash
cat > src/components/StoreDestructure.vue <<'EOF'
<template>
  <div class="box">
    <h2>解构 store 别丢响应性</h2>
    <p>直接解构（会丢）：{{ n }}</p>
    <p>storeToRefs（推荐）：{{ n2 }}</p>
    <button @click="inc">+1</button>
  </div>
</template>

<script setup>
import { storeToRefs } from 'pinia';
import { useCounter } from '../stores/counter.js';

const c = useCounter();
const { n } = c;                     // 丢了响应性，页面上不会变
const { n: n2 } = storeToRefs(c);    // 保留响应性

function inc() { c.inc(); }
</script>

<style scoped>
.box { background: #1b1f27; padding: 16px; border-radius: 10px; font-family: system-ui; color: #e6e8ee; margin-top: 16px; }
button { font: inherit; padding: 6px 12px; border: 0; border-radius: 6px; background: #232833; color: #e6e8ee; cursor: pointer; }
</style>
EOF
echo ok
# 预期：组件写入
```

**规则**：从 store 解构**状态**要用 `storeToRefs`；解构**方法**直接拿没问题（方法本身不带状态）。

## 四、动手 C：修掉刷新 404

### 第 1 步：先复现

```bash
npm run build > build.log 2>&1; tail -3 build.log
npx vite preview --port 4174 > preview.log 2>&1 &
sleep 4
curl -s -o /dev/null -w 'root=%{http_code}\n' http://127.0.0.1:4174/
curl -s -o /dev/null -w 'deep=%{http_code}\n' http://127.0.0.1:4174/user/1
# 预期：root=200；deep 在 vite preview 里通常也是 200（它自带回退）
```

再试一个**没有回退**的服务器，就能看到真实症状：

```bash
cd dist && python3 -m http.server 4175 > /dev/null 2>&1 &
sleep 2
curl -s -o /dev/null -w 'root=%{http_code}\n' http://127.0.0.1:4175/
curl -s -o /dev/null -w 'deep=%{http_code}\n' http://127.0.0.1:4175/user/1
# 预期：root=200；deep=404 ← 这就是用户看到的"刷新就白屏/404"
```

### 第 2 步：nginx 回退配置（生产常用）

```bash
cat > spa.conf <<'EOF'
server {
    listen 8080;
    server_name _;
    root /var/www/wild-demo;       # 换成你的 dist 目录
    index index.html;

    # 带 hash 的静态资源长缓存
    location /assets/ {
        expires 1y;
        add_header Cache-Control "public, immutable";
        try_files $uri =404;
    }

    # 其它路径一律回退到 index.html，交给前端路由
    location / {
        try_files $uri $uri/ /index.html;
    }
}
EOF
cat spa.conf | head -12
# 预期：打印配置（关键行是 try_files $uri $uri/ /index.html）
```

| 托管方式 | 怎么配回退 |
| --- | --- |
| nginx | `try_files $uri $uri/ /index.html` |
| GitHub Pages | 放一个 `404.html` 复制 `index.html` |
| 对象存储（OSS/S3） | 配"404 页面指向 index.html" |
| Netlify / Vercel | 自带，或加 `_redirects` 规则 |

### 第 3 步：部署到子路径要改两处

```bash
cat > vite.subpath.config.js <<'EOF'
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  base: '/app/',          // ① 资源前缀
  plugins: [vue()],
});
EOF

cat > router-subpath.js <<'EOF'
import { createRouter, createWebHistory } from 'vue-router';

// ② 路由 base 必须与 vite base 一致
const router = createRouter({
  history: createWebHistory('/app/'),
  routes: [],
});
export default router;
EOF
node -e "console.log('base 不一致的症状：白屏 + 控制台一堆 404 /assets/xxx.js')"
# 预期：打印常见症状
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 刷新 404 | 服务端没配回退 | `try_files` |
| 白屏 + 资源 404 | `base` 不一致 | vite base 与 router base |
| `router-link-active` 不亮 | 路径没匹配 | 用 `exact-active` 或检查嵌套 |
| 守卫里拿不到 store | Pinia 未安装 | `main.js` 顺序：use(pinia) 在前 |
| 直接改 store 状态页面不更新 | 解构丢了响应性 | `storeToRefs` |
| 返回上一页数据丢失 | 数据只放组件内 | 提 store 或写 query |

## 六、五个坑

1. **把筛选条件放 store 不放 query**
   现象：分享链接打不开同样视图。
   怎么避免：能进 URL 的进 URL。

2. **守卫里 `next()` 与 `return` 混用**
   现象：跳转两次、行为诡异。
   怎么避免：只用 `return` 风格。

3. **`import` 服务器组件到路由却不懒加载**
   现象：首屏包偏大。
   怎么避免：`() => import()`。

4. **`base` 只改了一处**
   现象：子路径部署白屏。
   怎么避免：vite `base` 与 router `createWebHistory(base)` 同时改。

5. **用 store 存"能被 URL 表达"的状态**
   现象：刷新丢失、无法分享。
   怎么避免：query 参数。

## 七、本章要点与练习

**要点**

- 前端路由靠 `pushState`，刷新 404 是服务端缺回退；
- history 要配 `try_files`，hash 不需要；
- 能进 URL 的状态放 query，跨页业务状态放 Pinia；
- Pinia 只有 state/getters/actions，改状态不必 commit；
- 解构 store 状态用 `storeToRefs`。

**练习**

1. 给 `/user/:id` 加"上一篇/下一篇"，用 `router.push` 保持 query。
2. 把守卫改成"未登录跳登录页，登录后回原页"，用 `redirect` 参数实现。
3. 用 `router.beforeEach` 加一个"页面标题跟随路由"的逻辑。
4. 把 `spa.conf` 里的 `expires 1y` 去掉，观察刷新后资源是否变慢（缓存对比）。
5. 把项目部署到 `/app/` 子路径，故意只改 vite base，记录白屏报错原文。
