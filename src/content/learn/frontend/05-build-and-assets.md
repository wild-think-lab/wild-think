---
title: 构建与资源优化：分包、tree-shaking 与预加载（手把手）
module: 工程篇
summary: 从"打包出来一个 2MB 的 bundle.js"讲起，先讲清 ESM 静态分析、tree-shaking 生效条件与分包策略，再动手用 Vite 起项目、观察打包体积、制造"摇不掉"的副作用案例并修好、做路由级动态导入分包、配置预加载与哈希命名，最后用 gzip/brotli 与产物体积报告收口。
minutes: 140
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：本章需要 Node 18+。CentOS 7 的源里 Node 只有 6，**必须先换源**：`curl -fsSL https://rpm.nodesource.com/setup_20.x | sudo bash - && sudo dnf install -y nodejs`（CentOS 7 把 `dnf` 换 `yum`）；CentOS 8+/Rocky `dnf module install nodejs:20` 或同样用 NodeSource；Ubuntu/Debian `curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt install -y nodejs`。**不想装 Node 也能学**：直接读每步的"预期产出"，理解原理即可，但动手部分需要 Node。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| Node | 18+ | Vite 5 要求 |
| npm | 随 Node | |
| 磁盘 | ≥ 300MB | node_modules |
| 网络 | 可访问 npm 源 | 可换国内源 |

```bash
node -v; npm -v
mkdir -p ~/fe-lab/build && cd ~/fe-lab/build
# 预期：v18 以上；npm 版本
```

### 第 0 步：Node 不够时的处理

```bash
node -v | grep -qE 'v(1[89]|2[0-9])' || echo "Node 版本不足，按前置条件换源安装"
npm config set registry https://registry.npmmirror.com   # 慢就换源
npm --version
# 预期：无输出=版本够；换源后 npm 可用
```

## 一、先弄懂：摇树、分包、缓存

### tree-shaking 生效的三个条件

| 条件 | 说明 |
| --- | --- |
| 用 ESM（`import`/`export`） | CommonJS 无法可靠静态分析 |
| 无副作用（或标记 `sideEffects: false`） | 否则保守保留 |
| 生产构建 + 压缩 | 开发模式不做深度摇树 |

**判断"是否真的摇掉了"**：打生产包，在产物里搜那个函数名。

### 分包的三条线

| 分包方式 | 触发 | 适用 |
| --- | --- | --- |
| 路由级动态 `import()` | 导航到该路由 | 最大的收益来源 |
| 手动 `manualChunks` | 构建配置 | 把大依赖单独拆出 |
| 运行时共享 chunk | 构建器自动 | 多入口公共部分 |

### 缓存三件套

| 手段 | 效果 |
| --- | --- |
| 文件名带 hash | 内容变才换名，可长缓存 |
| `Cache-Control: immutable` | 静态资源一年缓存 |
| 预加载 `modulepreload` | 提前拉下一跳 chunk |

## 二、动手 A：起项目并看体积

### 第 1 步：最小 Vite 项目

```bash
npm create vite@latest demo -- --template vanilla
cd demo && npm install
ls
# 预期：package.json / index.html / src / vite.config.js
```

**交互式提示**：如被问是否继续，输入 `y`。若无网络，可跳过本章实操，按"预期"理解。

### 第 2 步：写三个模块（一个会被摇掉）

```bash
mkdir -p src/lib
cat > src/lib/math.js <<'EOF'
export function add(a, b) { return a + b; }
export function sub(a, b) { return a - b; }
export function unusedBig() {
  // 一段明显不会被用到的代码
  let s = 0;
  for (let i = 0; i < 100000; i++) s += i;
  return s;
}
EOF

cat > src/lib/style.js <<'EOF'
// 有副作用：导入即往 head 插样式
const style = document.createElement('style');
style.textContent = '.from-js{color:#ff8a3d}';
document.head.appendChild(style);
export const token = 'loaded';
EOF

cat > src/main.js <<'EOF'
import { add } from './lib/math.js';
import { token } from './lib/style.js';

document.querySelector('#app').innerHTML = `
  <h1>构建实验</h1>
  <p class="from-js">add(2,3)=${add(2, 3)}，style=${token}</p>
`;
EOF

npm run build 2>&1 | tail -8
# 预期：dist/assets/index-<hash>.js，体积几 KB
```

### 第 3 步：验证 unusedBig 是否被摇掉

```bash
grep -c "unusedBig" dist/assets/*.js || echo "已摇掉（产物里搜不到）"
grep -c "100000" dist/assets/*.js || echo "循环也没进产物"
# 预期：两行都提示"已摇掉"
```

### 第 4 步：制造"摇不掉"的副作用

```bash
cat > src/lib/legacy.js <<'EOF'
// 顶层有副作用 → 整包必须保留
window.__legacyLoaded = true;
export function helper() { return 'helper'; }
export function helper2() { return 'helper2'; }
EOF

cat > src/main.js <<'EOF'
import './lib/legacy.js';
import { add } from './lib/math.js';

document.querySelector('#app').innerHTML = `<h1>add=${add(1, 2)}</h1>`;
EOF

npm run build 2>&1 | tail -4
grep -c "helper2" dist/assets/*.js
# 预期：产物里仍能找到 helper2（因为整个模块有副作用，摇不掉）
```

**修法 A（推荐）**：把副作用函数化，别在顶层执行。

```bash
cat > src/lib/legacy.js <<'EOF'
export function markLoaded() { window.__legacyLoaded = true; }
export function helper() { return 'helper'; }
export function helper2() { return 'helper2'; }
EOF
cat > src/main.js <<'EOF'
import { markLoaded } from './lib/legacy.js';
import { add } from './lib/math.js';

markLoaded();
document.querySelector('#app').innerHTML = `<h1>add=${add(1, 2)}</h1>`;
EOF
npm run build 2>&1 | tail -3
grep -c "helper2" dist/assets/*.js || echo "helper2 已摇掉"
# 预期：helper2 不再出现
```

**修法 B**：在 `package.json` 里声明 `"sideEffects": false`（只在自己的库/应用可控时用），或列出真有副作用的文件。

## 三、动手 B：动态导入做路由级分包

### 第 1 步：写两个"重"页面

```bash
mkdir -p src/pages
cat > src/pages/home.js <<'EOF'
export default function render(root) {
  root.innerHTML = '<h1>首页</h1><a href="#/heavy">去重页面</a>';
}
EOF

cat > src/pages/heavy.js <<'EOF'
// 模拟一个大模块
const data = Array.from({ length: 20000 }, (_, i) => ({ id: i, name: 'item-' + i }));

export default function render(root) {
  const total = data.reduce((s, x) => s + x.id, 0);
  root.innerHTML = `<h1>重页面</h1><p>共 ${data.length} 条，id 总和 ${total}</p><a href="#/">回首页</a>`;
}
EOF

cat > src/main.js <<'EOF'
const root = document.querySelector('#app');

async function route() {
  const hash = location.hash || '#/';
  if (hash.startsWith('#/heavy')) {
    const mod = await import('./pages/heavy.js');   // 动态导入 → 单独 chunk
    mod.default(root);
  } else {
    const mod = await import('./pages/home.js');
    mod.default(root);
  }
}

window.addEventListener('hashchange', route);
route();
EOF

npm run build 2>&1 | tail -8
ls -1 dist/assets/
# 预期：出现多个 JS chunk（首页一个、heavy 一个），heavy 明显更大
```

### 第 2 步：确认首屏没加载 heavy

```bash
grep -o 'heavy[^"]*\.js' dist/index.html || echo "index.html 里没有 heavy（首屏不加载）"
grep -o 'modulepreload[^>]*' dist/index.html | head -3
# 预期：首屏 HTML 只引用入口，heavy chunk 靠运行时按需拉
```

### 第 3 步：用 `manualChunks` 把大依赖单独拆

```bash
npm install lodash-es
cat > vite.config.js <<'EOF'
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          lodash: ['lodash-es'],
        },
      },
    },
  },
});
EOF

cat > src/pages/heavy.js <<'EOF'
import { chunk } from 'lodash-es';

const data = Array.from({ length: 20000 }, (_, i) => ({ id: i, name: 'item-' + i }));

export default function render(root) {
  const groups = chunk(data, 1000);
  root.innerHTML = `<h1>重页面</h1><p>${groups.length} 组</p><a href="#/">回首页</a>`;
}
EOF

npm run build 2>&1 | tail -6
ls -1 dist/assets/ | head -8
# 预期：lodash 被拆成独立 chunk，heavy 变小
```

| 分包策略 | 收益 | 代价 |
| --- | --- | --- |
| 路由级 `import()` | 首屏最小 | 首次切路由有等待 |
| `manualChunks` 拆大库 | 库变动不影响业务 chunk | 多一个请求 |
| 粒度太细 | 缓存命中好 | 请求数暴涨 |

### 第 4 步：预加载下一跳

```bash
cat > src/pages/home.js <<'EOF'
export default function render(root) {
  root.innerHTML = `
    <h1>首页</h1>
    <a href="#/heavy" id="go">去重页面</a>
  `;
  // 空闲时预取 heavy chunk
  const link = document.createElement('link');
  link.rel = 'modulepreload';
  link.href = new URL('./heavy.js', import.meta.url).href;
  document.head.appendChild(link);
}
EOF
npm run build 2>&1 | tail -3
# 预期：构建成功；运行时可看到 heavy chunk 提前被预取
```

## 四、动手 C：压缩、哈希与体积报告

### 第 1 步：开 gzip/brotli 并看体积

```bash
for f in dist/assets/*.js; do
  printf "%-42s raw=%6s gzip=%6s\n" "$(basename "$f")" \
    "$(stat -c%s "$f")" \
    "$(gzip -c "$f" | wc -c)"
done
# 预期：gzip 后体积通常是 raw 的 30% 左右
```

```bash
# brotli（有命令时）
command -v brotli >/dev/null && for f in dist/assets/*.js; do
  printf "%-42s br=%6s\n" "$(basename "$f")" "$(brotli -c "$f" | wc -c)"
done || echo "无 brotli 命令（服务端开启即可，前端不用管）"
# 预期：brotli 通常再比 gzip 小 15%
```

### 第 2 步：产物可视化

```bash
npm install -D rollup-plugin-visualizer

cat > vite.config.js <<'EOF'
import { defineConfig } from 'vite';
import { visualizer } from 'rollup-plugin-visualizer';

export default defineConfig({
  plugins: [visualizer({ filename: 'dist/stats.html', gzipSize: true, brotliSize: true })],
  build: {
    rollupOptions: {
      output: { manualChunks: { lodash: ['lodash-es'] } },
    },
  },
});
EOF

npm run build 2>&1 | tail -4
ls -lh dist/stats.html | awk '{print $5, $9}'
# 预期：生成 stats.html，浏览器打开可看每个模块占比
```

### 第 3 步：哈希命名与长缓存

```bash
grep -o 'index-[a-f0-9]\{8\}\.js' dist/index.html | head -2
grep -o 'assets/[^"]*\.js' dist/index.html | head -3
# 预期：文件名带内容哈希；内容不变则名字不变
```

```bash
# 改一个不影响 math 的文件，看 math 的哈希是否稳定
BEFORE=$(ls dist/assets/ | grep -c 'index-')
echo "改 main.js 前 index chunk 数=$BEFORE"
sed -i 's/add=${add(1, 2)}/add = ${add(1, 2)}/' src/main.js
npm run build >/dev/null 2>&1
grep -o 'index-[a-f0-9]\{8\}\.js' dist/index.html | head -1
# 预期：入口哈希变了，但 third-party（lodash）chunk 哈希不变
```

| 缓存头 | 适用 |
| --- | --- |
| `public, max-age=31536000, immutable` | 带哈希的 `assets/*` |
| `no-cache` | `index.html` |

### 第 4 步：nginx 两条规则速查

```bash
cat > nginx-snippet.conf <<'EOF'
location /assets/ {
    add_header Cache-Control "public, max-age=31536000, immutable";
    try_files $uri =404;
}
location = /index.html {
    add_header Cache-Control "no-cache";
}
gzip on;
gzip_types text/css application/javascript application/json image/svg+xml;
gzip_min_length 1024;
EOF
cat nginx-snippet.conf | head -6
# 预期：片段已生成，可直接贴进 server 块
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 产物里有没用的函数 | 有副作用/CJS | 看 `sideEffects`、改 ESM |
| 首屏还是很大 | 没做路由分包 | 动态 `import()` |
| 切路由白屏久 | chunk 太大 | 拆分 + 预加载 |
| 每次发版用户全量下载 | 文件名无哈希/缓存头错 | 查 `Cache-Control` |
| `stats.html` 里某库巨大 | 全量引入 | 按需导入/换轻量库 |
| gzip 没生效 | 服务端没开 | `gzip on` + `gzip_types` |
| 预加载拖慢首屏 | 预取了不该取的 | 只预取下一跳 |

## 六、五个坑

1. **用 CJS 写库还指望摇树**
   现象：整包进产物。
   怎么避免：输出 ESM，标 `sideEffects`。

2. **顶层执行业务代码**
   现象：模块被整块保留。
   怎么避免：副作用函数化。

3. **分包过细**
   现象：首屏几十个请求。
   怎么避免：按路由/大库两个维度分。

4. **index.html 也长缓存**
   现象：发版后用户看不到新版。
   怎么避免：HTML 用 `no-cache`。

5. **只在开发模式看体积**
   现象：判断全错。
   怎么避免：只看 `npm run build` 产物。

## 七、本章要点与练习

**要点**

- 摇树三条件：ESM、无副作用、生产构建；
- 分包看两个维度：路由级动态导入 + 大库单独 chunk；
- 哈希命名 + `immutable` 才敢长缓存；
- HTML 不缓存，静态资源长缓存；
- 用 `stats.html` 找真正的体积大户。

**练习**

1. 构建后 grep 确认 `unusedBig` 已消失，再给 `legacy.js` 加顶层代码看它留下。
2. 用动态 `import()` 把 heavy 页拆出，确认首屏 HTML 不含该 chunk。
3. 用 `manualChunks` 拆 lodash，对比拆分前后各 chunk 体积。
4. 统计 `dist/assets/*.js` 的 raw/gzip 体积比。
5. 改 `main.js` 一个字，验证入口哈希变化而第三方 chunk 哈希不变。
