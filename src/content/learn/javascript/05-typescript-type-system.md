---
title: TypeScript 类型系统：结构类型、收窄与 any 的边界（手把手）
module: 进阶篇
summary: 从"接口明明有字段，为什么传进去还是报错"讲起，先弄清类型在编译后全部消失、结构类型只看形状、联合类型靠控制流收窄，再动手用 tsc 逐条验证、把 any 换成 unknown 并加守卫、用 satisfies 保住字面量推断、最后开 strict 把坑一次扫干净。
minutes: 125
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：需要 Node 18+ 才能用最新版 TypeScript。Rocky/CentOS 8+：`dnf module install nodejs:20`；Ubuntu 22.04 自带 Node 12（TS 5 跑不动），需 NodeSource/nvm；Debian 12 自带 Node 18 可用；CentOS 7 必须 NodeSource。国内装包慢先设镜像 `npm config set registry https://registry.npmmirror.com`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Node 18+ | 跑 tsc |
| typescript | 本地 `npm i -D typescript` |

```bash
mkdir -p ~/ts-lab/types && cd ~/ts-lab/types
npm init -y > /dev/null
npm i -D typescript@5 > /dev/null 2>&1
npx tsc -v
# 预期：Version 5.x.x
```

### 装法与发行版差异（Node 与包管理器）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Node 20 | 先加 NodeSource 源：`curl -fsSL https://rpm.nodesource.com/setup_20.x \| bash -` 再 `yum install -y nodejs` | `dnf module install nodejs:20` | 22.04 自带 Node 12 不够，用 nvm 或 NodeSource：`curl -fsSL https://deb.nodesource.com/setup_20.x \| sudo -E bash - && sudo apt install -y nodejs` | 12 自带 Node 18 可用；要 20 用 NodeSource |
| 装 pnpm | `npm i -g pnpm` | 同左 | 同左 | 同左 |
| 换 npm 源 | `npm config set registry https://registry.npmmirror.com` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 自带 Node 太老且 `dnf module` 不存在，必须走 NodeSource 或 nvm；Ubuntu 22.04 自带 Node 12 装不了 vite 5 / vue 3.4 的新特性，务必升到 18+ 再动手。

## 一、先弄懂：类型只是编译期的事

### 关键事实表

| 事实 | 后果 |
| --- | --- |
| 类型编译后全部擦除 | 运行时没有类型检查，外部数据仍要验证 |
| 结构类型（看形状不看名字） | 字段齐全就能互相赋值 |
| 类型收窄靠控制流 | `typeof`/`in`/判空后类型变窄 |
| `any` 关闭检查 | 一路污染到调用方 |
| `unknown` 强制先验证 | 更安全，但每次用前要收窄 |

### 顶层类型关系

```text
any    → 关闭一切检查（危险）
unknown → 必须先收窄（安全版 any）
never  → 不可能有值（用于穷尽检查）
void   → 无返回值
```

## 二、动手 A：结构类型与类型擦除

### 第 1 步：字段齐就能赋值

```bash
mkdir -p src
cat > src/structural.ts <<'EOF'
interface Point { x: number; y: number }

const q = { x: 3, y: 4, z: 5 };          // 多一个 z，但先赋给了变量

function len(pt: Point) { return Math.hypot(pt.x, pt.y); }

console.log(len(q));                     // 结构匹配：有 x、y 就行

const p: Point = { x: 1, y: 2, z: 3 };   // 直接写字面量 → 多余属性检查，这行报错
console.log(p, len(p));
EOF
npx tsc --noEmit --strict src/structural.ts 2>&1 | head -4
# 预期：报 Object literal may only specify known properties（第 10 行那个字面量），其它行不报
```

**为什么一个报错一个不报**：对象**字面量**直接赋给带类型的变量会做"多余属性检查"；先赋给变量再传（`q`）就不检查——这就是结构类型。

### 第 2 步：类型运行时真的不存在

```bash
cat > src/erase.ts <<'EOF'
interface User { id: number; name: string }

export function greet(u: User) { return '你好，' + u.name; }

console.log(greet({ id: 1, name: '水冰月' }));
console.log(greet({ id: 2 } as User));       // 编译能过，运行打印 undefined
EOF
npx tsc --outDir dist src/erase.ts && node dist/erase.js
# 预期：你好，水冰月 / 你好，undefined  ← 类型没拦住运行时
```

**结论**：类型不校验外部数据。接口返回值、`JSON.parse` 结果、表单输入都要**运行时验证**。

### 第 3 步：加一层运行时守卫

```bash
cat > src/guard.ts <<'EOF'
type User = { id: number; name: string };

function isUser(v: unknown): v is User {
  return typeof v === 'object' && v !== null
    && typeof (v as any).id === 'number'
    && typeof (v as any).name === 'string';
}

function greet(input: unknown) {
  if (!isUser(input)) return '数据不合法：缺少 name 或 id';
  return '你好，' + input.name;
}

console.log(greet({ id: 1, name: '水野亚美' }));
console.log(greet({ id: 2 }));
EOF
npx tsc --outDir dist src/guard.ts && node dist/guard.js
# 预期：你好，水野亚美 / 数据不合法：缺少 name 或 id
```

## 三、动手 B：联合类型与控制流收窄

### 第 1 步：五种收窄手法

```bash
cat > src/narrow.ts <<'EOF'
type Shape =
  | { kind: 'circle'; r: number }
  | { kind: 'rect'; w: number; h: number }
  | { kind: 'text'; content: string };

function area(s: Shape): number {
  switch (s.kind) {
    case 'circle': return Math.PI * s.r ** 2;      // 这里 s 只剩 circle
    case 'rect': return s.w * s.h;
    case 'text': return s.content.length;
    default: {
      const never: never = s;                      // 穷尽检查：漏一个就编译报错
      return never;
    }
  }
}

function pad(v: string | number | null) {
  if (v === null) return '空';
  if (typeof v === 'number') return String(v).padStart(3, '0');
  return v.toUpperCase();
}

function hasName(o: object): o is { name: string } { return 'name' in o; }

console.log(area({ kind: 'circle', r: 2 }).toFixed(2));
console.log(area({ kind: 'rect', w: 3, h: 4 }));
console.log(pad(null), pad(7), pad('ab'));
console.log(hasName({ name: '火野丽' }));
EOF
npx tsc --outDir dist src/narrow.ts && node dist/narrow.js
# 预期：12.57 / 12 / 空 007 AB / true
```

| 手法 | 例子 |
| --- | --- |
| 判别字段 | `s.kind === 'circle'` |
| `typeof` | `typeof v === 'number'` |
| `instanceof` | `e instanceof Error` |
| `in` | `'name' in o` |
| 自定义守卫 | `v is User` |
| 穷尽检查 | `const _: never = s` |

### 第 2 步：故意漏一个分支，看编译器抓不抓

```bash
cat > src/exhaustive.ts <<'EOF'
type Status = 'idle' | 'loading' | 'done';

function label(s: Status): string {
  switch (s) {
    case 'idle': return '待机';
    case 'loading': return '加载中';
  }
  const never: never = s;     // 漏了 'done'，这行会报错
  return never;
}
EOF
npx tsc --noEmit --strict src/exhaustive.ts 2>&1 | head -5
# 预期：报错 Type 'string' is not assignable to type 'never'（提示你漏了 done）
```

## 四、动手 C：any / unknown / as / satisfies

### 第 1 步：any 怎么污染全链路

```bash
cat > src/any-poison.ts <<'EOF'
function parseBad(json: string): any { return JSON.parse(json); }
function parseGood(json: string): unknown { return JSON.parse(json); }

const a = parseBad('{"name":"木野真琴"}');
console.log(a.name.toUpperCase());          // 编译通过，运行时可能炸

const b = parseGood('{"name":"木野真琴"}');
// console.log(b.name);                     // 取消注释：编译直接报错，必须先收窄
if (typeof b === 'object' && b && 'name' in b) {
  console.log((b as { name: string }).name.toUpperCase());
}
EOF
npx tsc --noEmit --strict src/any-poison.ts
# 预期：无输出（证明 any 那句根本没被检查），unknown 那句被拦
```

### 第 2 步：`as` 与 `satisfies` 的区别

```bash
cat > src/satisfies.ts <<'EOF'
type Route = { path: string; title: string };
const routes = {
  home: { path: '/', title: '首页' },
  learn: { path: '/learn', title: '学习' },
} satisfies Record<string, Route>;

// routes.home.path 仍被推断为字面量类型 '/'，而不是 string
const p: '/' = routes.home.path;

// 用 as 就会丢掉具体类型
const routesAs = {
  home: { path: '/', title: '首页' },
} as Record<string, Route>;
// const q: '/' = routesAs.home.path;        // 取消注释会报错：string 不能给 '/'

console.log(p, Object.keys(routes));
EOF
npx tsc --noEmit --strict src/satisfies.ts
# 预期：无输出（satisfies 保留字面量类型，as 会放宽）
```

| 写法 | 检查 | 保留字面量 | 用在哪 |
| --- | --- | --- | --- |
| `: T` 注解 | 是 | 否（放宽到 T） | 函数参数、返回值 |
| `as T` 断言 | 不检查（只要求形状兼容） | 否 | 你比编译器更清楚时 |
| `satisfies T` | 是 | 是 | 配置对象、路由表 |

### 第 3 步：开 strict 扫一遍

```bash
cat > tsconfig.json <<'EOF'
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ES2022",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "outDir": "dist"
  },
  "include": ["src"]
}
EOF
npx tsc --noEmit 2>&1 | head -20
# 预期：把前几步里故意留的问题逐条报出来（有报错才是正常工作）
```

| 开关 | 抓什么 |
| --- | --- |
| `strict` | 一揽子：`strictNullChecks` 等 |
| `noUncheckedIndexedAccess` | `arr[0]` 可能是 undefined |
| `exactOptionalPropertyTypes` | `foo?: T` 不许显式传 undefined |
| `noImplicitAny` | 隐式 any 报错 |

### 第 4 步：把 `any` 全清掉的顺序

| 步骤 | 做法 |
| --- | --- |
| 1 | `grep -rn ": any" src` 列出全部 |
| 2 | 外部数据入口先改 `unknown` + 守卫 |
| 3 | 泛型处用 `<T extends object>` 代替 any |
| 4 | 实在不确定用 `Record<string, unknown>` 过渡 |
| 5 | 打开 `noImplicitAny` 防新增 |

```bash
grep -rn ": any" src | wc -l
# 预期：打印当前 any 数量（作为改造基线）
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 编译过、运行时 undefined | 类型不校验外部数据 | 加守卫 |
| 字面量对象多字段报错 | 多余属性检查 | 先赋给变量或断言 |
| `switch` 漏分支没报错 | 没写 `never` 兜底 | 加穷尽检查 |
| 到处 `as` | 类型设计有问题 | 用 `satisfies` 或拆类型 |
| 配置对象 key 变 string | 用了 `: Record<...>` 注解 | 改 `satisfies` |
| CI 类型全绿但线上崩 | `any` 太多 | 开 strict 逐条修 |

## 六、五个坑

1. **用 `any` 接接口返回**
   现象：字段改名线上才炸。
   怎么避免：`unknown` + 守卫/校验库。

2. **以为接口能约束运行时**
   现象：后端少传字段，前端崩。
   怎么避免：边界处验证。

3. **`as` 一路断言**
   现象：类型全过，逻辑全错。
   怎么避免：只在收窄后断言，优先守卫。

4. **用 `enum` 做跨包常量**
   现象：产物里带运行时代码、`const enum` 有编译差异。
   怎么避免：用 `as const` 对象 + 联合类型。

5. **忘了 `noUncheckedIndexedAccess`**
   现象：`arr[i]` 当一定有值。
   怎么避免：开启并用可选链兜底。

## 七、本章要点与练习

**要点**

- 类型编译后消失，外部数据必须运行时验证；
- 结构类型看形状，字面量有多余属性检查；
- 收窄靠判别字段/typeof/in/守卫，`never` 做穷尽检查；
- `any` 关检查、`unknown` 强制收窄；
- 要"检查 + 保留字面量"用 `satisfies`。

**练习**

1. 把 `erase.ts` 里的 `as User` 去掉，换成守卫，验证运行结果变正确。
2. 给 `Shape` 加一个 `{ kind: 'line' }` 分支，只加类型不加实现，看 `never` 是否报错。
3. 用 `satisfies` 写一份 5 条路由的配置，验证 `path` 仍是字面量类型。
4. 把 `any-poison.ts` 全改成 `unknown`，统计需要几处守卫。
5. 开 `noUncheckedIndexedAccess` 后修 `arr[0].length` 类报错，写出两种修法。
