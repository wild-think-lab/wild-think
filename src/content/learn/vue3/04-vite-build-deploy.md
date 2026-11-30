---
title: Vite 构建与部署：从 dev 到线上产物
module: 进阶篇
summary: Vite 为什么冷启动快、环境变量为什么必须带前缀、产物为什么要按 chunk 拆，以及部署到静态主机的完整流程。
minutes: 50
---

## 一、先弄懂它是什么

**Vite 的思路是"开发时不打包，生产时用 Rollup 打包"。**

```
dev：浏览器请求哪个文件就即时编译哪个（ESM + esbuild 预构建依赖）
build：Rollup 一次性分析依赖 → 产出 chunk + 资源
```

**这解释了为什么 dev 启动几百毫秒就绪**：它不预先处理全部源码，只是懒编译；也解释了"为什么 dev 里 `import` 路径写错也能跑，build 就报错"。

### 环境变量的三条硬规则

```
① 只有 `VITE_` 前缀变量会注入客户端（防止误泄密钥）
② 注入是"编译期文本替换"，不是运行时读取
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

**判据**："本地能连、线上连不上" → 要么没写 `.env.production`，要么变量名没加 `VITE_`。

### base 与产物路径

```js
// vite.config.js
export default defineConfig({
  base: '/wild-think/',        // 部署在子路径必须设
  build: { outDir: 'dist', assetsDir: 'assets', sourcemap: false },
});
```

**base 错了会怎样**：HTML 里的 `<script src="/assets/x.js">` 指向域名根，子路径部署直接 404。

### chunk 拆分的三种动机

```
① 首屏体积  → 页面级路由懒加载
② 缓存命中  → 把稳定的第三方库单独成 chunk
③ 并行加载  → 大依赖拆成多个 chunk（但要控制请求数）
```

```js
build: {
  rollupOptions: {
    output: {
      manualChunks: {
        vue: ['vue', 'vue-router', 'pinia'],
        vendor: ['axios', 'dayjs'],
      },
    },
  },
}
```

### 静态部署的三件事

```
① 产物放对位置（dist 根目录）
② 路径回退（404.html 或 try_files）
③ 缓存策略：index.html 不缓存、hash 资源长缓存
```

## 二、动手：构建并检查产物

```bash
npm run build
npx vite preview --base /wild-think/
du -sh dist            # 或 PowerShell: (Get-ChildItem dist -Recurse | Measure-Object Length -Sum).Sum
```

```powershell
Get-ChildItem D:\wild-think\dist\assets | Sort-Object Length -Descending | Select-Object -First 8 Name, Length
```

```nginx
# 子路径部署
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

**观察点**：`assets` 里文件名带 hash（如 `index-a1b2c3.js`），所以可以长缓存；`index.html` 必须短缓存甚至不缓存，否则用户拿不到新的资源引用。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 线上白屏 | base 不匹配 → 资源 404 | Network 面板首个 404 |
| 发布后用户看到的还是旧版 | index.html 被缓存 | Cache-Control |
| 环境变量是 undefined | 名字没 `VITE_` 前缀 / 模式不对 | `.env.*` 文件 |
| 首屏包体超大 | 路由没懒加载、全量引入 UI 库 | chunk 体积分析 |
| dev 正常 build 报错 | 动态路径/大小写不一致 | 报错文件路径 |
| 子页刷新 404 | 无回退规则 | `try_files` / 404.html |

## 四、五个坑

1. **把密钥写在 `VITE_` 变量里**：它会被打进客户端产物，等于公开。
2. **用 `process.env`**：Vite 客户端没有 process，必须 `import.meta.env`。
3. **sourcemap 上线**：暴露源码结构；要排查就用内部通道上传。
4. **手动改 dist 里的文件**：下次构建覆盖。
5. **忽略大小写差异**：Windows 能跑、Linux CI 报错。

## 五、检查清单

```
[ ] base 与部署路径一致
[ ] 只有非敏感配置放 `VITE_` 变量
[ ] 路由与重组件懒加载，第三方单独 chunk
[ ] index.html 短缓存，hash 资源长缓存
[ ] 部署后有路径回退规则
[ ] 每次发布看一遍产物体积变化
```
