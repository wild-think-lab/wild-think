---
title: JS 的语言底座：作用域、this 与原型（手把手）
module: 入门篇
summary: 从"循环里三个按钮都打印 3"这个经典 bug 讲起，先弄清作用域链与提升、this 的四条绑定规则、原型链怎么查属性，再动手用 Node 逐步验证每一条规则，最后手写一个 bind 把它们串起来。
minutes: 120
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：本章只需要一个 JS 运行时，二选一——① Node.js（Rocky/CentOS 8+：`dnf module install nodejs:20`；Ubuntu 22.04/Debian 12：`apt install nodejs` 版本偏旧，建议换 NodeSource 源；CentOS 7 必须用 NodeSource，自带源只有 Node 6）；② 浏览器（`F12` → Console，零安装）。`node -v` 没输出就是没装好。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Node 18+ 或浏览器 | 执行 `.js` / 控制台 |
| 编辑器 | 任意 |

```bash
node -v
# 预期：v18.x 或更高（若无 node，全部实验改用浏览器控制台完成）
mkdir -p ~/js-lab/scope && cd ~/js-lab/scope
```

## 一、先弄懂：三张图看懂底层

### 作用域链

```text
函数内 → 外层函数 → ... → 全局
```

查变量**由内向外**逐层找，找到就停；都没找到就 `ReferenceError`（`var` 声明过但未赋值是 `undefined`，不报错）。

### 提升（hoisting）

| 声明 | 提升后 |
| --- | --- |
| `var a = 1` | `var a`（无值）提到顶部，赋值留在原地 |
| `function f(){}` | 整个函数提到顶部，可直接调用 |
| `let` / `const` | 提升但进入"暂时性死区"，赋值前访问报错 |

### this 的四条规则

| 调用形式 | this 是谁 | 优先级 |
| --- | --- | --- |
| `f()` 裸调用 | 严格模式 `undefined`，非严格 `globalThis` | 最低 |
| `obj.f()` | `obj` | 更高 |
| `f.call(x)` / `apply` / `bind` | `x` | 更高 |
| `new F()` | 新创建的对象 | 最高 |
| 箭头函数 | **没有自己的 this**，取定义处外层 | 不参与规则 |

### 原型链

```text
实例 → 构造函数.prototype → Object.prototype → null
```

`obj.x` 找不到就沿 `__proto__`（标准写法 `Object.getPrototypeOf`）往上找。

## 二、动手 A：作用域与提升

### 第 1 步：复现"三个按钮都打印 3"

```bash
cat > closure-bug.js <<'EOF'
// 模拟三个按钮，用 var 声明循环变量
var fns = [];
for (var i = 0; i < 3; i++) {
  fns.push(function () { return '参数=' + i; });
}
fns.forEach(function (f) { console.log(f()); });
EOF
node closure-bug.js
# 预期：三行都是 参数=3
```

**为什么**：`var i` 只有一个（函数/全局作用域），循环结束时 `i` 已是 3，三个闭包共享它。

### 第 2 步：用 `let` 修（每次迭代一个新绑定）

```bash
cat > closure-let.js <<'EOF'
var fns = [];
for (let i = 0; i < 3; i++) {
  fns.push(function () { return '参数=' + i; });
}
fns.forEach(function (f) { console.log(f()); });
EOF
node closure-let.js
# 预期：参数=0 / 参数=1 / 参数=2
```

### 第 3 步：验证提升与 TDZ

```bash
cat > hoist.js <<'EOF'
console.log(typeof f);        // 函数声明整体提升
function f() { return 1; }

console.log(a);               // var 提升成 undefined
var a = 5;

try {
  console.log(b);             // let 在 TDZ 里
} catch (e) {
  console.log('TDZ 报错:', e.constructor.name);
}
let b = 6;
EOF
node hoist.js
# 预期：function / undefined / TDZ 报错: ReferenceError
```

| 你以为 | 实际 |
| --- | --- |
| `let` 不提升 | 提升但不可访问（TDZ） |
| `var` 没提升 | 提升为 `undefined` |

## 三、动手 B：this 的四条规则

### 第 1 步：逐个验证

```bash
cat > this-rules.js <<'EOF'
'use strict';

const obj = {
  name: '水冰月',
  plain() { return this && this.name; },
  arrow: () => (this && this.name)     // 箭头取定义处（模块顶层）this
};

console.log('1 裸调用:', obj.plain.call(undefined));   // 严格模式下 this 是 undefined
console.log('2 方法调用:', obj.plain());               // obj
console.log('3 call:', obj.plain.call({ name: '水野亚美' }));
console.log('4 箭头:', obj.arrow());                   // 外层 this（此处为 undefined）

function Person(name) { this.name = name; }
const p = new Person('火野丽');
console.log('5 new:', p.name);
EOF
node this-rules.js
# 预期：1 裸调用: undefined / 2 方法调用: 水冰月 / 3 call: 水野亚美 / 4 箭头: undefined / 5 new: 火野丽
```

### 第 2 步：最常见的丢 this 场景

```bash
cat > this-lost.js <<'EOF'
const counter = {
  n: 0,
  inc() { this.n++; return this.n; }
};

const f = counter.inc;      // 取出方法，变成裸调用
try { f(); } catch (e) { console.log('丢了 this:', e.message); }

console.log('bind 后:', counter.inc.bind(counter)());
console.log('箭头包一层:', (() => counter.inc())());
EOF
node this-lost.js
# 预期：丢了 this: Cannot read properties of undefined ... / bind 后: 1 / 箭头包一层: 2
```

| 场景 | 修法 |
| --- | --- |
| 回调里传方法 | `bind(obj)` 或箭头包一层 |
| 类方法做事件回调 | 构造器里 `this.h = this.h.bind(this)` |
| 模板/事件回调 | 用箭头函数 |

### 第 3 步：手写一个 bind（考 this 的终极题）

```bash
cat > my-bind.js <<'EOF'
Function.prototype.myBind = function (ctx, ...args) {
  const fn = this;
  return function (...rest) {
    return fn.apply(ctx, args.concat(rest));
  };
};

function greet(greeting, punct) {
  return greeting + '，' + this.name + (punct || '');
}

const bound = greet.myBind({ name: '木野真琴' }, '你好');
console.log(bound('！'));
EOF
node my-bind.js
# 预期：你好，木野真琴！
```

## 四、动手 C：原型链

### 第 1 步：查一条链

```bash
cat > proto.js <<'EOF'
function Animal(name) { this.name = name; }
Animal.prototype.speak = function () { return this.name + ' 发出声音'; };

const cat = new Animal('露娜');
console.log('1:', cat.speak());
console.log('2 自有属性:', Object.keys(cat));
console.log('3 原型上有 speak:', 'speak' in Animal.prototype);
console.log('4 链:', Object.getPrototypeOf(cat) === Animal.prototype);
console.log('5 顶端:', Object.getPrototypeOf(Object.prototype));
console.log('6 instanceof:', cat instanceof Animal);
EOF
node proto.js
# 预期：1: 露娜 发出声音 / 2 自有属性: [ 'name' ] / 3 原型上有 speak: true / 4 链: true / 5 顶端: null / 6 instanceof: true
```

### 第 2 步：用 class 写同样的东西

```bash
cat > class-proto.js <<'EOF'
class Animal {
  constructor(name) { this.name = name; }
  speak() { return this.name + ' 发出声音'; }
}
class Cat extends Animal {
  speak() { return super.speak() + '（喵）'; }
}

const c = new Cat('亚提密斯');
console.log(c.speak());
console.log('方法在原型上而非实例上:', Object.hasOwn(c, 'speak') === false);
console.log('两层原型:', Object.getPrototypeOf(Object.getPrototypeOf(c)) === Animal.prototype);
EOF
node class-proto.js
# 预期：亚提密斯 发出声音（喵） / true / true
```

### 第 3 步：`__proto__` 与 `prototype` 别搞混

| 名字 | 挂在谁身上 | 含义 |
| --- | --- | --- |
| `prototype` | 函数 | `new` 出来的实例的原型 |
| `__proto__` | 任意对象 | 这个对象自己的原型 |
| `Object.getPrototypeOf(o)` | 推荐写法 | 同上，标准 API |

```bash
cat > proto-diff.js <<'EOF'
function F() {}
const o = new F();
console.log(F.prototype === Object.getPrototypeOf(o));          // true
console.log(typeof F.prototype);                                // object
console.log(Object.getPrototypeOf(F) === Function.prototype);   // true
EOF
node proto-diff.js
# 预期：true / object / true
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 循环回调全打印最后一个值 | `var` 共享绑定 | 改 `let` 或 IIFE |
| `Cannot read properties of undefined` | this 丢了 | 是否裸调用 |
| 箭头函数里 this 不对 | 箭头没有自己的 this | 换普通函数 |
| `x is not a function` | 原型链上没这个方法 | `Object.getPrototypeOf` 逐层看 |
| 赋值前访问报错 | TDZ | 声明提前 |
| 实例上多了一堆方法 | 方法写在构造器里 | 移到 `prototype` |

## 六、五个坑

1. **以为 `var` 有块级作用域**
   现象：if/for 里声明的变量跑到外面。
   怎么避免：默认 `const`，需要改再用 `let`。

2. **把方法当回调直接传**
   现象：this 变 undefined。
   怎么避免：`bind` 或箭头包一层。

3. **在对象字面量里用箭头当方法**
   现象：this 指向外层而不是对象。
   怎么避免：方法用简写 `foo() {}`。

4. **改 `prototype` 上的对象属性**
   现象：所有实例共享被改。
   怎么避免：实例数据放构造器，方法放原型。

5. **用 `__proto__` 做合并逻辑**
   现象：原型污染漏洞。
   怎么避免：只读用 `Object.getPrototypeOf`，拒绝合并不可信对象。

## 七、本章要点与练习

**要点**

- 作用域链由内向外；`var` 提升为 undefined，`let/const` 有 TDZ；
- this 看调用形式：裸调用 / 方法 / call-bind / new，箭头没有自己的 this；
- 原型链：实例 → 构造函数.prototype → Object.prototype → null；
- `prototype` 属于函数，`__proto__` 属于对象。

**练习**

1. 把 `closure-bug.js` 改用 IIFE 修复，验证输出 0/1/2。
2. 写一个 `myCall`，只用 `apply` 实现。
3. 用 `Object.create(null)` 造一个没有原型的字典，验证 `toString` 不存在。
4. 写三层 `class` 继承（动物→猫→布偶猫），每层用 `super` 打印。
5. 解释 `Object.hasOwn` 与 `in` 在原型链上的差异，各写一行验证。
