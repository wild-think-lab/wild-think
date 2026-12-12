---
title: Vite 构建与部署：从 dev 到线上产物（手把手）
module: 进阶篇
summary: 从"本地 dev 一秒启动，打包却要 40 秒、产物体积还失控"讲起，先讲清 Vite 为什么冷启动快（esbuild 预构建 + 原生 ESM）与 build 为什么仍用 Rollup，再动手看一次产物结构、配环境变量、按 chunk 拆包、用 preview 验证，最后部署到 nginx 与 GitHub Pages 两种环境。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：需要 Node 18+（Vite 5 要求 18+，Vite 6 建议 20+）。Rocky/CentOS 8+：`dnf module install nodejs:20`；Ubuntu 22.04 自带 Node 12 不行，需 NodeSource/nvm；Debian 12 自带 Node 18 可用；CentOS 7 必须 NodeSource。部署到 nginx 时：Rocky `dnf install nginx && systemctl enable --now nginx`，Ubuntu/Debian `apt install nginx && systemctl enable --now nginx`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Vue 3 + Vite 项目 | 见第 1 章第 0 步 |
| nginx（可选） | 生产化部署 |
| git（可选） | Pages 部署 |

```bash
cd ~/vue-lab/reactive-demo 2>/dev/null || { echo "先按第 1 章建项目"; exit 1; }
node -e "console.log('vite:', require('./node_modules/vite/package.json').version)"
# 预期：vite: 5.x 或 6.x
```

## 一、先弄懂：dev 与 build 是两套引擎

### 为什么 dev 快

| 阶段 | 传统打包器 | Vite |
| --- | --- | --- |
| 启动 | 先把整个应用打一遍 | 只预构建依赖（esbuild，Go 写的） |
| 改一个文件 | 重新打相关 chunk | 只让浏览器重取那一个模块 |
| 浏览器请求 | 一次拿一个大 bundle | 按 `import` 逐个拿 ESM |

### 为什么 build 还用 Rollup

| 原因 | 说明 |
| --- | --- |
| 产物优化成熟 | 摇树、chunk 拆分、压缩链完整 |
| 兼容性 | 能产出面向老浏览器的降级产物 |
| 生态 | 大量插件基于 Rollup |

### 产物体积的三个来源

| 来源 | 典型占比 | 手段 |
| --- | --- | --- |
| 业务代码 | 小 | 按路由懒加载 |
| 第三方库 | 大 | 按需引入、拆 chunk |
| 框架运行时 | 固定 | Vue 3 已很轻，别重复引入 |

## 二、动手 A：打一次包，把产物看懂

### 第 1 步：构建并列出产物

```bash
npm run build 2>&1 | tail -12
ls -la dist dist/assets | head -20
# 预期：dist/index.html + dist/assets/*.js|*.css，文件名带 hash
```

### 第 2 步：看每个文件多大

```bash
du -sh dist
ls -lh dist/assets | awk '{print $5, $9}' | sort -h | tail -10
# 预期：按大小递增列出，最大的通常是 vendor 或主包
```

### 第 3 步：找"谁把包撑大了"

```bash
npm i -D rollup-plugin-visualizer > /dev/null 2>&1
cat > vite.analyze.config.js <<'EOF'
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { visualizer } from 'rollup-plugin-visualizer';

export default defineConfig({
  plugins: [vue(), visualizer({ filename: 'dist/stats.html', gzipSize: true, open: false })],
});
EOF
npx vite build --config vite.analyze.config.js 2>&1 | tail -4
ls -lh dist/stats.html
# 预期：生成 dist/stats.html，浏览器打开可看每个模块占比
```

| 在 stats.html 里看到 | 结论 |
| --- | --- |
| 一个库占了 40% | 考虑按需引入或换轻量替代 |
| 同一库出现两份 | 依赖版本不统一，用 `npm ls 包名` 查 |
| 业务代码被塞进主包 | 没做路由懒加载 |

## 三、动手 B：环境变量与拆包

### 第 1 步：环境变量必须带 `VITE_` 前缀

```bash
cat > .env <<'EOF'
VITE_APP_TITLE=野生思考演示站
VITE_API_BASE=/api
SECRET_TOKEN=不该出现在前端
EOF

cat > .env.production <<'EOF'
VITE_API_BASE=https://api.example.com
EOF

cat > src/env-demo.js <<'EOF'
export function readEnv() {
  return {
    title: import.meta.env.VITE_APP_TITLE,
    api: import.meta.env.VITE_API_BASE,
    mode: import.meta.env.MODE,
    prod: import.meta.env.PROD,
    secret: import.meta.env.SECRET_TOKEN,     // undefined：没前缀不会注入
  };
}
EOF
node -e "
import('./src/env-demo.js').then(m => console.log(m.readEnv())).catch(e => console.log('需在 Vite 环境中运行:', e.message))
"
# 预期：在 Vite 里运行时 secret 为 undefined；直接 node 跑会报 import.meta 相关错误（正常）
```

| 变量 | 会不会进产物 |
| --- | --- |
| `VITE_XXX` | 会（**等于公开**） |
| `XXX`（无前缀） | 不会 |
| 任何密钥 | 一律不要放前端，哪怕加前缀 |

### 第 2 步：按路由懒加载 + 手动拆 vendor

```bash
cat > vite.split.config.js <<'EOF'
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules')) {
            if (id.includes('vue-router')) return 'vendor-router';
            if (id.includes('pinia')) return 'vendor-pinia';
            if (id.includes('/vue/')) return 'vendor-vue';
            return 'vendor';
          }
        },
        chunkFileNames: 'assets/[name]-[hash].js',
        entryFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
    chunkSizeWarningLimit: 600,     // 超过 600KB 才警告
    sourcemap: false,               // 生产默认关；要排查再单独出
  },
});
EOF
npx vite build --config vite.split.config.js 2>&1 | tail -8
ls dist/assets | head -12
# 预期：出现 vendor-vue / vendor-router 等独立文件
```

| 拆法 | 好处 | 代价 |
| --- | --- | --- |
| 不拆 | 配置简单 | 改一行业务代码，用户重下整包 |
| 按库拆 | 库很少变，可长期缓存 | 多几个请求（HTTP/2 下无妨） |
| 按路由拆 | 首屏只加载当前页 | 切页有一次请求延迟 |

### 第 3 步：验证缓存命中

```bash
grep -o 'assets/[a-zA-Z0-9._-]*\.js' dist/index.html | head -5
# 预期：列出带 hash 的入口与预加载
cat > nginx-cache.conf <<'EOF'
location /assets/ {
    expires 1y;
    add_header Cache-Control "public, immutable";
}
location = /index.html {
    add_header Cache-Control "no-cache";
}
EOF
head -4 nginx-cache.conf
# 预期：html 不缓存、assets 长缓存 —— hash 变了浏览器才会重下
```

## 四、动手 C：preview 与两种部署

### 第 1 步：本地用 preview 验证生产产物

```bash
npx vite preview --port 4176 > preview.log 2>&1 &
sleep 4
curl -s -o /dev/null -w 'home=%{http_code}\n' http://127.0.0.1:4176/
curl -s http://127.0.0.1:4176/ | grep -o 'assets/[^"]*\.js' | head -3
# 预期：home=200；能列出真实产物文件名
```

**为什么必须 preview**：`npm run dev` 走的是源码 + HMR，跟产物行为可能不同（尤其 `base`、环境变量、动态导入）。

### 第 2 步：部署到 nginx（Rocky / Ubuntu 通用）

```bash
cat > deploy-nginx.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

DIST="${1:-./dist}"
TARGET="${2:-/var/www/wild-demo}"

# 发行版差异：Rocky/CentOS 用 dnf，Ubuntu/Debian 用 apt
if command -v dnf >/dev/null 2>&1; then
  sudo dnf install -y nginx
elif command -v apt >/dev/null 2>&1; then
  sudo apt update && sudo apt install -y nginx
else
  echo "未识别的包管理器，请手动安装 nginx"; exit 1
fi

sudo mkdir -p "$TARGET"
sudo rsync -a --delete "$DIST"/ "$TARGET"/
sudo systemctl enable --now nginx

cat <<CONF | sudo tee /etc/nginx/conf.d/wild-demo.conf >/dev/null
server {
    listen 8080;
    server_name _;
    root $TARGET;
    index index.html;
    location /assets/ { expires 1y; add_header Cache-Control "public, immutable"; }
    location / { try_files \$uri \$uri/ /index.html; }
}
CONF

sudo nginx -t && sudo systemctl reload nginx
echo "部署完成：http://<服务器IP>:8080"
EOF
chmod +x deploy-nginx.sh
bash -n deploy-nginx.sh && echo "语法检查通过"
# 预期：语法检查通过（真正执行需要有 sudo 权限的机器）
```

| 检查项 | 命令 |
| --- | --- |
| 配置语法 | `nginx -t` |
| 是否生效 | `curl -I http://IP:8080/` |
| 深层路由 | `curl -o /dev/null -w '%{http_code}' http://IP:8080/user/1` 应为 200 |
| 资源缓存头 | `curl -I http://IP:8080/assets/xxx.js` 应有 `immutable` |

### 第 3 步：部署到 GitHub Pages（子路径）

```bash
cat > vite.pages.config.js <<'EOF'
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  base: '/reactive-demo/',      // 仓库名，必须以 / 开头和结尾
  plugins: [vue()],
  build: { outDir: 'dist' },
});
EOF

cat > .github-workflow-note.md <<'EOF'
# Pages 部署要点
1. 仓库 Settings → Pages → Source 选 GitHub Actions
2. vite base 设为 /<仓库名>/
3. 路由用 createWebHistory(import.meta.env.BASE_URL)
4. 复制 dist/index.html 为 dist/404.html，解决刷新 404
5. 每次 push main 触发构建并发布
EOF
cat .github-workflow-note.md
# 预期：五条要点
```

| 症状 | 原因 |
| --- | --- |
| 页面白屏、控制台 404 `/assets/...` | `base` 没设成仓库名 |
| 首页正常、深层刷新 404 | 缺 `404.html` 回退 |
| 图片 404 | 用了绝对路径 `/img/x.png`，改成 `import.meta.env.BASE_URL + 'img/x.png'` |

### 第 4 步：构建失败的常见原因

| 报错 | 原因 | 处置 |
| --- | --- | --- |
| `JavaScript heap out of memory` | 依赖太多/大文件 | `NODE_OPTIONS=--max-old-space-size=4096` |
| `Rollup failed to resolve import` | 路径大小写不一致 | Linux 区分大小写，改成真实文件名 |
| `Cannot find module 'xxx'` | 幽灵依赖 | 显式写进 dependencies |
| `Top-level await is not available` | target 太低 | `build.target: 'es2022'` |

```bash
NODE_OPTIONS=--max-old-space-size=4096 npm run build 2>&1 | tail -3
# 预期：大项目也能完成构建（内存受限机器上尤其有用）
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| dev 正常、preview 白屏 | `base` 或资源路径 | 打开控制台看 404 |
| 改动一行整包重下 | 没拆 vendor | `manualChunks` |
| 首屏很慢 | 没懒加载 | 路由用 `() => import()` |
| 环境变量读不到 | 少了 `VITE_` 前缀 | `.env` 文件 |
| 密钥泄露 | 把密钥写进 `VITE_` | 挪到服务端 |
| 打包内存溢出 | 依赖过大 | 提高 heap + 拆分 |

## 六、五个坑

1. **把密钥写进 `VITE_XXX`**
   现象：产物里能直接搜到。
   怎么避免：密钥只放服务端。

2. **只在 dev 里验证**
   现象：上线才白屏。
   怎么避免：每次发布前 `vite preview` 走一遍。

3. **`base` 与路由 base 不一致**
   现象：子路径部署整站 404。
   怎么避免：两处同时改，路由用 `import.meta.env.BASE_URL`。

4. **所有依赖打进一个 vendor**
   现象：改一行代码，用户重下 1MB。
   怎么避免：按库拆 chunk。

5. **生产开 sourcemap 又不限制访问**
   现象：源码公开。
   怎么避免：默认关，需要时上传到私有错误平台。

## 七、本章要点与练习

**要点**

- dev 用 esbuild 预构建 + 原生 ESM，build 用 Rollup；
- 产物三块：业务、第三方、框架，各用不同手段控制；
- 环境变量只有 `VITE_` 前缀会进产物，等于公开；
- 按库/按路由拆 chunk，配合 hash 长缓存；
- 部署必须配 SPA 回退，子路径要改两处 base。

**练习**

1. 用 `stats.html` 找出体积最大的三个模块，写出优化方案。
2. 把 `manualChunks` 改成"全部塞进 vendor"，对比两次构建的文件数与总体积。
3. 给项目加一个 600KB 的假依赖，观察 `chunkSizeWarningLimit` 是否触发。
4. 用 `deploy-nginx.sh` 部署到本机 8080，验证 `/user/1` 直接访问返回 200。
5. 把项目部署到子路径 `/app/`，故意只改 vite `base`，记录白屏时的控制台报错。
