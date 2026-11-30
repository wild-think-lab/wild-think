---
title: JS 的语言底座：作用域、this 与原型
module: 入门篇
summary: 变量到底存在哪、this 由谁决定、原型链怎么查找，这三件事决定你能不能看懂别人的代码。
minutes: 50
---

## 一、先弄懂它是什么

**JavaScript 的三个"反直觉"都来自同一件事：它不是按类设计的语言。**

```
① 变量作用域由"函数/块"决定，不是由花括号的视觉缩进决定
② this 由"调用方式"决定，不是由定义位置决定
③ 继承靠"原型链查找"，不是靠类的声明
```

### 作用域与提升

```
var    → 函数作用域，声明提升，值为 undefined
let/const → 块作用域，存在"暂时性死区"（TDZ）
function 声明 → 整体提升（可提前调用）
```

```js
console.log(a);      // undefined（提升）
var a = 1;

// console.log(b);   // ReferenceError：TDZ
let b = 2;
```

**这解释了"为什么 for 循环里的 var 全是同一个 i"**：var 在函数作用域，只有一份；`let` 每轮新建绑定。

### this 的四条规则（按优先级）

```
① new 调用        → this = 新创建的对象
② 显式绑定        → fn.call/apply/bind 指定的对象
③ 方法调用 obj.fn() → this = obj
④ 独立调用 fn()    → 严格模式 undefined，非严格模式全局对象
箭头函数例外：this 取定义时外层作用域，且无法被 call/apply 改变
```

**判据**："回调里 this 丢了" → 用箭头函数，或在进入时 `const self = this`。

### 原型链查找

```
对象查找属性 → 自身没有 → 沿 __proto__ 向上 → 直到 Object.prototype → null
```

```js
function Person(name) { this.name = name; }
Person.prototype.greet = function () { return `hi ${this.name}`; };

const p = new Person('w');
p.greet();                       // 'hi w'：greet 在原型上
Object.getPrototypeOf(p) === Person.prototype;  // true
```

**class 只是语法糖**：`class A {}` 的方法仍然挂在 `A.prototype` 上，`extends` 仍然设置原型链。

### 值类型与引用类型

```
原始值：string/number/boolean/null/undefined/symbol/bigint  → 按值传递
对象/数组/函数 → 按"引用的值"传递（拷贝的是指针，不是内容）
```

```js
const o = { a: 1 };
const p2 = o;          // 同一对象
p2.a = 2;              // o.a 也变成 2
const copy = { ...o }; // 浅拷贝：一层
```

**判据**："改了副本原对象也变" → 你复制的是引用或者只做了浅拷贝。

## 二、动手：验证 this 与原型

```js
// scope.js
const obj = {
  name: 'outer',
  regular() { return this.name; },
  arrow: () => this?.name,
};

console.log(obj.regular());                  // outer
console.log(obj.arrow());                    // undefined（外层 this 不是 obj）

const detached = obj.regular;
// console.log(detached());                  // 严格模式下 TypeError

const bound = obj.regular.bind(obj);
console.log(bound());                        // outer

for (var i = 0; i < 3; i++) setTimeout(() => console.log('var', i));
for (let j = 0; j < 3; j++) setTimeout(() => console.log('let', j));
```

```bash
node scope.js
```

**观察点**：`var` 三次都打印 3（同一份变量，循环结束后才执行），`let` 打印 0/1/2（每轮独立绑定）。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `undefined is not a function` | 方法被解构后失去 this | 用 `.bind` 或箭头函数包装 |
| 循环回调里全是最后一个值 | `var` 单绑定 | 改 `let` |
| `Cannot access 'x' before initialization` | TDZ | 声明顺序 |
| 修改副本影响原对象 | 浅拷贝 / 引用共享 | `structuredClone` 或深拷贝 |
| `instanceof` 判断失败 | 跨 realm（iframe/worker） | 用 `Array.isArray` 等专用判断 |

## 四、五个坑

1. **在对象字面量里用箭头函数当方法**：this 不是该对象。
2. **把方法当回调直接传**：`arr.map(obj.fn)` 丢失 this。
3. **用 `==` 比较**：`'' == 0` 为 true，一律用 `===`。
4. **深拷贝用 `JSON.parse(JSON.stringify(x))`**：丢 Date/undefined/循环引用。
5. **在 class 里把方法写成箭头函数属性**：每个实例一份函数，内存翻倍。

## 五、检查清单

```
[ ] 统一用 const/let，不用 var
[ ] 比较一律 ===
[ ] 方法用普通函数，回调用箭头函数
[ ] 拷贝前先确认是浅还是深
[ ] 复杂对象拷贝用 structuredClone
```
