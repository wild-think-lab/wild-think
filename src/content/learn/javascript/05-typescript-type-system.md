---
title: TypeScript 类型系统：结构类型、收窄与 any 的边界
module: 进阶篇
summary: 类型编译后消失，结构类型匹配、控制流收窄，unknown 与 any 的边界及 as 与 satisfies 取舍。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「javascript」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

TypeScript 的类型是一套编译期检查系统：编译产物里一个类型都不会剩下，运行时不存在类型信息。源码经 tsc 或构建工具做类型检查（推断、收窄、报错），输出纯 JavaScript 产物，interface、type、泛型标注全部被擦除；浏览器或 Node 运行时，类型既不参与判断，也不抛类型错误。这一点决定了整条学习路径：类型能拦住的是写代码那一刻的形状错误；跨进程、跨网络、跨第三方库进来的数据，类型标注再漂亮，运行时照样可能不是那个形状。

### 类型在运行时完全不存在

interface 与 type 只是给编译器看的形状约定，不会生成任何运行时代码。类型标注不做运行时校验：传进来一个多字段、少字段、字段类型不符的对象，JS 引擎不会拦。真正在运行时起作用的只有少数带运行时语义的构造（如 enum、namespace），不要把它们当成类型校验工具。JSON 解析结果、第三方响应、URL 参数进入边界处，必须补运行时校验。

### 结构化类型与名义类型

TypeScript 采用结构化类型（structural typing，俗称鸭子类型）：两个类型只要成员形状对得上，就互相兼容，不看名字。

| 对比项 | 结构化类型（TS） | 名义类型（Java/C# 等） |
| --- | --- | --- |
| 兼容依据 | 成员形状是否一致 | 类型名是否相同或有继承关系 |
| 同名不同类 | 形状一致即可互传 | 必须显式继承或实现 |
| 典型风险 | 两个无关对象被误判等价 | 为兼容不得不写继承层级 |
| 典型收益 | 传字面量对象不用先声明类 | 类型边界更严格、可追溯 |

两个容易被忽略的机制：声明合并，同名 interface 会自动合并成员而不是覆盖，重复定义时字段叠加，排查问题先搜全项目同名声明；品牌类型绕过结构兼容，敏感类型需要在结构里塞一个不可伪造的标识（unique symbol 或私有字段），否则任何同形状对象都能蒙混过关。

### 泛型的约束与推断顺序

泛型解决把类型当参数传递的问题：函数或类型在多个成员之间复用同一个类型变量，同时保留成员之间的对应关系。推断顺序：先从实参推断类型变量，再用约束 extends 检查是否满足，最后把推断结果带回返回值。约束限定类型变量必须具备的能力；推断失败时编译器不会自动收窄成具体类型，常退回约束类型或 unknown；泛型只描述编译期形状，不能约束运行时取值范围，那要靠运行时校验。

### 收窄：依赖控制流与类型守卫

收窄 narrowing 不是新类型，而是编译器顺着代码的控制流，把一个宽类型缩成更具体的分支类型。

| 守卫写法 | 收窄依据 | 适用场景 |
| --- | --- | --- |
| typeof x === 'string' | 原始类型 | 字符串、数字、函数等 |
| x instanceof Date | 原型链 | 类实例、内置对象 |
| 'prop' in x | 属性存在性 | 联合类型按属性区分 |
| 判别字段加 switch | 字面量联合 | 判别联合 |

收窄跟着控制流走：在 if 分支内收窄，出了分支恢复宽类型；赋值之后收窄结果作废。类型守卫函数（返回 x is T 的函数）可以把收窄逻辑复用出去，但它本身也是编译期约定，运行时不强制。

### unknown、any 与断言的边界

| 写法 | 编译器态度 | 传播行为 |
| --- | --- | --- |
| unknown | 必须先收窄才能使用 | 安全：不收窄就报错 |
| any | 关闭一切检查 | 污染：沿赋值与调用链扩散 |
| as 断言 | 认定我比编译器懂 | 不做转换，只换标注 |
| satisfies | 校验值符合某类型 | 保留值原本的字面量推断 |

unknown 是安全版 any：拿到不可信数据先标 unknown，收窄成具体形状后再操作。any 会污染整条类型链，一个函数返回 any，调用方拿到 any 继续往下传，模块里再也查不出形状错误。as 只改标注不做运行时转换，raw as User 编译放行，但 raw 实际不是 User 时运行时照样取不到字段。satisfies 检查值是否符合类型，同时不把值推宽；as 是单方面覆盖，不做符合性校验。

### 三条必须记住的边界

类型不防运行时注入：JSON 解析结果、第三方响应、URL 参数进入边界处必须补运行时校验。断言不是校验：as 掩盖的错误只会后移到运行时，且更难定位。结构类型在跨边界不可靠：离开当前编译单元后，形状约定没有强制力，敏感标识要靠品牌类型或运行时守卫兜底。

合格类型使用与被类型拖住的差别在收窄位置、断言克制、any 治理与边界校验：

- 合格：不可信入口先 unknown，字面量用 satisfies 校验，判别联合穷尽兜底，跨边界补守卫。
- 不合格：为消报错滥用 as，返回 any 向下污染，把接口当运行时校验，结构类型下误判对象等价。

**底线：类型编译后擦除；跨边界数据补运行时校验；优先 unknown 不用 any；as 只在确知形状时用；satisfies 保留字面量推断；收窄随控制流；敏感标识用品牌类型兜底。**

## 二、动手：判别联合收窄、satisfies 校验配置与 as 的掩盖效果

1. 判别联合与穷尽兜底：

用判别字段 switch 收窄联合成员，default 分支把 s 赋给 never，一旦新增成员漏写 case 立刻报错。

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
```

default 分支把 s 赋给 never，给 Shape 新增成员而漏写对应 case 时，这里立刻报错。

2. satisfies 校验配置保留字面量：

satisfies 校验对象符合 AppConfig，同时保留字面量推断；值不符合类型时编译报错。

```ts
interface AppConfig {
  port: number;
  host: string;
  debug: boolean;
}

const config = {
  port: 3000,
  host: 'app.lab',
  debug: true,
} satisfies AppConfig;

// 取消注释会编译报错：port 是 string，不满足 AppConfig
// const badConfig = { port: '8080' } satisfies AppConfig;
```

值看起来合理却报错，核对成员类型、可选标记与字面量；satisfies 不把值推宽，字面量类型仍保留。

3. 观察 as 的掩盖效果：

as 断言编译期放行，运行时不做任何形状校验；raw 若不是该形状，取字段可能得到 undefined。

```ts
const raw: unknown = JSON.parse('{"name":"robin"}');
const user = raw as { name: string };
console.log(user.name);
```

```bash
# 依赖：本地已安装 typescript（npm i -D typescript）
npx tsc --noEmit shape.ts
```

as 那行编译通过，但 raw 若不是该形状，运行时取 name 可能得到 undefined；去掉 as 改用守卫逐步收窄，错误才能在编译期暴露。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 分支内报 Property does not exist on type never | 收窄后分支不可达，或联合成员漏匹配 | 判别字段取值与 case 是否对齐 |
| 断言后调用方法运行时抛 undefined is not a function | as 掩盖了真实形状 | 去掉 as，改用守卫逐步收窄 |
| 模块到处不报错改动后才发现形状错 | 某层返回 any 向下污染链 | 开 noImplicitAny，把 any 换成 unknown |
| 同名 interface 字段意外叠加 | 声明合并重复定义 | 全项目搜同名接口，确认合并结果 |
| 第三方数据直接标注成业务类型 | 结构类型不做运行时校验 | 入口处补守卫或 schema 校验 |
| satisfies 报错但值看起来合理 | 字面量被推断过宽或可选字段缺失 | 核对成员类型、可选标记与字面量 |

## 四、五个坑

1. **把接口当运行时校验**
   现象：跨边界传入形状不符的对象，运行时取不到字段才暴露问题。
   原因：类型编译后被擦除，interface 与 type 不生成运行时检查。
   怎么避免：跨边界数据补运行时校验，入口处用守卫或 schema 验证。

2. **为消报错滥用 as**
   现象：编译通过，错误后移到运行时且更难定位。
   原因：断言绕过检查，认定我比编译器懂，却不做形状转换。
   怎么避免：评审拒绝为消报错加的 as，确知形状时才断言，其余用守卫收窄。

3. **返回 any 的结果继续传递**
   现象：模块里到处不报错，改动后才发现形状错误。
   原因：一个 any 污染整条类型链，沿赋值与调用链扩散。
   怎么避免：逐步把 any 换成 unknown 加守卫，开 noImplicitAny 兜底。

4. **结构类型下误判对象等价**
   现象：两个无关同形状对象被互相传入，敏感标识被蒙混过关。
   原因：结构类型只看成员形状，不看类型名与身份。
   怎么避免：敏感标识加品牌类型，塞入不可伪造标识，不靠形状区分。

5. **泛型约束写太宽**
   现象：推断结果退回宽类型，返回值失去具体对应关系。
   原因：extends 约束过松，编译器无法保留成员间对应关系。
   怎么避免：约束到必要能力形状，推断失败时补充类型参数说明。

## 五、检查清单

```text
[ ] 不可信数据入口先标 unknown，收窄后再使用
[ ] 对象字面量优先用 satisfies 校验，而非整体标注类型
[ ] 代码评审拒绝为了消报错而加的 as 断言
[ ] 判别联合用 never 兜底分支校验穷尽性
[ ] 跨边界数据（JSON、第三方响应）补运行时校验
[ ] 排查类型问题先看控制流：收窄在哪一步被重置
[ ] 理解 any 会沿调用链污染，逐步替换为 unknown 加守卫
[ ] 敏感类型使用品牌类型，塞入不可伪造标识
[ ] 知道泛型只约束编译期形状，运行时取值范围另做校验
[ ] 开 noImplicitAny，避免隐式 any 漏网
```
