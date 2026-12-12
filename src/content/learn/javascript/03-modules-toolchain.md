---
title: 模块化与工程化：从 ESM 到打包产物（手把手）
module: 熟练篇
summary: 从"我 import 了 lodash 体积却翻倍、别人却只多 2KB"讲起，先讲清 ESM 与 CJS 的静态/动态差异、tree-shaking 成立的条件、语义化版本与锁文件，再动手用 Node 跑 ESM/CJS 互操作、用 esbuild 观察摇树前后体积、故意破坏摇树条件再修好。
minutes: 120
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：需要 Node 18+ 和 npm（随 Node 一起装）。Rocky/CentOS 8+：`dnf module install nodejs:20`；Ubuntu 22.04/Debian 11：`apt install nodejs npm` 版本偏旧，建议 NodeSource 或 nvm；Debian 12 自带 Node 18 可用；CentOS 7 必须 NodeSource。国内网络装不下来先配镜像：`npm config set registry https://registry.npmmirror.com`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Node 18+ / npm | 跑 ESM 与打包 |
| esbuild | 观察 tree-shaking（一条 npx 即可） |

```bash
node -v && npm -v
# 预期：v18+ 与 9+ 各一行
mkdir -p ~/js-lab/modules && cd ~/js-lab/modules
npm init -y > /dev/null
npm pkg set type=module
node -e "console.log('type=module 生效')"
# 预期：type=module 生效
```

## 一、先弄懂：ESM 与 CJS 的根本区别

### 静态 vs 动态

| 维度 | ESM (`import/export`) | CJS (`require/module.exports`) |
| --- | --- | --- |
| 解析时机 | 编译期（静态） | 运行时（动态） |
| 是否可条件加载 | 否（顶层） | 是（任意位置） |
| 导出绑定 | 活绑定（值会跟着变） | 值拷贝 |
| 顶层 await | 支持 | 不支持 |
| 能否摇树 | 能（前提见下） | 基本不能 |

**为什么摇树难**：`require('./x')` 里 `x` 可以是拼接字符串、可以写在 if 里，打包器无法静态确定，只能整包打进来。

### tree-shaking 成立的三个条件

| 条件 | 反例 |
| --- | --- |
| 用 ESM 语法 | `require()` / `module.exports` |
| 产物是 ESM 且标注 `sideEffects: false` | 忘了写，保守全保留 |
| 导入的成员**真没副作用** | 模块顶层 `window.x = 1`、注册全局 |

### 语义化版本

```text
1.4.2   =  主版本.次版本.修订号
```

| 变更 | 应升 | `^1.4.2` 允许 | `~1.4.2` 允许 |
| --- | --- | --- | --- |
| 破坏性 | 主 | 否 | 否 |
| 新功能兼容 | 次 | 是 | 否 |
| 修 bug | 修订 | 是 | 是 |

「锁文件」(`package-lock.json`) 才是真正决定你装到哪一版的东西。

## 二、动手 A：ESM 与 CJS 互操作

### 第 1 步：写一个 ESM 模块

```bash
mkdir -p src
cat > src/math.mjs <<'EOF'
export const PI = 3.14159;
export function add(a, b) { return a + b; }
export default function say(name) { return '你好，' + name; }
EOF

cat > src/use-esm.mjs <<'EOF'
import say, { PI, add } from './math.mjs';
console.log('默认导出:', say('水野亚美'));
console.log('具名导出:', PI, add(2, 3));
EOF
node src/use-esm.mjs
# 预期：默认导出: 你好，水野亚美 / 具名导出: 3.14159 5
```

### 第 2 步：写一个 CJS 模块并被 ESM 引用

```bash
cat > src/legacy.cjs <<'EOF'
module.exports = { platform: process.platform, hello: function () { return '来自 CJS'; } };
EOF

cat > src/use-cjs.mjs <<'EOF'
import legacy from './legacy.cjs';          // CJS 整体当成 default
console.log(legacy.platform.length > 0, legacy.hello());
EOF
node src/use-cjs.mjs
# 预期：true 来自 CJS
```

### 第 3 步：CJS 引用 ESM 会怎样

```bash
cat > src/require-esm.cjs <<'EOF'
try {
  const m = require('./math.mjs');
  console.log(m);
} catch (e) {
  console.log('require 失败:', e.code || e.message.slice(0, 40));
}
EOF
node src/require-esm.cjs
# 预期：require 失败: ERR_REQUIRE_ESM（Node 22 起对无顶层 await 的 ESM 已放宽）
```

| 你的写法 | 结论 |
| --- | --- |
| ESM 引 CJS | 可以，CJS 变默认导出 |
| CJS 引 ESM | 老 Node 报 `ERR_REQUIRE_ESM`，用 `import()` 动态加载 |
| 混用同一文件 | 不行，一个文件只能一种 |

### 第 4 步：活绑定验证

```bash
cat > src/live.mjs <<'EOF'
export let counter = 0;
export function inc() { counter++; }
EOF

cat > src/live-test.mjs <<'EOF'
import { counter, inc } from './live.mjs';
console.log('调用前:', counter);
inc(); inc();
console.log('调用后:', counter);
EOF
node src/live-test.mjs
# 预期：调用前: 0 / 调用后: 2（ESM 是活绑定，CJS 拷贝会一直是 0）
```

## 三、动手 B：摇树前后体积对比

### 第 1 步：造一个"有副作用"和"纯函数"混合的库

```bash
mkdir -p tree/src
cat > tree/src/lib.mjs <<'EOF'
export function used() { return '我只会被用到一次'; }
export function unused() {
  // 一个体积很大的死代码分支
  const big = 'x'.repeat(2000);
  return big;
}
console.log('lib 被加载了');          // 顶层副作用，影响摇树判断
EOF

cat > tree/src/entry.mjs <<'EOF'
import { used } from './lib.mjs';
console.log(used());
EOF

cat > tree/src/entry-noimport.mjs <<'EOF'
import { used } from './lib.mjs';
EOF
```

### 第 2 步：用 esbuild 打包，看保留了什么

```bash
cd tree
npx --yes esbuild src/entry.mjs --bundle --format=esm --minify --outfile=out.js 2>&1 | tail -3
wc -c out.js
grep -c "我只会被用到一次" out.js || true
# 预期：能看到字节数；因为 lib 有 console.log 副作用，unused 也可能被保留
```

### 第 3 步：去掉副作用再打一次

```bash
cat > src/lib-pure.mjs <<'EOF'
export function used() { return '我只会被用到一次'; }
export function unused() { const big = 'x'.repeat(2000); return big; }
EOF

cat > src/entry2.mjs <<'EOF'
import { used } from './lib-pure.mjs';
console.log(used());
EOF

npx --yes esbuild src/entry2.mjs --bundle --format=esm --minify --outfile=out2.js 2>&1 | tail -3
wc -c out2.js
grep -c "repeat" out2.js || echo "unused 已被摇掉"
# 预期：out2.js 明显更小；grep 找不到 repeat
```

| 对比 | 结论 |
| --- | --- |
| `out.js` vs `out2.js` 字节数 | 去掉副作用后体积下降 |
| `grep repeat` | 摇树成功时找不到 |

### 第 4 步：给包加 `sideEffects` 声明

```bash
cat > tree/package.json <<'EOF'
{
  "name": "demo-lib",
  "version": "1.0.0",
  "type": "module",
  "sideEffects": false,
  "main": "src/lib-pure.mjs"
}
EOF
node -e "console.log(require('./tree/package.json').sideEffects)"
# 预期：false
```

**注意**：声明 `sideEffects: false` 意味着"引入这个包但没有用到任何导出时，整个包可以删掉"。如果你的包里有 `import './polyfill.js'` 这种真的需要执行一次的代码，要写成数组排除。

## 四、动手 C：语义化版本与锁文件的实战

### 第 1 步：看 npm 会装到哪一版

```bash
npm view lodash versions --json 2>/dev/null | tail -5 || echo "网络不通，跳过"
# 预期：打印若干版本号
```

### 第 2 步：亲自看一次 `^` 的解析结果

```bash
npm view "lodash@^4.17.0" version --json 2>/dev/null | tail -4 || echo "网络不通，跳过（结论见下表）"
# 预期：列出所有满足 ^4.17.0 的版本（4.x 里 >=4.17.0 的全部），不会出现 5.x
```

| 写法 | 含义 | 1.4.2 → 会装到 |
| --- | --- | --- |
| `^1.4.2` | 主版本不变 | `1.x` 最新（如 1.9.0） |
| `~1.4.2` | 次版本不变 | `1.4.x` 最新（如 1.4.9） |
| `1.4.2` | 精确 | 只有 1.4.2 |
| `>=1.4.2 <2` | 区间 | 1.x 最新 |

### 第 3 步：锁文件为什么必须提交

```bash
cat > .gitignore <<'EOF'
node_modules/
EOF
cat > LOCK-NOTE.md <<'EOF'
# 锁文件规则
- package-lock.json / pnpm-lock.yaml 必须提交
- CI 用 npm ci（严格按锁文件，不解析 ^ 范围）
- 升级用 npm update + 单独 PR，不要顺手在功能提交里升
EOF
cat LOCK-NOTE.md
# 预期：打印三条规则
```

### 第 4 步：排查"本地能跑 CI 挂"

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| CI 装出不同版本 | 用了 `npm install` 而非 `npm ci` | 改 CI |
| 出现幽灵依赖 | npm 6 扁平化，代码 import 了没声明的包 | 显式写进 dependencies |
| Node 版本不一致 | `.nvmrc` / `engines` 没约束 | 加 `.nvmrc` + CI 固定版本 |
| ESM 报 `Cannot use import` | 文件后缀或 `type` 不对 | `.mjs` 或 `"type":"module"` |

```bash
node -p "process.version"
echo "建议在 package.json 加 engines：\"node\": \">=18\""
# 预期：打印当前版本；提示加约束
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 只引一个函数体积却整包 | CJS 或 `sideEffects` 未声明 | 看打包器是否标 ESM |
| `ERR_REQUIRE_ESM` | CJS 引 ESM | 改 `import()` |
| 本地与 CI 依赖不一致 | 没用锁文件 / `npm ci` | 比 lock 文件 |
| `Cannot find module` | 路径少了后缀或 exports 限制 | 看 `package.json exports` |
| 打包后代码报 `process is not defined` | 浏览器环境没有 Node 全局 | 用 `import.meta.env` / define |

## 六、五个坑

1. **混用 `require` 和 `import`**
   现象：一个报错另一个能跑。
   怎么避免：整个仓统一一种，老包用 `import()` 桥接。

2. **`sideEffects: false` 一刀切**
   现象：polyfill、CSS 引入被删掉。
   怎么避免：用数组排除真正有副作用的文件。

3. **依赖写 `*` 或 `latest`**
   现象：某天构建突然失败。
   怎么避免：写范围 + 提交锁文件。

4. **用 `export default` 导出对象做库**
   现象：使用者没法只取一个字段，摇树失效。
   怎么避免：具名导出优先。

5. **把 `node_modules` 提交进 git**
   现象：仓库爆炸、跨平台二进制冲突。
   怎么避免：`.gitignore` + 锁文件。

## 七、本章要点与练习

**要点**

- ESM 静态可分析，CJS 动态只能整包；
- 摇树三条件：ESM 语法、`sideEffects` 声明、无顶层副作用；
- ESM 是活绑定，CJS 是值拷贝；
- `^` 放次版本，`~` 只放修订，锁文件才决定实际版本；
- CI 用 `npm ci`，锁文件必须提交。

**练习**

1. 在 `lib.mjs` 里加一行 `globalThis.__loaded = true`，重打一次，观察 `unused` 是否还被保留。
2. 用 `import()` 动态加载 `math.mjs`，在 CJS 文件里成功拿到导出。
3. 把 `entry2.mjs` 改成具名导出再打包，比较与 `export default` 的体积差。
4. 造一个 `^1.0.0` 依赖，把本地装成 1.9.0，另开目录装成 2.0.0，观察行为差。
5. 在 CI 配置里把 `npm install` 改成 `npm ci`，说明为什么这样更稳。
