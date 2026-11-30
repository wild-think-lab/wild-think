---
title: TypeScript 类型系统：结构类型、收窄与 any 的边界
module: 进阶篇
summary: 类型编译后消失，结构类型匹配、控制流收窄，unknown 与 any 的边界及 as 与 satisfies 取舍。
minutes: 55
---

## 一、先弄懂它是什么

**TypeScript 的类型是一套"编译期检查系统"：编译产物里一个类型都不会剩下，运行时不存在类型信息。**

```
源码 .ts
   │  tsc / 构建工具做类型检查（推断、收窄、报错）
   ▼
纯 JavaScript 产物（interface、type、泛型标注全部被擦除）
   │
   ▼
浏览器 / Node 运行：类型既不参与判断，也不抛类型错误
```

**这一点决定了整条学习路径**：类型能拦住的是"写代码那一刻"的形状错误；跨进程、跨网络、跨第三方库进来的数据，类型标注再漂亮，运行时照样可能不是那个形状。

### 类型在运行时完全不存在

```
interface User { name: string }   // 编译后：什么都不留下
type Result = { ok: boolean }    // 编译后：什么都不留下
function greet(u: User) { ... }   // 参数标注被擦除，函数体原样输出
```

- `interface` 与 `type` 只是给编译器看的形状约定，不会生成任何运行时代码。
- 类型标注不做运行时校验：传进来一个多字段、少字段、字段类型不符的对象，JS 引擎不会拦。
- 真正在运行时起作用的只有少数带运行时语义的构造（如 enum、namespace），不要把它们当成"类型校验工具"。

### 结构化类型与名义类型

TypeScript 采用**结构化类型**（structural typing，俗称鸭子类型）：两个类型只要成员形状对得上，就互相兼容，不看名字。

| 对比项 | 结构化类型（TS） | 名义类型（Java/C# 等） |
| --- | --- | --- |
| 兼容依据 | 成员形状是否一致 | 类型名是否相同或有继承关系 |
| 同名不同类 | 形状一致即可互传 | 必须显式继承或实现 |
| 典型风险 | 两个无关对象被误判等价 | 为兼容不得不写继承层级 |
| 典型收益 | 传字面量对象不用先声明类 | 类型边界更严格、可追溯 |

```
interface LoginUser { name: string; id: number }
interface DBAccount { name: string; id: number }
// 结构一致：LoginUser 可直接传给需要 DBAccount 的位置
```

**两个容易被忽略的机制**：

- **声明合并**：同名 `interface` 会自动合并成员，而不是覆盖。重复定义同名接口时，字段会叠加，排查问题时先搜全项目同名声明。
- **品牌类型绕过结构兼容**：敏感类型（如"已校验过的邮箱"）需要在结构里塞一个不可伪造的标识（unique symbol 或私有字段），否则任何同形状对象都能蒙混过关。

### 泛型的约束与推断顺序

泛型解决的是"把类型当参数传递"的问题：函数或类型在多个成员之间复用同一个类型变量，同时保留成员之间的对应关系。

```
推断顺序：先从实参推断类型变量 → 再用约束（extends）检查是否满足 → 最后把推断结果带回返回值
```

```ts
// T 被约束为带 length 的形状；返回值类型跟着实参推断
function first<T extends { length: number }>(list: T): T {
  return list;
}

const arr = first([1, 2, 3]);   // arr 推断为 number[]
const text = first('hello');    // text 推断为 string
```

- **约束**（`extends`）限定类型变量必须具备的能力，例如约束成"有 length 属性"的形状，而不是任意类型。
- **推断失败**时编译器不会自动收窄成具体类型，常常退回约束类型或 unknown；约束写太宽，返回值就失去了具体信息。
- 泛型的边界：它只描述编译期形状，不能约束运行时取值范围（如"端口必须在 1024~65535"），那要靠运行时校验。

### 收窄：依赖控制流与类型守卫

**收窄（narrowing）不是新类型，而是编译器顺着代码的控制流，把一个宽类型缩成更具体的分支类型。**

```
宽类型 unknown / string | number
   │  typeof 判断、instanceof、in 判断、判别字段 switch
   ▼
具体分支类型（某个成员、某个字面量）
```

| 守卫写法 | 收窄依据 | 适用场景 |
| --- | --- | --- |
| `typeof x === 'string'` | 原始类型 | 字符串、数字、函数等 |
| `x instanceof Date` | 原型链 | 类实例、内置对象 |
| `'prop' in x` | 属性存在性 | 联合类型按属性区分 |
| 判别字段 + `switch` | 字面量联合 | 判别联合（discriminated union） |

- 收窄跟着控制流走：在 `if` 分支内收窄，出了分支恢复宽类型；赋值之后收窄结果作废。
- 类型守卫函数（返回 `x is T` 的函数）可以把收窄逻辑复用出去，但它本身也是编译期约定，运行时不强制。

### unknown、any 与断言的边界

| 写法 | 编译器态度 | 传播行为 |
| --- | --- | --- |
| `unknown` | 必须先收窄才能使用 | 安全：不收窄就报错 |
| `any` | 关闭一切检查 | 污染：沿赋值与调用链扩散 |
| `as` 断言 | 认定"我比编译器懂" | 不做转换，只换标注 |
| `satisfies` | 校验值符合某类型 | 保留值原本的字面量推断 |

- **unknown 是安全版 any**：拿到不可信数据先标 unknown，收窄成具体形状后再操作。
- **any 会污染整条类型链**：一个函数返回 any，调用方拿到 any，继续往下传，模块里再也查不出形状错误。
- **as 只改标注，不做运行时转换**：`raw as User` 编译放行，但 raw 实际不是 User 时，运行时照样取不到字段。
- **satisfies 与 as 的区别**：`satisfies` 检查值是否符合类型，同时不把值推宽（字面量仍保留）；`as` 是单方面覆盖，不做符合性校验。

### 三条必须记住的边界

1. **类型不防运行时注入**：JSON 解析结果、第三方响应、URL 参数，进入边界处必须补运行时校验。
2. **断言不是校验**：`as` 掩盖的错误只会后移到运行时，且更难定位。
3. **结构类型在跨边界不可靠**：离开当前编译单元后，形状约定没有强制力，敏感标识要靠品牌类型或运行时守卫兜底。

## 二、动手：判别联合收窄、satisfies 校验配置与 as 的掩盖效果

```ts
// shape.ts
type Shape =
  | { kind: 'circle'; radius: number }
  | { kind: 'rect'; width: number; height: number };

function area(s: Shape): number {
  switch (s.kind) {
    case 'circle':
      return Math.PI * s.radius * s.radius;
    case 'rect':
      return s.width * s.height;
    default: {
      const exhaustive: never = s;
      return exhaustive;
    }
  }
}

interface AppConfig {
  port: number;
  host: string;
  debug: boolean;
}

// satisfies：校验对象符合 AppConfig，同时保留字面量推断
const config = {
  port: 3000,
  host: 'app.lab',
  debug: true,
} satisfies AppConfig;

// 下面这行取消注释会编译报错：port 是 string，不满足 AppConfig
// const badConfig = { port: '8080' } satisfies AppConfig;

// as 断言：编译期放行，运行时不做任何形状校验
const raw: unknown = JSON.parse('{"name":"robin"}');
const user = raw as { name: string };
console.log(user.name);
```

```bash
# 依赖：本地已安装 typescript（npm i -D typescript）
npx tsc --noEmit shape.ts
```

**观察点**：`default` 分支把 `s` 赋给 `never`，一旦给 `Shape` 新增成员而漏写对应 `case`，这里立刻报错；`as` 那行编译通过，但 `raw` 若不是该形状，运行时取 `name` 可能得到 undefined。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 分支内报 "Property does not exist on type 'never'" | 收窄后分支不可达，或联合成员漏匹配 | 判别字段取值与 `case` 是否对齐 |
| 断言后调用方法运行时抛 undefined is not a function | `as` 掩盖了真实形状 | 去掉 `as`，改用守卫逐步收窄 |
| 模块里到处不报错，改动后才发现形状错了 | 某层返回 any 向下污染链 | 开 noImplicitAny，把 any 换成 unknown |
| 同名 interface 字段意外叠加 | 声明合并重复定义 | 全项目搜同名接口，确认合并结果 |
| 第三方数据直接标注成业务类型 | 结构类型不做运行时校验 | 入口处补守卫或 schema 校验 |
| `satisfies` 报错但值看起来合理 | 字面量被推断过宽或可选字段缺失 | 核对成员类型、可选标记与字面量 |

## 四、五个坑

1. **把接口当运行时校验**：类型编译后被擦除，跨边界数据必须补运行时校验。
2. **为消报错滥用 `as`**：断言绕过检查，错误后移到运行时且更难定位。
3. **返回 any 的结果继续传递**：一个 any 污染整条类型链，逐步换成 unknown 加守卫。
4. **结构类型下误判对象等价**：敏感标识要加品牌类型，不能只靠形状区分。
5. **泛型约束写太宽**：推断结果退回宽类型，返回值失去具体对应关系。

## 五、检查清单

```text
[ ] 不可信数据入口先标 unknown，收窄后再使用
[ ] 对象字面量优先用 satisfies 校验，而非整体标注类型
[ ] 代码评审拒绝"为了消报错"而加的 as 断言
[ ] 判别联合用 never 兜底分支校验穷尽性
[ ] 跨边界数据（JSON、第三方响应）补运行时校验
[ ] 排查类型问题先看控制流：收窄在哪一步被重置
```
