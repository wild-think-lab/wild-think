---
title: 模块化与工程化：从 ESM 到打包产物
module: 熟练篇
summary: ESM 与 CJS 到底差在哪、为什么 tree-shaking 常常失效、语义化版本怎么不坑人，讲清再谈构建。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「javascript」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

**模块化的本质是"声明依赖 + 隔离作用域"**，不同的规范只在这两件事的实现上不同。这一章落点：ESM/CJS 互操作的真实坑、`package.json` 的 `type`/`exports` 字段、打包产物分析与 tree-shaking 失效原因；构建配置细节不在此展开。

| 维度 | ESM | CommonJS |
| --- | --- | --- |
| 加载时机 | 静态（解析时确定依赖） | 运行时（require 是函数） |
| 绑定方式 | 实时绑定（导出变化可感知） | 值拷贝 |
| 顶层 await | 支持 | 不支持 |
| 循环依赖 | 可部分工作（TDZ 报错） | 返回未完成导出（undefined） |
| 使用场景 | 浏览器/现代 Node | 老 Node/老工具链 |

**ESM 静态解析这一点，直接决定了 tree-shaking 能不能做**——打包器必须在"不执行代码"的前提下知道哪个导出没被用到。

### ESM 与 CJS 互操作的真实坑

```
① ESM 里 require 不存在，import CJS 时拿到的是 module.exports 的默认导出
② CJS 里不能直接 import ESM，只能动态 import()
③ 同一包同时发 mjs/cjs 双格式，靠 exports 字段按条件指向
④ __dirname / __filename 在 ESM 里没有，用 import.meta.url 拼
```

互操作出问题时，先确认当前文件被当成哪种模块解析，再看导入方式是否匹配。

### tree-shaking 失效的三种常见原因

```
① 用了 CJS（require 是运行时，无法静态分析）
② 有副作用（模块顶层执行了代码，如注册全局、改原型）
③ 导出是动态的（module.exports = 一个运行时算出来的对象）
```

`package.json` 里的字段决定打包器能不能摇：

```json
{
  "type": "module",
  "exports": { ".": { "import": "./dist/index.mjs", "require": "./dist/index.cjs" } },
  "sideEffects": false
}
```

判据：编译体积没变小 → 看 `sideEffects` 声明与是否混入 CJS。

### 依赖分层与版本

```
dependencies      运行时要用的
devDependencies   只在开发/构建时需要（打包器、测试）
peerDependencies  由使用方提供（如库要求宿主装 react）
```

语义化版本：`1.2.3` 主版本.次版本.修订号；`^1.2.3` 允许 1.x.x；`~1.2.3` 允许 1.2.x；`1.2.3` 精确。主版本升 = 破坏性变更，次版本升 = 新增功能，修订 = 修 bug。很多库不守规则，所以必须有 `package-lock.json` 锁死整个依赖树。

一套合格的模块工程化与一套不合格的，差别在格式统一、字段声明清楚、产物可分析：

- 合格：新项目统一 ESM，库声明 exports 与 sideEffects，提交 lock 文件，产物体积可定位。
- 不合格：ESM/CJS 混用，exports 写错子路径 404，构建工具进 dependencies，体积没降也查不出原因。

**底线：新项目统一 ESM；库声明 exports + sideEffects；提交 lock 文件，CI 用 npm ci；运行时与构建依赖分清。**

## 二、动手：验证模块格式、分析打包产物

1. 用 Node 直接验证 ESM 实时绑定，不落地文件：

```
$ node --input-type=module -e "export let count=0; export const inc=()=>count++; inc(); console.log(count)"
1
```

预期：输出 1，说明 ESM 是实时绑定，导出变化可感知；CJS 场景下同名值拷贝不会反映后续变化。

2. 检查当前包的模块类型与导出声明：

```
$ node -e "const p=require('./package.json'); console.log('type=',p.type,'sideEffects=',JSON.stringify(p.sideEffects))"
type= module sideEffects= false
```

预期：`type` 决定 `.js` 按 ESM 还是 CJS 解析；`sideEffects` 声明为 false 才允许打包器删除未用导出。

3. 打包并分析产物构成，看体积花在哪：

```
$ npx esbuild main.js --bundle --format=esm --outfile=out.js --analyze

  out.js  248.1kb  100.0%
   ├─ node_modules/lodash-es  156.2kb  63.0%
   ├─ src/utils/date.js        42.1kb  17.0%
   └─ src/app.js               49.8kb  20.0%
```

预期：分析表按占比列出各模块；未使用的导出仍在包里，先查是否混入 CJS、有无顶层副作用、`sideEffects` 是否声明。

4. 查重复安装与嵌套版本：

```
$ npm ls lodash
order-app@1.0.0
├─ lodash@4.17.21
└─┬ stock-utils@2.3.0
  └─ lodash@4.17.20
```

预期：同一库出现两个版本，用 `npm why lodash` 看是谁带进来的，再对齐版本范围消除嵌套。

5. 对比 CJS 导出的取值行为：

```js
// counter.cjs
let count = 0;
module.exports = { get count() { return count; }, inc: () => count++ };
```

CJS 导出的是值拷贝或 getter 包裹，与 ESM 实时绑定不同；循环依赖在 CJS 里可能拿到未完成导出的 undefined。

**演练要求**：新项目统一 ESM；库声明 exports + sideEffects；提交 lock 文件；运行时与构建依赖分清；用 npm ls / npm why 查重；升级依赖小步加测试。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 打包体积没降 | 混入 CJS / 有副作用 | sideEffects 声明与模块格式 |
| 线上 `require is not defined` | ESM 代码被打进 CJS 环境 | 输出格式与 type 字段 |
| 循环依赖后拿到 undefined | CJS 未完成导出 | 拆模块或延迟调用 |
| 同一个库装了两份 | 版本冲突/嵌套依赖 | `npm ls <pkg>` 与 `npm why` |
| CI 装出不同版本 | 无 lock 文件 | 是否提交 package-lock.json |
| 子路径导入全 404 | exports 字段写错 | exports 映射与实际产物路径 |
| 运行时报缺某构建工具包 | devDependencies 被运行时 import | 依赖分层与部署机安装内容 |
| 本地跑线上挂 | 环境变量未注入 | .env 优先级与构建期替换 |

## 四、五个坑

1. **在 ESM 里用 `__dirname`**
   现象：启动即报 `__dirname is not defined`。
   原因：ESM 没有这个 CommonJS 变量。
   怎么避免：用 `import.meta.url` 配合 `fileURLToPath` 拼路径。

2. **`exports` 字段写错**
   现象：子路径导入全 404，主入口却正常。
   原因：exports 映射路径与产物文件名不符。
   怎么避免：写完用打包分析与真实导入路径逐项核对。

3. **把 `devDependencies` 里的包在运行时 import**
   现象：部署机没装构建工具，运行时报模块找不到。
   原因：依赖分层放错。
   怎么避免：运行时用到的进 dependencies，构建测试工具进 devDependencies。

4. **相信 `latest`**
   现象：一次 `npm i` 就引入破坏性变更。
   原因：版本范围没锁，主版本被自动抬高。
   怎么避免：提交 lock 文件，升级走小步加测试，不批量升。

5. **循环依赖"能跑"就放着**
   现象：某天初始化顺序变了就崩。
   原因：循环依赖靠初始化顺序侥幸工作。
   怎么避免：抽出共享模块打破环，或延迟到调用时再取值。

## 五、检查清单

```
[ ] 新项目统一 ESM（type: module）
[ ] 库声明 exports + sideEffects
[ ] ESM/CJS 互操作方式与目标环境匹配
[ ] 提交 lock 文件，CI 用 npm ci
[ ] 运行时依赖与构建依赖分清
[ ] 用 npm ls / npm why 查重与嵌套版本
[ ] 打包产物跑过 analyze，体积构成可解释
[ ] tree-shaking 失效时先查 CJS 混入与副作用
[ ] 升级依赖走"小步 + 测试"而不是批量升
[ ] 循环依赖已梳理，不靠初始化顺序侥幸工作
```
