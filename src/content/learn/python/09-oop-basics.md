---
title: 第 9 章 · 面向对象基础：把数据和行为放进一个盒子
module: 熟练篇
summary: 搞清类、实例、继承与组合的取舍，学会判断什么时候真该写类，什么时候只是在过度设计。
minutes: 40
---

## 一、先弄懂它是什么

想象盖房子：先有一张**图纸**，上面写清楚这栋房子有几扇门、几扇窗；再按图纸一栋一栋盖出**具体的房子**，真正住人的是房子，不是图纸。面向对象里，图纸就是**类**，盖出来的房子就是**实例**。

一句话定义：面向对象是一种把"数据（属性）"和"操作数据的动作（方法）"绑在一起组织代码的方式；类是模板，实例是按模板造出的具体对象。它不强制所有代码都写成类，纯流程的脚本用函数往往更清楚。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 类（class） | 描述一类对象长什么样、能做什么的模板，用 `class` 定义 |
| 实例 | 按类造出的具体对象，每个实例各自保存自己的数据 |
| 属性 | 实例身上存的数据，如账户名、余额 |
| 方法 | 定义在类里的函数，操作这个实例自己的数据 |
| self | 方法里指向"当前这个实例"的引用，调用时由 Python 自动传入 |
| `__init__` | 造实例时最先执行的初始化方法，用来给属性赋初值 |
| 继承 | 表达"是一种"：子类复用父类的能力，再补充自己的部分 |
| 组合 | 表达"有一个/用一下"：把别的对象装进来，调用它的方法 |
| 不变量 | 对象必须一直满足的条件，如余额不能为负 |

首次出现的说法先就地讲清：**self** 就是"这栋房子自己"，方法里通过它读写当前实例的数据；**继承**用于"确实是一种"的关系，**组合**用于"手里拿着一个"的关系。

**什么时候真该用类**，看三条信号：

- 一组数据总是带着同样的动作一起出现（如余额总要校验后再改），分开传递容易漏掉校验。
- 需要多个独立副本，每个副本各自保存状态（多个账户、多台连接）。
- 想把"内部怎么算"藏起来，对外只留几个明确的方法。

反过来，三个信号说明你在过度设计：

- 只有数据、没有行为，却给每个字段配一对 getter/setter。
- 抽象层比实现还多，读代码要在 Interface、Abstract、Impl 之间跳好几层。
- 一个类几百行、十几个方法，承担了好几种职责，本该拆开。

## 二、动手：写一个账户类，再故意漏掉 self

**Step 1｜先写一个最小的类**

先看类的骨架：`__init__` 负责给属性赋初值，方法通过 self 操作实例数据。

```python
# account.py
class Account:
    def __init__(self, owner, balance=0):
        self.owner = owner        # 账户名
        self._balance = balance   # 余额，下划线表示内部使用

    def deposit(self, amount):
        self._balance += amount

    def show(self):
        print(self.owner, self._balance)
```

```bash
mkdir -p ~/lab/oop && cd ~/lab/oop
# 把上面代码存为 account.py 后运行
python3 -c "from account import Account; print(Account.__name__)"
# 预期：打印 Account，说明类定义语法正确、可以被导入
```

若报 `IndentationError`，先看方法行首是不是 4 个空格缩进；若报 `ModuleNotFoundError`，先 `pwd` 确认在 `~/lab/oop` 目录、文件名是 `account.py`。

**Step 2｜造出实例并调用方法**

在同目录另存一个入口文件，导入类、造出实例，验证数据和动作绑在一起。

```python
# main.py
from account import Account

acc = Account("小明", 100)
acc.deposit(50)
acc.show()
# 预期：输出 小明 150
```

若报 `NameError` 或导入失败，先看两个文件是否在同一目录、当前 `pwd` 是否在该目录。

**Step 3｜对比继承与组合的写法**

组合是把别的对象装进来用；继承是让子类成为父类的一种。先体会组合的结构。

```python
# service.py
class Report:
    def line(self, text):
        return text

class AccountService:
    def __init__(self):
        self.report = Report()   # has-a：手里有一个报表器

    def greet(self, name):
        print(self.report.line("hello " + name))

svc = AccountService()
svc.greet("小明")
# 预期：打印 hello 小明
```

若报 `AttributeError: 'AccountService' object has no attribute 'report'`，先看 `self.report` 是否在 `__init__` 里赋值；若打印结果为空，检查 `line` 方法有没有 `return text`。

判断口诀："是一种"用继承，"有一个、用一下"用组合；只是想复用工具函数时，组合比扯成父子类灵活得多。

**Step 4｜故意弄坏一次：方法漏掉 self**

把方法形参写成空的，观察 Python 自动传入实例时会报什么错。

```python
# demo.py
class Demo:
    def hi():
        print("hi")

d = Demo()
d.hi()
# 预期：TypeError: Demo.hi() takes 0 positional arguments but 1 was given
```

报错说明：实例调用方法时，Python 自动把实例本身作为第一个参数传进去，形参必须接住，这个形参就叫 self。self 只是约定名，写成别的也能跑，但全组必须统一用 self。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `TypeError: ... takes 0 positional arguments but 1 was given` | 方法忘了写 self 参数 | 报错方法的定义行，补上 self |
| `AttributeError: 'Account' object has no attribute '_balance'` | `__init__` 里没给属性赋值，或属性名拼错 | `__init__` 方法体、赋值语句的变量名 |
| `NameError: name 'Account' is not defined` | 类没导入，或类名拼错 | import 语句、类名大小写 |
| 余额绕过校验变成负数 | 外部直接改了内部字段，没走方法 | 调用处是否直接访问 `_balance` |
| 继承改一处、所有子类一起崩 | 为复用几行代码强行继承，耦合太紧 | 父子类是不是"确实是一种"，能否改成组合 |
| 实例之间数据互相串了 | 可变数据写在类层级（类属性）上，而不是实例上 | 属性写在 `__init__` 里还是类体里 |

## 四、五个坑

1. **方法漏写 self**：Python 调用实例方法时会自动把实例作为第一个参数传入；形参不接住就报 TypeError。每个实例方法的第一个形参都应是 self，用来指代当前这个实例。
2. **把可变默认参数写进 `__init__` 形参**：如 `def __init__(self, tags=[])`，这个列表在所有实例间共享，一个实例往里加，另一个也看得到。默认值应用 None，在 `__init__` 内部再新建空列表。
3. **为每个字段配一对 getter/setter**：Python 没有"字段必须私有"的传统，直接读属性、需要校验时再用 `@property`；一上来写样板访问器只会让类臃肿。
4. **为了少写几行就继承**：继承表达"是一种"，组合表达"有一个/用一下"；只是想复用工具函数时，把对象装进来（组合）比扯成父子类灵活得多，改动也更不容易牵连别处。
5. **类承担太多职责**：一个类既管数据、又管网络请求、又管输出格式，改一处要碰全类。按"数据、流程、IO"拆开，每个类只回答一类问题。

## 五、检查清单

```text
[ ] 能说清类是模板、实例是按模板造出的具体对象
[ ] 能写出 __init__ 给属性赋初值，并在方法里用 self 读写数据
[ ] 能区分继承（是一种）与组合（有一个），并在复用工具时优先选组合
[ ] 能说出三条"该用类"的信号和三条"过度设计"的信号
[ ] 遇到漏写 self 的 TypeError 能自己定位到方法定义行
[ ] 知道可变默认参数会在实例间共享，默认值应写 None
[ ] 能判断一个类是否职责过多、该不该拆
[ ] 有自己的练习目录（如 ~/lab/oop），敢改坏类看报错再修
```
