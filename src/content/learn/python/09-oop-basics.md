---
title: 第 9 章 · 面向对象基础：把数据和行为放进一个盒子（手把手）
module: 熟练篇
summary: 从一段用字典硬拼的脚本讲起，逐步引出类、实例、属性、方法、继承与组合，每一步都跑一遍看对象内部状态，最后判断什么该写类、什么不该。
minutes: 95
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

- **Python 3.10+**：`python3 -V`
- **虚拟环境**：按[第 8 章](/wild-think/learn/python/08-venv-and-deps/)建好 `.venv` 并激活
- **工作目录**：`mkdir -p ~/py-lab/oop && cd ~/py-lab/oop`

```bash
cd ~/py-lab/oop
source ~/py-lab/.venv/bin/activate 2>/dev/null || python3 -m venv .venv && source .venv/bin/activate
python -V
# 预期：Python 3.10+
```

**Windows**：激活用 `.venv\Scripts\activate`，`python3` 换 `python`。

## 一、先弄懂：为什么要类

先看一段真实会写出来的脚本——用字典表示一台服务器：

```python
host = {"name": "srv-1", "cpu": 4, "mem_gb": 16, "running": False}
host["running"] = True
print(f'{host["name"]} 内存 {host["mem_gb"]}G')
```

能跑，但问题有三：

1. **拼错键不报错**：`host["memgb"]` 只在运行时 KeyError；
2. **行为散落**：开机、关机逻辑要写成一堆函数，还要手动把 `host` 传进去；
3. **无法约束**：谁都能往里塞任意键，数据没有形状。

类把"数据（属性）"和"操作这些数据的函数（方法）"**绑定在一起**，形成一个有明确边界的盒子。

### 类、实例、属性、方法的区别

| 概念 | 含义 | 例子 |
| --- | --- | --- |
| 类 | 模板/图纸 | `Server` |
| 实例/对象 | 按图纸造出来的具体东西 | `srv1 = Server("srv-1")` |
| 属性 | 挂在对象上的数据 | `srv1.mem_gb` |
| 方法 | 挂在类上、第一个参数是 `self` 的函数 | `srv1.start()` |
| `self` | 指"当前这个对象" | 调用时自动传入 |

**记住一句**：类不会自己干活，`实例.方法()` 才是干活的那一下。

### 什么时候该写类，什么时候别写

| 该写类 | 别写类 |
| --- | --- |
| 一组数据 + 一组只操作这组数据的函数 | 只有一个函数，没有状态 |
| 需要多个实例各自保存状态 | 纯计算，输入输出即完 |
| 状态有生命周期（连接、会话、任务） | 只是打包几个常量 |
| 需要继承/多态扩展 | 用字典 + 几个函数就够 |

**判断标准**：如果一个"类"里只有 `__init__` 和一个方法，且方法不读 `self`，它大概率该是个函数。

## 二、动手 A：从字典改造成类

### 第 1 步：写出最小可用的类

```python
# server_v1.py
class Server:
    def __init__(self, name: str, cpu: int, mem_gb: int):
        self.name = name
        self.cpu = cpu
        self.mem_gb = mem_gb
        self.running = False

    def start(self) -> None:
        if self.running:
            print(f"{self.name} 已经在运行")
            return
        self.running = True
        print(f"{self.name} 启动完成")


srv1 = Server("srv-1", 4, 16)
srv2 = Server("srv-2", 8, 32)

srv1.start()
srv1.start()
print(srv1.running, srv2.running)
```

```bash
python server_v1.py
# 预期：
# srv-1 启动完成
# srv-1 已经在运行
# True False
```

**`True False` 这一行是关键**：两个实例的状态互不影响，因为属性挂在各自对象上。

### 第 2 步：看对象内部到底存了什么

```python
# inspect_obj.py
from server_v1 import Server

s = Server("srv-9", 2, 8)
print(s.__dict__)
print(type(s), type(Server))
print(isinstance(s, Server))
```

```bash
python inspect_obj.py
# 预期：
# {'name': 'srv-9', 'cpu': 2, 'mem_gb': 8, 'running': False}
# <class '__main__.Server'> <class 'type'>
# True
```

**`__dict__` 里没有方法**：方法是类上的，实例只存数据。这就是为什么两个实例能共享方法却不共享数据。

### 第 3 步：加一个"计算属性"和一个"类属性"

```python
# server_v2.py
from server_v1 import Server


class Server(Server):
    # 类属性：所有实例共享
    kind = "vm"

    def __init__(self, name, cpu, mem_gb):
        super().__init__(name, cpu, mem_gb)
        self.tags = []

    # 计算属性：不存数据，按需算
    @property
    def spec(self) -> str:
        return f"{self.cpu}C{self.mem_gb}G"

    def add_tag(self, tag: str) -> None:
        if tag in self.tags:
            return
        self.tags.append(tag)


s = Server("srv-3", 4, 16)
s.add_tag("prod")
s.add_tag("prod")
print(s.spec, s.tags, s.kind)
# 预期：4C16G ['prod'] vm

s.spec = "8C32G"
# 预期：AttributeError: property 'spec' of 'Server' object has no setter
```

**`@property` 让方法用起来像属性**，同时挡住赋值——这是"只读派生值"的标准做法。

### 第 4 步：`__repr__` 让调试好过

```python
# server_v3.py
class Server:
    def __init__(self, name, cpu, mem_gb):
        self.name = name
        self.cpu = cpu
        self.mem_gb = mem_gb

    def __repr__(self) -> str:
        return f"Server(name={self.name!r}, cpu={self.cpu}, mem_gb={self.mem_gb})"


print(Server("srv-1", 4, 16))
print([Server("a", 1, 2), Server("b", 2, 4)])
# 预期：
# Server(name='srv-1', cpu=4, mem_gb=16)
# [Server(name='a', cpu=1, mem_gb=2), Server(name='b', cpu=2, mem_gb=4)]
```

**没有 `__repr__` 时**，打印出来是 `<__main__.Server object at 0x...>`，排查时毫无信息量。

## 三、动手 B：继承与组合，选哪个

### 第 1 步：继承——"是一种"

```python
# shapes.py
from abc import ABC, abstractmethod


class Shape(ABC):
    @abstractmethod
    def area(self) -> float:
        ...

    def describe(self) -> str:
        return f"{type(self).__name__} 面积 {self.area():.2f}"


class Circle(Shape):
    def __init__(self, r: float):
        self.r = r

    def area(self) -> float:
        return 3.14159 * self.r ** 2


class Rect(Shape):
    def __init__(self, w: float, h: float):
        self.w, self.h = w, h

    def area(self) -> float:
        return self.w * self.h


for s in (Circle(2), Rect(3, 4)):
    print(s.describe())
```

```bash
python shapes.py
# 预期：
# Circle 面积 12.57
# Rect 面积 12.00
```

```python
Shape()
# 预期：TypeError: Can't instantiate abstract class Shape without an implementation for abstract method 'area'
```

**抽象基类的作用**：强制子类实现 `area()`，漏写直接报错，而不是运行时才炸。

### 第 2 步：组合——"有一个"

```python
# composed.py
class Disk:
    def __init__(self, path: str, size_gb: int):
        self.path = path
        self.size_gb = size_gb

    def mount(self) -> str:
        return f"{self.path} 挂载 {self.size_gb}G"


class Host:
    def __init__(self, name: str):
        self.name = name
        self.disks: list[Disk] = []

    def attach(self, disk: Disk) -> None:
        self.disks.append(disk)

    def total_gb(self) -> int:
        return sum(d.size_gb for d in self.disks)


h = Host("srv-1")
h.attach(Disk("/data", 500))
h.attach(Disk("/backup", 1000))
print(h.total_gb(), [d.mount() for d in h.disks])
# 预期：1500 ['/data 挂载 500G', '/backup 挂载 1000G']
```

**为什么这里用组合不用继承**：Host 不是一种 Disk，它是"有" Disk。硬用继承会得到 `Host(Disk)` 这种荒谬结构。

| 场景 | 选 |
| --- | --- |
| A 是 B 的一种 | 继承 |
| A 有/使用 B | 组合 |
| 想复用 B 的代码但不是同类 | 组合 |
| 多层继承超过 2 层 | 大概率该改成组合 |

### 第 3 步：`super()` 与 MRO

```python
# mro.py
class A:
    def who(self):
        return "A"


class B(A):
    def who(self):
        return "B -> " + super().who()


class C(A):
    def who(self):
        return "C -> " + super().who()


class D(B, C):
    def who(self):
        return "D -> " + super().who()


print(D().who())
print([c.__name__ for c in D.__mro__])
# 预期：
# D -> B -> C -> A
# ['D', 'B', 'C', 'A', 'object']
```

**MRO 是"方法查找顺序"**，`super()` 不是"调用父类"，而是"按 MRO 找下一个"。菱形继承时这一点决定一切。

## 四、动手 C：把类用在一个真实小任务里

### 第 1 步：需求

写一个"批量检查主机存活"的小工具，要求：能加主机、能设置超时、能汇总结果。

### 第 2 步：实现

```python
# checkhosts.py
from dataclasses import dataclass, field


@dataclass
class HostResult:
    name: str
    ok: bool
    detail: str = ""


@dataclass
class Checker:
    timeout: float = 1.0
    hosts: list[str] = field(default_factory=list)
    results: list[HostResult] = field(default_factory=list)

    def add(self, *names: str) -> "Checker":
        self.hosts.extend(names)
        return self

    def run(self, probe) -> list[HostResult]:
        self.results = [probe(h, self.timeout) for h in self.hosts]
        return self.results

    def summary(self) -> str:
        up = sum(r.ok for r in self.results)
        return f"共 {len(self.results)} 台，在线 {up} 台"


def fake_probe(host: str, timeout: float) -> HostResult:
    return HostResult(host, ok=not host.endswith("9"), detail=f"timeout={timeout}")


if __name__ == "__main__":
    c = Checker(timeout=0.5).add("srv-1", "srv-2", "srv-9")
    for r in c.run(fake_probe):
        print(r)
    print(c.summary())
```

```bash
python checkhosts.py
# 预期：
# HostResult(name='srv-1', ok=True, detail='timeout=0.5')
# HostResult(name='srv-2', ok=True, detail='timeout=0.5')
# HostResult(name='srv-9', ok=False, detail='timeout=0.5')
# 共 3 台，在线 2 台
```

**`@dataclass` 省掉了 `__init__`、`__repr__`、`__eq__`**，纯数据容器首选它；`field(default_factory=list)` 避免可变默认值被所有实例共享这个经典坑。

### 第 3 步：验证可变默认值的坑

```python
class Bad:
    def __init__(self, items=[]):
        self.items = items


a, b = Bad(), Bad()
a.items.append(1)
print(b.items)
# 预期：[1] —— b 也被污染了
```

```python
class Good:
    def __init__(self, items=None):
        self.items = [] if items is None else items


a, b = Good(), Good()
a.items.append(1)
print(b.items)
# 预期：[]
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `TypeError: missing 1 required positional argument: 'self'` | 用类名直接调实例方法 | 先实例化再调用 |
| `AttributeError` | 属性名拼错 / 没在 `__init__` 赋值 | `obj.__dict__` 看有什么 |
| 两个实例数据串了 | 可变默认值 / 类属性当实例用 | 改 `None` + 在 `__init__` 建 |
| `super()` 报错 | 多层继承顺序不对 | `Cls.__mro__` |
| `property` 赋值失败 | 没写 setter | 加 `@x.setter` 或别赋值 |
| 打印只有内存地址 | 没定义 `__repr__` | 加 `__repr__` |
| 抽象类不能实例化 | `ABC` + `abstractmethod` 生效 | 实现所有抽象方法 |
| dataclass 报缺默认值 | 有默认值字段排在有值字段前 | 调整字段顺序 |

## 六、五个坑

1. **可变默认参数**
   现象：第二个实例莫名带着第一个的数据。
   原因：默认值在函数定义时求值一次，所有实例共享。
   怎么避免：`def __init__(self, items=None)`，内部再建。

2. **类属性当实例状态用**
   现象：改一个实例，所有实例都变了。
   原因：类属性是所有实例共享的。
   怎么避免：状态放 `__init__` 里的 `self.xxx`。

3. **为了继承而继承**
   现象：`class Car(Engine)`，越写越乱。
   原因：不是"是一种"关系。
   怎么避免：默认用组合，确认是 is-a 才继承。

4. **一个类几百行干所有事**
   现象：改一处崩三处。
   原因：类承担了太多职责。
   怎么避免：按"数据 + 只操作它的方法"拆，一个类一个变化理由。

5. **重写 `__eq__` 不重写 `__hash__`**
   现象：对象放进 `set` 报 `unhashable`。
   原因：Python 里定义 `__eq__` 会自动把 `__hash__` 置 None。
   怎么避免：同时定义 `__hash__`，或用 `@dataclass(frozen=True)`。

## 七、本章要点与练习

**要点**

- 类 = 数据 + 只操作这组数据的函数；`self` 指当前实例；
- 实例数据在 `__dict__`，方法在类上；
- `@property` 做只读派生值，`__repr__` 让调试可读；
- is-a 用继承，has-a 用组合，默认选组合；
- `super()` 按 MRO 找下一个，不是简单调父类；
- 纯数据容器用 `@dataclass`，注意可变默认值。

**练习**

1. 把第 7 章的文件处理脚本改成一个 `LogReader` 类，带 `read()`、`stats()` 方法。
2. 给 `Server` 类加 `stop()`，重复停止不报错，并写 `__repr__`。
3. 用抽象基类实现"三种存储后端"（local/s3/memory），统一 `put/get` 接口。
4. 用组合实现 `Cluster` 包含多个 `Server`，提供 `total_cpu()`。
5. 故意写一个可变默认值导致串数据的类，再用 `None` 写法修好，对比输出。
