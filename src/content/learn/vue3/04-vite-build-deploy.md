---
title: Vite 构建与部署：从 dev 到线上产物
module: 进阶篇
summary: Vite 为什么冷启动快、环境变量为什么必须带前缀、产物为什么要按 chunk 拆，以及部署到静态主机的完整流程。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「vue3」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

**Vite 的思路是"开发时不打包，生产时用 Rollup 打包"。** 这一章讲构建产物结构、`base` 与 history 路由的 404 坑、环境变量注入与泄漏、静态主机回退配置、sourcemap 与包体积分析。组件写法、状态管理与路由基础在 Vue 基础章节，这里不展开。

```
dev：浏览器请求哪个文件就即时编译哪个（ESM + esbuild 预构建依赖）
build：Rollup 一次性分析依赖 → 产出 chunk + 带 hash 的资源
```

这解释了 dev 启动几百毫秒就绪：它不预先处理全部源码，只是懒编译；也解释了"dev 里路径写错也能跑，build 就报错"——生产打包才做完整静态分析。

### 环境变量的三条硬规则

```
① 只有 VITE_ 前缀变量会注入客户端（防止误泄密钥）
② 注入是编译期文本替换，不是运行时读取
③ 不同模式加载不同文件：.env / .env.development / .env.production
```

```bash
# .env.production
VITE_API_BASE=https://api.example.com
```

```js
// 代码里
const base = import.meta.env.VITE_API_BASE;
```

判据："本地能连、线上连不上"，先查有没有写 `.env.production`、变量名是否带 `VITE_`。**反向判据：任何放进 `VITE_` 的值都会被打进浏览器产物，等于公开，密钥绝不能进前端。**

### base 与产物路径

```js
// vite.config.js
export default defineConfig({
  base: '/wild-think/',
  build: { outDir: 'dist', assetsDir: 'assets', sourcemap: false },
});
```

`base` 错了会怎样：HTML 里的资源指向域名根，子路径部署直接 404，页面白屏。部署在域名根就用 `/`，部署在子路径必须与实际子路径一致。

### chunk 拆分的动机

```
① 首屏体积：页面级路由懒加载，不首屏的代码不进初始包
② 缓存命中：稳定的第三方库单独成 chunk，业务改动不刷掉它
③ 并行加载：大依赖拆成多个 chunk，但要控制请求数量
```

### history 路由的 404 坑

history 模式下，URL 是真实路径（如 `/order/123`），刷新时静态主机按路径找文件，文件不存在就 404。必须配路径回退：找不到静态资源时回退到 `index.html`，由前端路由接管。hash 路由（`/#/order`）没有这个问题，但 URL 不美观。

### sourcemap 与包体积

sourcemap 能把压缩后的堆栈映射回源码，线上排查很有用，但直接上线会暴露源码结构。常规做法：生产关闭 sourcemap，需要排查时把 map 文件上传到内部错误平台，不公网可下载。包体积用可视化报告定位大块依赖，再决定拆 chunk、懒加载或替换。

一套合格的构建部署与一套不合格的，差别在路径正确、变量不泄密、体积可查、回退配齐：

- 合格：`base` 与部署路径一致，只把非敏感配置注入前端，chunk 拆分合理，回退规则与缓存策略齐全，产物体积有报告。
- 不合格：子路径白屏、密钥被打进前端、首屏包体臃肿、刷新 404、sourcemap 直接公开。

**底线：前端注入的都是公开值；`base` 与子路径对齐；history 路由必须配回退；先看体积报告再决定怎么拆包。**

## 二、动手：构建、分析产物并配好静态部署

1. 执行生产构建，观察产物目录与各 chunk 大小：

```
$ npm run build

> wild-think@1.0.0 build
> vite build
✓ 132 modules transformed.
dist/index.html                   0.51 kB
dist/assets/index-a1b2c3.js      128.40 kB │ gzip: 41.2 kB
dist/assets/vendor-d4e5f6.js      96.10 kB │ gzip: 30.7 kB
dist/assets/order-7f89ab.js       31.02 kB │ gzip: 10.4 kB
✓ built in 1.8s
```

预期：产物里文件名带 hash，可长缓存；单个 chunk 明显偏大时进入体积分析，而不是直接再加打包配置。

2. 用可视化插件生成产物体积报告，定位大块依赖：

```
$ npx vite build --mode report
$ ls dist/report.html
dist/report.html
```

报告里各模块按体积堆叠展示；占比最大的第三方库拆成独立 vendor chunk，路由级组件用懒加载拆出首屏包。

3. 核对环境变量是否泄漏到产物：在打包结果里搜敏感关键字，确认只有 `VITE_` 非敏感值出现：

```
$ grep -RIn "SECRET\|API_KEY\|password" dist/assets/ | head
（无输出）
```

预期：无敏感关键字命中；若命中，检查是否把密钥写进了 `VITE_` 变量或代码常量。

4. 配静态主机回退与缓存策略（子路径部署为例）：

```nginx
location /wild-think/ {
  alias /var/www/wild-think/dist/;
  try_files $uri $uri/ /wild-think/index.html;
}
location /wild-think/assets/ {
  alias /var/www/wild-think/dist/assets/;
  expires 1y;
  add_header Cache-Control "public, immutable";
}
```

观察点：`try_files` 把不存在的路径回退到 index.html，子页刷新不再 404；`index.html` 短缓存，hash 资源长缓存，否则用户拿到旧的资源引用。

**演练要求**：`base` 与部署路径一致；环境变量仅非敏感且带前缀；路由与重组件懒加载、第三方单独 chunk；产物体积有报告；回退规则与缓存策略配齐；sourcemap 不公网暴露。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 线上白屏 | base 不匹配，资源 404 | Network 面板首个 404 与资源路径 |
| 发布后用户看到旧版 | index.html 被缓存 | HTML 的 Cache-Control 与是否强刷 |
| 环境变量是 undefined | 名字没 VITE_ 前缀或模式不对 | .env.* 文件与变量名前缀 |
| 首屏包体超大 | 路由没懒加载、全量引入 UI 库 | chunk 体积报告与依赖占比 |
| dev 正常 build 报错 | 动态路径或大小写不一致 | 报错文件路径与导入大小写 |
| 子页刷新 404 | 无回退规则，静态主机找不到文件 | try_files 或 404.html 配置 |
| 产物里出现密钥 | 敏感值被写进前端变量或常量 | 打包结果中的敏感关键字 |
| 线上堆栈对不上源码 | sourcemap 配置缺失或未上传 | 构建 sourcemap 设置与错误平台 |

## 四、五个坑

1. **把密钥写在 VITE_ 变量里**
   现象：密钥随前端 JS 被任何人查看源码拿到。
   原因：`VITE_` 前缀变量会被打进客户端产物，本身就是公开内容。
   怎么避免：前端只放非敏感公开配置，密钥留在后端，前端向后端取临时凭证。

2. **用 process.env 读前端变量**
   现象：构建后变量取不到，报错 `process is not defined`。
   原因：浏览器端没有 Node 的 process，Vite 注入走 `import.meta.env`。
   怎么避免：客户端一律用 `import.meta.env.VITE_*`，不引用 `process.env`。

3. **sourcemap 上线公开**
   现象：线上可下载 map 文件，源码目录与变量名被还原。
   原因：生产构建开了 sourcemap 且随静态资源发布。
   怎么避免：生产关闭公网 sourcemap，需要排查时上传到内部错误平台。

4. **手动改 dist 里的文件**
   现象：临时改完正常，下次构建又被覆盖回去。
   原因：dist 是构建产物，不接受手工修改。
   怎么避免：改动进源码与配置，重新构建生成产物。

5. **忽略路径大小写差异**
   现象：Windows 本地能跑，Linux CI 部署后模块 404。
   原因：导入路径大小写与文件系统大小写敏感不一致。
   怎么避免：导入路径大小写与文件名严格一致，CI 在区分大小写环境跑构建。

## 五、检查清单

```
[ ] base 与实际部署子路径一致
[ ] 只有非敏感配置进 VITE_ 变量，密钥不进前端
[ ] 代码通过 import.meta.env 读取变量，不用 process.env
[ ] 路由与重组件懒加载，第三方库单独 chunk
[ ] 每次发布看过产物体积报告，大块依赖有处置
[ ] index.html 短缓存，hash 资源长缓存
[ ] history 路由配了 try_files 回退规则
[ ] 生产 sourcemap 不公网暴露
[ ] 打包结果无敏感关键字命中
[ ] 产物由源码重新构建生成，不手工改 dist
```
