---
title: 构建与资源优化：分包、tree-shaking 与预加载
module: 进阶篇
summary: 代码分割三种切点、tree-shaking 前提、图片字体优化与预加载提示的适用边界。
minutes: 55
---

## 一、先弄懂它是什么

**构建优化的本质，是让首屏只下载此刻需要的代码与资源，其余按路由、按交互、按滚动位置再拿。**

```
单包（无分割）
  index.html
    └─ main.[hash].js        业务 + 全部依赖 + 全部路由
         首屏必须下载、解析、执行整包，哪怕当前路由只用其中一小部分

分包（路由 + 依赖切分）
  index.html
    ├─ main.[hash].js        运行时 + 共享小工具
    ├─ vendor.[hash].js      稳定第三方框架
    ├─ route-home.[hash].js 进入首页时再取
    └─ route-detail.[hash].js 进入详情时再取
```

### 代码分割的三种切点

| 切点 | 做法 | 收益 | 代价与边界 |
| --- | --- | --- | --- |
| 路由级 | 动态 `import()` | 首屏只下当前路由代码 | 切换路由时多一次请求 |
| 组件级 | 重组件懒加载 | 主交互不被大组件拖慢 | 需要加载态与错误边界 |
| 依赖级 | `manualChunks` 拆分 | 缓存命中、可并行下载 | 切太细会让请求数上升 |

**判据**：路由级分割解决"首屏不用的页面代码"，组件级解决"首屏不展示的重组件"，依赖级解决"业务代码与稳定库的缓存分层"。三者解决的问题不同，不能互相替代。

### 为什么一个巨大的 vendor chunk 反而更慢

把所有第三方打进同一个 vendor，有两层容易混淆的判断：

```
缓存层：业务改动后 vendor 不变，二次访问能命中缓存 —— 这是它的好处
首屏层：vendor 里含所有路由用到的全部第三方，当前路由用不到的也得先下载
        体积大 → 下载久、解析久、执行久，首屏可交互时间被拉长
```

**边界**：缓存命中率高不等于首屏快。稳定依赖应当独立成 chunk，但重依赖如果只在个别路由使用，更合理的做法是随该路由分割出去，而不是塞进所有页面共享的 vendor。

### tree-shaking 成立的前提

摇树不是"自动删掉没用到的库"，它必须同时满足下面条件，缺一条构建器都不敢删：

1. **ESM 静态结构**：`import`/`export` 在顶层声明，导入路径静态可解析；CommonJS 的 `require` 与动态属性导出基本不可摇。
2. **`sideEffects` 标记**：包的 `package.json` 用 `sideEffects: false` 声明无副作用，或列出哪些文件有副作用；不标记时构建器保守保留模块。
3. **只删未被使用的导出**：被任何地方引用的导出连同模块保留；模块顶层的注册、补丁、多语言副作用代码不能删。
4. **绑定链可追踪**：重新导出链路要能静态追到；运行时拼路径、动态取值会切断追踪。
5. **生产构建才摇树**：开发产物保留完整模块，体积不代表线上；判断是否生效要看 `vite build` 后的产物。

**判据**：引入了 ESM 单方法导出，产物体积却没变小，先查依赖是不是 CommonJS 打包，再查 `sideEffects` 是否标注；把整库绑到命名空间对象上也会阻碍摇树。

### 图片：体积与尺寸都要对齐渲染容器

```
格式：优先 WebP，AVIF 体积更小但解码成本略高，按兼容面回退
尺寸：下载尺寸与容器渲染尺寸一致，用 srcset + sizes 给多档
占位：写清 width/height，避免加载后布局跳动
加载：非首屏图懒加载，首屏主图给高优先级
```

**边界**：把一张 2000px 的原图缩到 320px 框里显示，下载体积和解码成本仍按原图算，缩图只是视觉上变小。

### 字体：子集化与显示策略

```
子集化：中文字体全量可达数 MB，按常用字切片或用 unicode-range 分片
格式：WOFF2 体积最优
显示：font-display: swap，先用系统字体占位再换 web 字体
首屏：只预加载当前页面真正用到的字重与字符集
```

**判据**：FOIT 是字体加载期间文字不可见，FOUT 是先显示占位字体再切换；`swap` 属于后者，对用户更友好，但要控制字体体积避免反复闪。

### preload / prefetch / preconnect

| 提示 | 做的事 | 针对哪类资源 | 滥用代价 |
| --- | --- | --- | --- |
| `preload` | 立即下载当前页关键资源 | 本页必需、但加载链路出现得晚（首屏字体、LCP 图） | 与首屏其他资源抢带宽 |
| `prefetch` | 空闲时下载进缓存 | 下次导航可能用到的路由 chunk | 基本不影响首屏 |
| `preconnect` | 提前完成 DNS 与 TLS 握手 | 确定要取资源的第三方源 | 连一堆无关域名是白耗握手 |

**边界**：分割过细会让小 chunk 数量膨胀，在弱网或 HTTP/1.1 环境下请求握手成本叠加；预加载必须克制，列了本页用不到的资源就是在拖慢首屏。

## 二、动手：用 Vite 对比单包与分包，并观察 tree-shaking

实验依赖：Node.js 环境，安装 Vite 与 ESM 版工具库。下面先建最小项目结构。

```text
build-lab/
├─ package.json
├─ vite.config.ts
└─ src/
   ├─ main.ts
   ├─ routes/home.ts
   └─ routes/detail.ts
```

```json
{
  "name": "build-lab",
  "private": true,
  "type": "module",
  "dependencies": {
    "lodash-es": "^4.17.21"
  },
  "devDependencies": {
    "vite": "^5"
  }
}
```

```ts
// vite.config.ts：分包版，把稳定第三方独立成 chunk
import { defineConfig } from 'vite'

export default defineConfig({
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          vendor: ['lodash-es'],
        },
      },
    },
  },
})
```

```ts
// src/main.ts：两条路由都走动态 import()，进入时才下载对应 chunk
const routes = {
  home: () => import('./routes/home.ts'),
  detail: () => import('./routes/detail.ts'),
}

const app = document.querySelector('#app')

function start(name) {
  const load = routes[name] || routes.home
  load().then((mod) => mod.render(app))
}

start('home')
```

```ts
// src/routes/home.ts：只引入需要的具名导出，便于观察摇树
import { debounce } from 'lodash-es'

export function render(el) {
  const onScroll = debounce(() => {}, 200)
  el.textContent = 'home'
  window.addEventListener('scroll', onScroll)
}
```

```ts
// src/routes/detail.ts
export function render(el) {
  el.textContent = 'detail'
}
```

先看不分包的对照：把 `vite.config.ts` 里 `manualChunks` 整段注释掉，然后执行：

```bash
npm install
npx vite build
ls dist/assets
```

恢复分包配置后再次构建，对比两次产物：

```bash
npx vite build
ls dist/assets
grep -c "debounce" dist/assets/*.js
```

**观察点**：对照两次 `dist/assets` 的 chunk 数量与各自体积——单包版业务与依赖挤在少数大 js 里，分包版出现 `vendor` 与 `route-*` 多个文件；`grep` 产物里只应出现被使用的方法名，未引入的导出不应留在产物中。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 产物只有一个大 js，首屏体积异常高 | 未做路由级分割 | 构建产物清单、是否用动态 `import()` |
| 引入 ESM 库后产物体积没降 | 依赖实为 CommonJS，或 `sideEffects` 未声明 | 包格式、`package.json` 的 `sideEffects` |
| 改一行业务代码后第三方缓存全失效 | 依赖混在业务 chunk 里 | `manualChunks` 是否分离稳定库 |
| 首屏图 LCP 高但图片本身不大 | 下载尺寸远超渲染容器、优先级低 | `srcset`/`sizes`、`fetchpriority` |
| 文本先看不见再突然出现 | 字体未设 `swap` 或全量字体过大 | `font-display`、字体体积与子集 |
| 预加载字体后其他首屏资源明显变慢 | `preload` 列了用不到的资源 | 逐条核对是否当前页必需 |

## 四、五个坑

1. **把所有第三方打进一个 vendor 还以为很快**：缓存命中不等于首屏下载少，当前路由用不到的依赖仍要整包解析执行。
2. **依赖全是 CommonJS 却指望自动摇树**：先换 ESM 包，或核对 `sideEffects` 标记，否则构建器不敢删。
3. **chunk 切得过细**：几十个小文件在弱网下握手与请求成本叠加，分割粒度要按路由与依赖实际权重定。
4. **`preload` 列一堆页面用不到的资源**：这些请求会抢占首屏带宽，关键资源反而排后。
5. **用大图缩到小框显示**：下载体积和解码成本按原图尺寸算，必须按容器给多档尺寸。

## 五、检查清单

```text
[ ] 路由用动态 import()，重组件单独懒加载
[ ] manualChunks 把稳定第三方与业务代码分开
[ ] 确认依赖为 ESM，package.json 的 sideEffects 已声明
[ ] 关键图片格式与尺寸按渲染容器给齐，非首屏懒加载
[ ] preload 只留给当前页必需且链路出现晚的资源
[ ] preconnect 只指向确定要用的第三方源
[ ] 构建产物的 chunk 数量与体积留档，改动前后对比
```
