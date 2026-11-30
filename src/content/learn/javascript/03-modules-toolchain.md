---
title: 模块化与工程化：从 ESM 到打包产物
module: 熟练篇
summary: ESM 与 CJS 到底差在哪、为什么 tree-shaking 常常失效、语义化版本怎么不坑人，讲清再谈构建。
minutes: 50
---

## 一、先弄懂它是什么

**模块化的本质是"声明依赖 + 隔离作用域"**，不同的规范只在这两件事的实现上不同。

| 维度 | ESM | CommonJS |
| --- | --- | --- |
| 加载时机 | 静态（解析时确定依赖） | 运行时（require 是函数） |
| 绑定方式 | 实时绑定（导出变化可感知） | 值拷贝 |
| 顶层 await | 支持 | 不支持 |
| 循环依赖 | 可部分工作（TDZ 报错） | 返回未完成导出（undefined） |
| 使用场景 | 浏览器/现代 Node | 老 Node/老工具链 |

**ESM 静态解析这一点，直接决定了 tree-shaking 能不能做**——打包器必须在"不执行代码"的前提下知道哪个导出没被用到。

### tree-shaking 失效的三种常见原因

```
① 用了 CJS（require 是运行时，无法静态分析）
② 有副作用（模块顶层执行了代码，如注册全局、改原型）
③ 导出是动态的（module.exports = 一个运行时算出来的对象）
```

`package.json` 里的两个字段决定了打包器能不能摇：

```json
{
  "type": "module",
  "exports": { ".": { "import": "./dist/index.mjs", "require": "./dist/index.cjs" } },
  "sideEffects": false
}
```

**判据**：编译体积没变小 → 看 `sideEffects` 声明与是否混入 CJS。

### 语义化版本的真实含义

```
1.2.3 → 主版本.次版本.修订号
^1.2.3 → 允许 1.x.x（次版本与修订可升）
~1.2.3 → 允许 1.2.x
1.2.3  → 精确
```

```
规则：主版本升 = 有破坏性变更；次版本升 = 新增功能；修订 = 修 bug
```

**现实**：很多库不守规则，所以必须有 `package-lock.json` 锁死整个依赖树，否则"今天能跑明天挂"。

### 依赖的三层

```
dependencies      运行时要用的
devDependencies   只在开发/构建时需要（打包器、测试）
peerDependencies  由使用方提供（如库要求宿主装 react）
```

**判据**：把构建工具写进 `dependencies` → 使用者会多装一堆无用的包。

## 二、动手：验证 ESM 的静态特性

```js
// counter.mjs
export let count = 0;
export function inc() { count++; }

// main.mjs
import { count, inc } from './counter.mjs';
inc();
console.log(count);      // 1：实时绑定，不是拷贝
```

对比 CJS：

```js
// counter.cjs
let count = 0;
module.exports = { get count() { return count; }, inc: () => count++ };
```

再看"副作用"如何破坏摇树：

```js
// side.mjs
window.__loaded = true;      // 顶层副作用：打包器不敢删
export const a = 1;
export const b = 2;
```

```bash
node main.mjs
npx esbuild main.mjs --bundle --format=esm --outfile=out.js
```

**观察点**：ESM 的 `count` 会随 `inc()` 变化（实时绑定）；把 `sideEffects` 设为 false 后，未使用的导出才会被删。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 打包体积没降 | 混入 CJS / 有副作用 | `sideEffects`、模块格式 |
| 线上 `require is not defined` | ESM 代码被打进 CJS 环境 | 输出格式与 `type` 字段 |
| 循环依赖后拿到 undefined | CJS 未完成导出 | 拆模块或延迟调用 |
| 同一个库装了两份 | 版本冲突/嵌套依赖 | `npm ls <pkg>` |
| CI 装出不同版本 | 无 lock 文件 | 提交 `package-lock.json` |
| 本地跑线上挂 | 环境变量未注入 | `.env` 优先级、构建期替换 |

## 四、五个坑

1. **在 ESM 里用 `__dirname`**：没有这个变量，用 `import.meta.url`。
2. **`exports` 字段写错**：导致子路径导入全 404。
3. **把 `devDependencies` 里的包在运行时 import**：部署机没装。
4. **相信 `latest`**：一次 `npm i` 就可能引入破坏性变更。
5. **循环依赖"能跑"就放着**：某天初始化顺序变了就崩。

## 五、检查清单

```
[ ] 新项目统一 ESM（`type: module`）
[ ] 库声明 `exports` + `sideEffects`
[ ] 提交 lock 文件，CI 用 `npm ci`
[ ] 运行时依赖与构建依赖分清
[ ] 用 `npm ls` / `npm why` 查重
[ ] 升级依赖走"小步 + 测试"而不是批量升
```
