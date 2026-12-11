---
title: JS 的语言底座：作用域、this 与原型
module: 入门篇
summary: 变量到底存在哪、this 由谁决定、原型链怎么查找，这三件事决定你能不能看懂别人的代码。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「javascript」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

**JavaScript 的三个"反直觉"都来自同一件事：它不是按类设计的语言。** 这一章讲三件事：变量存在哪个作用域、`this` 由谁决定、原型链怎么查找；配合能在 Node 里直接跑的片段看实际输出。模块化与打包在工程化那一章，浏览器 DOM 与内存在前端运行时那一章，这里不展开。

```
① 变量作用域由"函数/块"决定，不是由花括号的视觉缩进决定
② this 由"调用方式"决定，不是由定义位置决定
③ 继承靠"原型链查找"，不是靠类的声明
```

### 作用域与提升

```
var       → 函数作用域，声明提升，初始值为 undefined
let/const → 块作用域，存在暂时性死区（TDZ）
function  → 函数声明整体提升，可提前调用
```

```js
console.log(a);      // undefined（提升，不报错）
var a = 1;

// console.log(b);  // ReferenceError：TDZ，声明前访问
let b = 2;
```

这解释了"为什么 for 循环里的 var 全是同一个 i"：var 在函数作用域只有一份；`let` 每轮新建绑定，回调里各取各的。

### this 的四条规则（按优先级）

```
① new 调用          → this = 新创建的对象
② 显式绑定          → fn.call/apply/bind 指定的对象
③ 方法调用 obj.fn() → this = obj
④ 独立调用 fn()     → 严格模式 undefined，非严格模式全局对象
箭头函数例外：this 取定义时外层作用域，无法被 call/apply 改变
```

判据："回调里 this 丢了"，先用调用方式判断是哪条规则命中；需要固定 this 时用箭头函数，或进入时 `const self = this`。

### 原型链与 new 的四步

`new Person()` 实际做四步：

```
① 创建一个空对象
② 把空对象的 [[Prototype]] 指向构造函数的 prototype
③ 把构造函数内的 this 指向这个新对象并执行
④ 构造函数没有返回对象时，返回这个新对象
```

```js
function Person(name) { this.name = name; }
Person.prototype.greet = function () { return `hi ${this.name}`; };

const p = new Person('w');
p.greet();                                    // 'hi w'
Object.getPrototypeOf(p) === Person.prototype; // true
```

对象查找属性：自身没有 → 沿 `__proto__` 向上 → 直到 `Object.prototype` → `null` 为止。

### Object.create 与 class 的等价关系

`class` 只是语法糖：类方法仍然挂在 `Person.prototype` 上，`extends` 仍然设置原型链。`Object.create(proto)` 直接以指定对象为原型创建新对象，和构造函数 + `prototype` 是同一条链的两种写法。

```js
const proto = { greet() { return `hi ${this.name}`; } };
const q = Object.create(proto);
q.name = 'w';
q.greet(); // 'hi w'，链上同样能找到 greet
```

### 值类型与引用类型

原始值（string/number/boolean/null/undefined/symbol/bigint）按值传递；对象/数组/函数按"引用的值"传递，拷贝的是指针不是内容。改副本影响原对象，说明复制的是引用或只做了浅拷贝。

一套合格的 JS 底座理解与一套不合格的，差别在作用域、this、原型三件事能对上实际输出：

- 合格：分清 var/let 绑定，this 按调用规则判断，原型链查找方向清楚，深浅拷贝不混淆。
- 不合格：循环回调全是最后一个值，方法解构后丢 this，把 class 当继承机制，浅拷贝当成深拷贝。

**底线：变量声明用 const/let；this 看调用方式不看定义位置；原型链沿 [[Prototype]] 向上；拷贝前先确认浅还是深。**

## 二、动手：在 Node 里验证 this、作用域与原型

1. 准备一段可直接运行的脚本，覆盖方法调用、箭头函数、bind 与循环绑定：

```js
// scope.js
const obj = {
  name: 'outer',
  regular() { return this.name; },
  arrow: () => this?.name,
};

console.log(obj.regular());                 // outer
console.log(obj.arrow());                   // undefined（外层 this 不是 obj）

const detached = obj.regular;
// console.log(detached());                 // 严格模式下 TypeError

const bound = obj.regular.bind(obj);
console.log(bound());                        // outer

for (var i = 0; i < 3; i++) setTimeout(() => console.log('var', i));
for (let j = 0; j < 3; j++) setTimeout(() => console.log('let', j));
```

2. 在 Node 里运行，对照实际输出：

```
$ node scope.js
outer
undefined
outer
var 3
var 3
var 3
let 0
let 1
let 2
```

预期：`var` 三次都打印 3（同一份变量，循环结束后回调才执行），`let` 打印 0/1/2（每轮独立绑定）；箭头函数取定义时外层 this，不是 obj。

3. 验证原型链与 `instanceof` 判断：

```js
// proto.js
function Person(name) { this.name = name; }
Person.prototype.greet = function () { return `hi ${this.name}`; };

const p = new Person('w');
console.log(Object.getPrototypeOf(p) === Person.prototype); // true
console.log(p instanceof Person);                           // true
console.log(p.__proto__.greet === Person.prototype.greet);  // true
```

```
$ node proto.js
true
true
true
```

预期：实例的原型指向构造函数的 prototype；类方法挂在 prototype 上，`instanceof` 沿原型链向上匹配。

**演练要求**：var/let 行为能用输出解释；this 按四条规则判断；new 四步说得清；Object.create 与 class 原型等价；深浅拷贝边界明确。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `undefined is not a function` | 方法被解构后失去 this | 调用方式与是否 bind/箭头包装 |
| 循环回调里全是最后一个值 | var 单绑定 | 是否应改为 let |
| `Cannot access 'x' before initialization` | TDZ 暂时性死区 | 声明顺序与 let/const 使用 |
| 修改副本影响原对象 | 浅拷贝 / 引用共享 | 复制方式与嵌套层级 |
| `instanceof` 判断失败 | 跨 realm（iframe/worker） | 是否用 Array.isArray 等专用判断 |
| 对象找不到方法却在原型上 | 没沿原型链查找 | getPrototypeOf 与链上定义位置 |
| 箭头函数方法读不到对象属性 | this 取外层作用域 | 方法是否误用箭头函数定义 |
| 数字/字符串判断类型出错 | 原始值与对象包装混淆 | typeof 与 instanceof 的适用范围 |

## 四、五个坑

1. **在对象字面量里用箭头函数当方法**
   现象：方法里读不到对象自身的属性。
   原因：箭头函数 this 取定义时外层作用域，不是调用对象。
   怎么避免：对象方法用普通函数，需要固定 this 的回调用箭头函数。

2. **把方法当回调直接传**
   现象：`arr.map(obj.fn)` 执行时 this 丢失报错。
   原因：方法脱离对象后独立调用，命中独立调用规则。
   怎么避免：传 `obj.fn.bind(obj)` 或包一层箭头函数 `() => obj.fn()`。

3. **循环里用 var 绑定**
   现象：延时回调里全部拿到循环结束后的最终值。
   原因：var 只有一份函数作用域绑定。
   怎么避免：循环计数用 let，每轮独立绑定。

4. **深拷贝用 JSON.parse(JSON.stringify(x))**
   现象：Date 变字符串、undefined 丢失、循环引用直接抛错。
   原因：该方法只支持可 JSON 序列化的子集。
   怎么避免：复杂对象用 `structuredClone`，或按需手写深拷贝。

5. **在 class 里把方法写成箭头函数属性**
   现象：每个实例各持一份函数，内存翻倍。
   原因：实例属性函数不挂在 prototype 上，无法共享。
   怎么避免：方法写在类原型上，需要绑定 this 的场景再单独处理。

## 五、检查清单

```
[ ] 统一用 const/let，不用 var
[ ] 比较一律使用 ===
[ ] 方法用普通函数，回调用箭头函数
[ ] this 按 new/显式/方法/独立四条规则判断
[ ] 说得清 new 的四步与原型链查找方向
[ ] Object.create 与 class 的原型等价关系清楚
[ ] 拷贝前先确认是浅还是深
[ ] 复杂对象拷贝用 structuredClone
[ ] 跨 realm 类型判断用专用方法而非 instanceof
[ ] 片段能在 Node 里跑出预期输出再下结论
```
