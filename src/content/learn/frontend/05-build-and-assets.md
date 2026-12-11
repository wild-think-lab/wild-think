---
title: 构建与资源优化：分包、tree-shaking 与预加载
module: 进阶篇
summary: 代码分割三种切点、tree-shaking 前提、图片字体优化与预加载提示的适用边界。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「frontend」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

构建优化的本质，是让首屏只下载此刻需要的代码与资源，其余按路由、按交互、按滚动位置再拿。单包无分割时，业务、全部依赖、全部路由挤在一个 js 里，首屏必须下载、解析、执行整包，哪怕当前路由只用其中一小部分；分包后运行时与共享工具、稳定第三方框架、各路由代码分别成 chunk，进入对应路由时再取。本章讲代码分割切点、tree-shaking 前提、图片字体优化与预加载提示的适用边界。

### 代码分割的三种切点

| 切点 | 做法 | 收益 | 代价与边界 |
| --- | --- | --- | --- |
| 路由级 | 动态 import() | 首屏只下当前路由代码 | 切换路由时多一次请求 |
| 组件级 | 重组件懒加载 | 主交互不被大组件拖慢 | 需要加载态与错误边界 |
| 依赖级 | manualChunks 拆分 | 缓存命中、可并行下载 | 切太细会让请求数上升 |

路由级分割解决首屏不用的页面代码，组件级解决首屏不展示的重组件，依赖级解决业务代码与稳定库的缓存分层。三者解决的问题不同，不能互相替代。

### 巨大 vendor chunk 为何反而更慢

把所有第三方打进同一个 vendor，有两层容易混淆。缓存层：业务改动后 vendor 不变，二次访问能命中缓存，这是好处。首屏层：vendor 里含所有路由用到的全部第三方，当前路由用不到的也得先下载，体积大导致下载久、解析久、执行久，首屏可交互时间被拉长。缓存命中率高不等于首屏快；稳定依赖独立成 chunk，但只在个别路由使用的重依赖，更合理的做法是随该路由分割出去。

### tree-shaking 成立的前提

摇树不是自动删掉没用到的库，它必须同时满足下面条件，缺一条构建器都不敢删：ESM 静态结构，import/export 在顶层声明，导入路径静态可解析，CommonJS 的 require 与动态属性导出基本不可摇；sideEffects 标记，包的 package.json 用 sideEffects false 声明无副作用或列出哪些文件有副作用，不标记时构建器保守保留模块；只删未被使用的导出，被任何地方引用的导出连同模块保留，模块顶层注册、补丁、多语言副作用代码不能删；绑定链可追踪，重新导出链路要能静态追到，运行时拼路径、动态取值会切断追踪；生产构建才摇树，开发产物保留完整模块，判断是否生效要看 vite build 后的产物。

### 图片：体积与尺寸对齐渲染容器

格式优先 WebP，AVIF 体积更小但解码成本略高，按兼容面回退。尺寸上下载尺寸与容器渲染尺寸一致，用 srcset 加 sizes 给多档。占位写清 width/height，避免加载后布局跳动；非首屏图懒加载，首屏主图给高优先级。把一张 2000px 的原图缩到 320px 框里显示，下载体积和解码成本仍按原图算，缩图只是视觉上变小。

### 字体：子集化与显示策略

中文字体全量可达数 MB，按常用字切片或用 unicode-range 分片；格式上 WOFF2 体积最优；显示用 font-display swap，先用系统字体占位再换 web 字体；首屏只预加载当前页面真正用到的字重与字符集。FOIT 是字体加载期间文字不可见，FOUT 是先显示占位字体再切换；swap 属于后者，对用户更友好，但要控制字体体积避免反复闪。

### preload、prefetch 与 preconnect

| 提示 | 做的事 | 针对哪类资源 | 滥用代价 |
| --- | --- | --- | --- |
| preload | 立即下载当前页关键资源 | 本页必需但链路出现晚，如首屏字体、LCP 图 | 与首屏其他资源抢带宽 |
| prefetch | 空闲时下载进缓存 | 下次导航可能用到的路由 chunk | 基本不影响首屏 |
| preconnect | 提前完成 DNS 与 TLS 握手 | 确定要取资源的第三方源 | 连一堆无关域名是白耗握手 |

分割过细会让小 chunk 数量膨胀，在弱网或 HTTP/1.1 环境下请求握手成本叠加；预加载必须克制，列了本页用不到的资源就是在拖慢首屏。

合格优化与凭感觉打包的差别在切点匹配、摇树前提、资源尺寸与预加载克制：

- 合格：路由与重组件按需分割，稳定库独立 chunk，依赖满足 ESM 与 sideEffects 前提，图片按容器给尺寸，preload 只留给本页关键资源。
- 不合格：全部第三方塞一个 vendor，CommonJS 指望自动摇树，chunk 切得过细，preload 列一堆用不到的资源，大图缩到小框显示。

**底线：三种切点各解决不同问题；摇树要 ESM 静态结构加 sideEffects 标记；缓存命中不等于首屏快；图片字体按实际用量给；预加载只给本页必需且链路晚的资源；分割粒度按权重与网络环境权衡。**

## 二、动手：用 Vite 对比单包与分包，并观察 tree-shaking

1. 建最小项目与依赖清单：

实验依赖 Node.js 环境，安装 Vite 与 ESM 版工具库。先建最小项目结构。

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

2. 配分包与动态路由：

分包版把稳定第三方独立成 chunk；两条路由都走动态 import()，进入时才下载对应 chunk。

```ts
// vite.config.ts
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
// src/main.ts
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

3. 对照单包与分包产物：

先看不分包对照：把 manualChunks 整段注释掉，构建后记录 chunk 数量与体积；恢复分包配置再次构建对比。

```bash
npm install
npx vite build
ls dist/assets
```

```bash
npx vite build
ls dist/assets
grep -c "debounce" dist/assets/*.js
```

对照两次 dist/assets 的 chunk 数量与各自体积：单包版业务与依赖挤在少数大 js 里，分包版出现 vendor 与 route-* 多个文件；grep 产物里只应出现被使用的方法名，未引入的导出不应留在产物中。

4. 核对摇树前提：

引入 ESM 单方法导出，产物体积却没变小，先查依赖是不是 CommonJS 打包，再查 sideEffects 是否标注；把整库绑到命名空间对象上也会阻碍摇树。

```bash
# 检查产物中是否残留未使用导出名
grep -o "未使用方法名" dist/assets/*.js
# 预期：无匹配；有匹配说明绑定链没被静态追踪或依赖不可摇
```

判断摇树是否生效要看生产构建产物，开发产物保留完整模块，体积不代表线上。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 产物只有一个大 js 首屏体积异常高 | 未做路由级分割 | 看构建产物清单，是否用动态 import() |
| 引入 ESM 库后产物体积没降 | 依赖实为 CommonJS，或 sideEffects 未声明 | 查包格式与 package.json 的 sideEffects |
| 改一行业务代码后第三方缓存全失效 | 依赖混在业务 chunk 里 | 查 manualChunks 是否分离稳定库 |
| 首屏图 LCP 高但图片本身不大 | 下载尺寸远超渲染容器、优先级低 | 查 srcset/sizes 与 fetchpriority |
| 文本先看不见再突然出现 | 字体未设 swap 或全量字体过大 | 查 font-display、字体体积与子集 |
| 预加载字体后其他首屏资源明显变慢 | preload 列了用不到的资源 | 逐条核对是否当前页必需 |
| 弱网下 chunk 请求数多加载慢 | 依赖切得过细，小文件握手成本叠加 | 按路由与依赖实际权重合并相邻 chunk |

## 四、五个坑

1. **把所有第三方打进一个 vendor 还以为很快**
   现象：二次访问缓存命中，但首屏仍要下载解析执行整包，可交互时间被拉长。
   原因：缓存命中不等于首屏下载少，当前路由用不到的依赖仍在 vendor 里。
   怎么避免：稳定依赖独立成 chunk，个别路由专用的重依赖随该路由分割出去。

2. **依赖全是 CommonJS 却指望自动摇树**
   现象：引入库后产物体积没变小，未使用导出仍留在产物中。
   原因：CommonJS 与动态属性导出不可静态追踪，构建器不敢删。
   怎么避免：先换 ESM 包，或核对 sideEffects 标记；整库绑到命名空间对象的写法改掉。

3. **chunk 切得过细**
   现象：几十个小文件在弱网下握手与请求成本叠加，加载反而变慢。
   原因：分割粒度过细，请求数上升压过并行下载收益。
   怎么避免：按路由与依赖实际权重定粒度，HTTP/1.1 环境下适当合并相邻小 chunk。

4. **preload 列一堆页面用不到的资源**
   现象：关键资源排后，其他首屏资源明显变慢。
   原因：预加载请求抢占首屏带宽，列了本页用不到的资源。
   怎么避免：preload 只留给当前页必需且链路出现晚的资源，逐条核对必要性。

5. **用大图缩到小框显示**
   现象：框里显示很小，下载体积和解码成本仍按原图尺寸算。
   原因：缩图只是视觉变小，下载与解码未随容器尺寸对齐。
   怎么避免：按容器给多档尺寸，用 srcset 与 sizes，非首屏图懒加载。

## 五、检查清单

```text
[ ] 路由用动态 import()，重组件单独懒加载
[ ] manualChunks 把稳定第三方与业务代码分开
[ ] 确认依赖为 ESM，package.json 的 sideEffects 已声明
[ ] 知道整库绑命名空间对象会阻碍摇树，改为具名导入
[ ] 关键图片格式与尺寸按渲染容器给齐，非首屏懒加载
[ ] 字体做子集化与 WOFF2，font-display 用 swap
[ ] preload 只留给当前页必需且链路出现晚的资源
[ ] preconnect 只指向确定要用的第三方源
[ ] chunk 分割粒度按权重与网络环境权衡，不切得过细
[ ] 构建产物的 chunk 数量与体积留档，改动前后对比
```
