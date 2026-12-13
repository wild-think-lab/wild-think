---
title: SSR 与预渲染：hydration、同构限制与 SSG（手把手）
module: 进阶篇
summary: 从"首屏白屏 2 秒，SEO 抓不到内容"讲起，先讲清 CSR/SSR/SSG 三者谁在什么时候生成 HTML、hydration 在做什么、为什么会出现 mismatch，再动手用 Node + vue/server-renderer 真渲染一段 HTML、踩三个同构坑并修好、最后写一个把路由预渲染成静态文件的脚本。
minutes: 135
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：需要 Node 18+ 与已有 Vue 3 项目（含 `vue` 与 `@vue/server-renderer`）。Rocky/CentOS 8+：`dnf module install nodejs:20`；Ubuntu 22.04 自带 Node 12 跑不了 Vite，需 NodeSource/nvm；Debian 12 自带 Node 18 可用；CentOS 7 必须 NodeSource。`@vue/server-renderer` 随 `vue` 一起装，不必单独找包。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Node 18+ | 起渲染服务 |
| Vue 3 项目 | 见第 1 章第 0 步 |

```bash
cd ~/vue-lab/reactive-demo 2>/dev/null || { echo "先按第 1 章建项目"; exit 1; }
node -e "console.log('server-renderer:', require('./node_modules/@vue/server-renderer/package.json').version)"
# 预期：3.x.x（若报错，执行 npm i @vue/server-renderer）
```

### 装法与发行版差异（Node 与包管理器）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Node 20 | 先加 NodeSource 源：`curl -fsSL https://rpm.nodesource.com/setup_20.x \| bash -` 再 `yum install -y nodejs` | `dnf module install nodejs:20` | 22.04 自带 Node 12 不够，用 nvm 或 NodeSource：`curl -fsSL https://deb.nodesource.com/setup_20.x \| sudo -E bash - && sudo apt install -y nodejs` | 12 自带 Node 18 可用；要 20 用 NodeSource |
| 装 pnpm | `npm i -g pnpm` | 同左 | 同左 | 同左 |
| 换 npm 源 | `npm config set registry https://registry.npmmirror.com` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 自带 Node 太老且 `dnf module` 不存在，必须走 NodeSource 或 nvm；Ubuntu 22.04 自带 Node 12 装不了 vite 5 / vue 3.4 的新特性，务必升到 18+ 再动手。

## 一、先弄懂：三种渲染谁在何时生成 HTML

### 生成时机表

| 模式 | HTML 何时生成 | 首屏 | SEO | 服务器成本 |
| --- | --- | --- | --- | --- |
| CSR | 浏览器里 JS 跑完 | 慢（白屏） | 差 | 无 |
| SSR | 每次请求时服务端生成 | 快 | 好 | 高 |
| SSG | 构建时生成一次 | 最快（CDN 直出） | 最好 | 零 |

### 三种模式的完整链路

```text
CSR： 请求 → 空 HTML → 下载 JS → 执行 → 渲染
SSR： 请求 → 服务端渲染出 HTML → 浏览器显示 → 下载 JS → hydration（接管事件）
SSG： 构建 → 生成一堆 HTML → 请求直接返回文件 → hydration
```

### hydration 到底在干什么

| 服务器给的 | 浏览器要做的 |
| --- | --- |
| 一段静态 HTML | 复用这些 DOM，不重建 |
| 没有事件监听 | 把监听"挂"上去 |
| 没有响应式 | 建立响应式关联 |

**mismatch**：两边渲染结果不一致 → Vue 只能丢掉服务端 DOM 重建 → 白屏一闪 + 控制台警告。

## 二、动手 A：用 Node 真渲染一段 HTML

### 第 1 步：造两个组件

```bash
mkdir -p ssr
cat > ssr/Hello.vue <<'EOF'
<template>
  <section>
    <h1>{{ title }}</h1>
    <p>渲染时间：{{ renderedAt }}</p>
    <ul><li v-for="n in names" :key="n">{{ n }}</li></ul>
  </section>
</template>

<script setup>
defineProps({
  title: { type: String, default: '服务端渲染' },
  renderedAt: { type: String, default: '' },
  names: { type: Array, default: () => [] },
});
</script>
EOF

cat > ssr/App.vue <<'EOF'
<template>
  <main>
    <Hello title="SSR 演示页" :rendered-at="now" :names="names" />
    <p class="tip">这段 HTML 是服务端直接给出的，关掉 JS 也能看到内容</p>
  </main>
</template>

<script setup>
import Hello from './Hello.vue';

const now = new Date().toISOString();
const names = ['水冰月', '水野亚美', '火野丽'];
</script>

<style>
main { font-family: system-ui; padding: 24px; background: #0f1115; color: #e6e8ee; }
.tip { color: #9aa4b2; font-size: 13px; }
</style>
EOF
echo ok
# 预期：两个 .vue 文件写入 ssr/
```

### 第 2 步：写一个最小的 SSR 服务

```bash
cat > ssr/server.mjs <<'EOF'
import http from 'node:http';
import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { createServer as createViteServer } from 'vite';

// 用 Vite 的 middleware 模式实时编译 .vue（开发用；生产要先 build）
const vite = await createViteServer({
  server: { middlewareMode: true },
  appType: 'custom',
});

const server = http.createServer(async (req, res) => {
  try {
    const { default: App } = await vite.ssrLoadModule('/ssr/App.vue');

    const app = createSSRApp(App);
    const html = await renderToString(app);

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>SSR 演示</title></head>
<body>
  <div id="app">${html}</div>
  <script type="module" src="/@vite/client"></script>
</body>
</html>`);
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('渲染失败：' + e.message + '\n' + e.stack);
  }
});

server.listen(5188, () => console.log('SSR: http://127.0.0.1:5188/'));
EOF
node ssr/server.mjs > ssr/ssr.log 2>&1 &
sleep 5
tail -3 ssr/ssr.log
# 预期：SSR: http://127.0.0.1:5188/
```

### 第 3 步：验证"关掉 JS 也有内容"

```bash
curl -s http://127.0.0.1:5188/ | grep -o '<h1>[^<]*</h1>'
curl -s http://127.0.0.1:5188/ | grep -c '<li>'
# 预期：<h1>SSR 演示页</h1>；3（三个名字已经是 HTML 里的字，不是 JS 生成的）
```

| 检查 | CSR | SSR |
| --- | --- | --- |
| `curl` 里有 `<h1>` 文本 | 没有 | 有 |
| 关 JS 能看到列表 | 不能 | 能 |
| 每次请求 `渲染时间` 变 | — | 变 |

```bash
curl -s http://127.0.0.1:5188/ | grep -o '渲染时间：[^<]*'
sleep 1
curl -s http://127.0.0.1:5188/ | grep -o '渲染时间：[^<]*'
# 预期：两次时间不同 → 每次请求都重新渲染（这是 SSR 的特征，也是它的成本）
```

## 三、动手 B：三个同构坑与修法

### 第 1 步：坑一——服务端没有 `window`

```bash
cat > ssr/App.vue <<'EOF'
<template>
  <main>
    <Hello title="同构坑演示" :rendered-at="now" :names="names" />
    <p class="tip">宽度：{{ width }}</p>
  </main>
</template>

<script setup>
import Hello from './Hello.vue';

const now = new Date().toISOString();
const names = ['水冰月'];

// 坑：服务端没有 window，直接访问会让整个请求 500
const width = window.innerWidth;
</script>

<style>
main { font-family: system-ui; padding: 24px; background: #0f1115; color: #e6e8ee; }
.tip { color: #9aa4b2; font-size: 13px; }
</style>
EOF
sleep 2
curl -s http://127.0.0.1:5188/ | head -3
# 预期：渲染失败：window is not defined
```

**修法**：

```bash
cat > ssr/App.vue <<'EOF'
<template>
  <main>
    <Hello title="同构坑演示（已修）" :rendered-at="now" :names="names" />
    <p class="tip">宽度：{{ width ?? '（首屏未知，挂载后补）' }}</p>
  </main>
</template>

<script setup>
import { ref, onMounted } from 'vue';
import Hello from './Hello.vue';

const now = new Date().toISOString();
const names = ['水冰月'];
const width = ref(null);

// 浏览器专属逻辑放 onMounted（只在客户端执行）
onMounted(() => { width.value = window.innerWidth; });
</script>

<style>
main { font-family: system-ui; padding: 24px; background: #0f1115; color: #e6e8ee; }
.tip { color: #9aa4b2; font-size: 13px; }
</style>
EOF
sleep 2
curl -s http://127.0.0.1:5188/ | grep -o '宽度：[^<]*'
# 预期：宽度：（首屏未知，挂载后补）
```

### 第 2 步：坑二——时间与随机导致 mismatch

| 写法 | 服务端 | 客户端 | 结果 |
| --- | --- | --- | --- |
| `new Date()` 放进模板 | 10:00:01 | 10:00:02 | mismatch |
| `Math.random()` | 0.31 | 0.77 | mismatch |
| 只在 `onMounted` 里取 | 空 | 有值 | 安全（但要处理首屏占位） |

```bash
cat > ssr/Random.vue <<'EOF'
<template>
  <p>随机码：{{ code }}</p>
</template>

<script setup>
// 危险：每次渲染结果不同 → hydration 时两边对不上
const code = Math.random().toString(36).slice(2, 8);
</script>
EOF

cat > ssr/RandomFixed.vue <<'EOF'
<template>
  <p>随机码：{{ code || '（挂载后生成）' }}</p>
</template>

<script setup>
import { ref, onMounted } from 'vue';

const code = ref('');
onMounted(() => { code.value = Math.random().toString(36).slice(2, 8); });
</script>
EOF
node -e "console.log('mismatch 的典型控制台警告：Hydration node mismatch / Hydration text mismatch')"
# 预期：打印两条典型警告文本
```

### 第 3 步：坑三——全局状态被请求间共享

```bash
cat > ssr/badStore.mjs <<'EOF'
// 反例：模块级单例，多个请求共用一份
export const store = { user: null, views: 0 };
EOF

cat > ssr/goodStore.mjs <<'EOF'
// 正确：每次请求创建一份
export function createStore() { return { user: null, views: 0 }; }
EOF
node -e "
import('./ssr/badStore.mjs').then(async ({ store }) => {
  store.views++; 
  const again = (await import('./ssr/badStore.mjs')).store;
  console.log('单例共享：', again.views);   // 1，说明不同"请求"会看到别人的数据
});
"
# 预期：单例共享： 1 ← 这就是串号事故的根因
```

| 反例 | 后果 |
| --- | --- |
| `export const state = reactive({...})` | A 用户看到 B 用户数据 |
| `export const cache = new Map()` | 内存无限涨 + 数据串 |
| 模块级 `let currentUser` | 并发请求互相覆盖 |

## 四、动手 C：把页面预渲染成静态 HTML

### 第 1 步：写预渲染脚本

```bash
cat > ssr/prerender.mjs <<'EOF'
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { createServer as createViteServer } from 'vite';

const OUT = 'ssr-dist';

const pages = [
  { path: '/', file: 'index.html', title: '首页' },
  { path: '/about', file: 'about/index.html', title: '关于' },
  { path: '/user/7', file: 'user/7/index.html', title: '用户 7' },
];

const vite = await createViteServer({ server: { middlewareMode: true }, appType: 'custom' });

const { default: App } = await vite.ssrLoadModule('/ssr/App.vue');

for (const p of pages) {
  const app = createSSRApp(App, { routePath: p.path });
  const html = await renderToString(app);
  const doc = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>${p.title}</title></head>
<body><div id="app">${html}</div></body>
</html>`;
  const target = path.join(OUT, p.file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, doc, 'utf8');
  console.log('已生成', target, doc.length, '字节');
}

await vite.close();
console.log('预渲染完成：', OUT);
EOF
node ssr/prerender.mjs 2>&1 | tail -6
# 预期：三行"已生成 ssr-dist/..."，最后一行为"预渲染完成： ssr-dist"
```

### 第 2 步：用静态服务器验证

```bash
cd ssr-dist && python3 -m http.server 5189 > /dev/null 2>&1 &
sleep 2
curl -s -o /dev/null -w 'home=%{http_code}\n' http://127.0.0.1:5189/
curl -s -o /dev/null -w 'about=%{http_code}\n' http://127.0.0.1:5189/about/
curl -s -o /dev/null -w 'user=%{http_code}\n' http://127.0.0.1:5189/user/7/
curl -s http://127.0.0.1:5189/about/ | grep -o '<h1>[^<]*</h1>'
# 预期：三个 200；<h1>同构坑演示（已修）</h1>
```

### 第 3 步：选型对照

| 你的场景 | 推荐 | 原因 |
| --- | --- | --- |
| 后台管理、登录后使用 | CSR | 不需要 SEO，开发最省 |
| 内容站、博客、文档 | SSG | 构建一次，CDN 直出，成本最低 |
| 电商详情、价格实时 | SSR | 需要首屏快 + 数据实时 |
| 混合（营销页 + 应用） | SSG 营销页 + CSR 应用 | 各自最优 |
| 团队没人维护 Node 服务 | 别上 SSR | 运维成本常被低估 |

```bash
echo "决策一句话：能静态就静态；必须实时才 SSR；内部系统直接 CSR。"
# 预期：打印决策原则
```

### 第 4 步：mismatch 的排查顺序

| 步骤 | 做什么 |
| --- | --- |
| 1 | 看控制台警告指向哪个组件 |
| 2 | 检查该组件是否在渲染期用了 `Date/random/window/localStorage` |
| 3 | 让服务端与客户端首帧用同一份数据（把值序列化进 HTML） |
| 4 | 只在客户端变化的部分用 `onMounted` 或 `ClientOnly` |
| 5 | 仍有问题：临时关掉 hydration 定位（那台组件先不 hydrate） |

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 请求 500，日志 `window is not defined` | 渲染期用了浏览器 API | 移到 `onMounted` |
| 首屏一闪、DOM 重建 | mismatch | 比对随机/时间/环境差异 |
| A 用户看到 B 用户数据 | 模块级单例状态 | 每请求创建 store |
| SSG 页面数据过期 | 构建时写死 | 改增量重建或改 SSR |
| 首屏很快但交互晚 1s | JS 未加载完 | 减包、预加载关键 chunk |
| 本地正常线上 500 | 线上无 `vite` 依赖 | 生产用打包产物，不带 dev 依赖 |

## 六、五个坑

1. **在 `setup` 顶层访问 `window`/`document`**
   现象：SSR 直接 500。
   怎么避免：放 `onMounted`，或判断 `typeof window !== 'undefined'`。

2. **把 `Date.now()` 渲染进模板**
   现象：hydration mismatch。
   怎么避免：服务端生成后通过 props/序列化传下去。

3. **模块级共享 store**
   现象：并发下数据串号（安全事故级）。
   怎么避免：每请求 `createStore()`。

4. **生产环境还依赖 Vite dev server 渲染**
   现象：内存暴涨、性能差。
   怎么避免：`vite build --ssr` 出产物再跑。

5. **为了 SEO 上 SSR 却把内容放在 `onMounted` 里取**
   现象：爬虫仍拿不到内容。
   怎么避免：数据在服务端取，随 HTML 一起吐出。

## 七、本章要点与练习

**要点**

- CSR/SSR/SSG 的差别在"HTML 何时生成"；
- hydration = 复用服务端 DOM + 挂事件 + 建响应式；
- 同构三坑：浏览器 API、时间/随机、模块级状态；
- 能静态就 SSG，必须实时才 SSR；
- 生产 SSR 要用打包产物，不要跑 dev server。

**练习**

1. 在 `ssr/server.mjs` 里加上 `res.setHeader('Cache-Control', 'no-store')`，说明为什么 SSR 页默认不该长缓存。
2. 让 `Hello.vue` 接收 `routePath`，根据路径显示不同标题，验证预渲染生成的三个文件内容不同。
3. 故意在模板里写 `{{ Date.now() }}`，用浏览器打开 SSR 页，抄下 hydration 警告原文。
4. 把 `badStore.mjs` 改成每请求创建，写两行验证不再串号。
5. 用 `python3 -m http.server` 对比 `ssr-dist`（SSG）与 `dist`（CSR）在"关 JS"时的页面内容差异。
