---
title: 第 5 章 · 函数与模块：把代码拆开
module: 入门篇
summary: 学会定义函数、参数返回值与局部全局作用域，看懂三种模块导入写法，把重复代码拆成可复用文件。
minutes: 35
---

## 一、先弄懂它是什么

想象后厨菜谱："算一份总价"这道菜，原料是单价、数量、折扣，成品是总价；同一个配方不会做十次就重写十遍。**函数**就是这份有名字、有原料入口、有成品出口的配方。**模块**则是把几份相关菜谱装订成一本册子，别的厨房想做某道菜，直接拿来翻就行。

一句话定义：函数是用 `def` 定义的可重复调用代码，接收**参数（调用时传进去的值）**，通过 **`return` 交出返回值（算出来的结果）**；模块是一个 `.py` 文件，把函数和数据搬到别的文件里用。边界：函数内部赋值产生的是**局部变量（只在函数里活着）**，不会自动外泄；模块被 `import` 时会先被执行一遍，不只是把函数名字拿过来。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 函数 | `def` 定义的可复用代码段，有名字、参数表和返回值 |
| 参数 | 调用时传进去的值，分位置参数、默认参数、关键字参数 |
| 返回值 | `return` 交出的结果；不写 `return`，函数返回 `None` |
| 默认参数 | 定义时给参数一个默认值，调用不传就用它 |
| 关键字参数 | 调用时写 `名字=值`，顺序可以随意，可读性更好 |
| 作用域 | 变量活着的范围；函数内部是局部，函数外是全局 |
| 模块 | 一个 `.py` 文件，里面的函数能被别的文件 import |
| import | 找到模块文件、执行它、把里面的名字挂到一个对象上 |
| 元组 | 一组有序值；函数返回多个值时实际打包成一个元组 |
| `__main__` | 直接运行的脚本被标成 `__main__`，用来区分"自己跑"和"被导入" |

## 二、动手：写第一个函数，再拆成模块

**Step 1｜定义并调用一个函数**

```python
# 存成 ~/py-lab/func.py
def total_price(price, qty, discount=1.0):
    """算总价，discount 不传就是不打折"""
    return price * qty * discount

print(total_price(19.9, 3))            # 预期：59.7
print(total_price(19.9, 3, 0.8))       # 预期：47.76
```

四要素是 `def` + 函数名 + 参数表 + `return`。报 `missing 1 required positional argument` 是必填参数没传够；调用结果是 `None`，先查是不是漏写了 `return`。

**Step 2｜试默认参数、关键字参数和作用域**

```python
def connect(host, port=22, user="root", timeout=10):
    return f"{user}@{host}:{port} timeout={timeout}"

print(connect("127.0.0.1"))
print(connect(user="dev", host="192.0.2.10"))
# 预期：root@127.0.0.1:22 timeout=10；dev@192.0.2.10:22 timeout=10

count = 0
def inc():
    global count      # 声明要改的是全局变量
    count += 1
def local():
    count = 99        # 新的局部变量，不影响外面
inc(); local(); print(count)   # 预期：1
```

默认参数不要写成可变对象（如空列表），它只在定义时创建一次，会跨调用累积；需要空容器就写 `items=None`，函数内部再新建。函数内部赋值就产生局部变量，要改全局必须显式 `global`；新手尽量少用，值靠参数进、返回值出。

**Step 3｜拆成两个文件，练三种 import 写法**

先建 `~/py-lab/tools.py`：

```python
def human_size(n):
    for unit in ["B", "KB", "MB", "GB"]:
        if n < 1024:
            return f"{n:.1f}{unit}"
        n /= 1024
    return f"{n:.1f}TB"
```

再建同目录 `~/py-lab/main.py`，三种写法任选其一：

```python
import tools                  # 用 tools.human_size(...)
import tools as t             # 用 t.human_size(...)
from tools import human_size  # 直接用 human_size(...)
print(human_size(1536000))    # 预期：1.5MB
```

```bash
cd ~/py-lab && python3 main.py
# 预期：1.5MB
```

**Step 4｜故意改名，读懂模块找不到的报错**

把 `tools.py` 改名后再跑，预期看到 `ModuleNotFoundError: No module named 'tools'`。先查文件名拼写和当前运行目录：`python3 sub/main.py` 与 `cd sub && python3 main.py` 的搜索目录可能不同。"直接运行才做"的代码放进 `if __name__ == "__main__":` 块，避免导入时触发副作用。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `ModuleNotFoundError: No module named 'tools'` | 模块不在搜索路径里，或名字拼错 | 文件名拼写、当前运行目录，`cd` 到模块旁边再跑 |
| `NameError: name 'xxx' is not defined` | 函数/变量没定义，或 import 没引进名字 | 定义是否存在，import 写的是哪个名字 |
| 调用结果是 `None` | 函数漏写 `return`，或返回值没接 | 函数体有没有 `return`，调用处有没有接收结果 |
| `missing 1 required positional argument` | 必填参数调用时没传 | 对照函数参数表，逐个补齐 |
| 默认参数列表越积越长 | 默认参数用了可变对象 | 改成 `items=None`，函数内部再新建容器 |
| 函数里改外面变量不生效 | 函数内赋值被当成局部变量 | 确认是否需要 `global`，优先参数传递和返回值 |
| 导入模块时立刻执行一段代码 | 模块顶层写了直接执行的语句 | 把执行代码放进 `if __name__ == "__main__":` 块 |

## 四、五个坑

1. **默认参数用可变对象**：空列表、空字典在函数定义时只创建一次，之后每次调用共用同一个，上次追加的内容留到下次，返回列表越积越长。正确写法是默认值写 `None`，函数内部再 `items = items or []`。

2. **把局部变量当全局变量用**：函数内部赋值的变量只在函数里活着；想改全局不加 `global`，会被当成新建局部变量，打印值和预期对不上。数据靠参数进、返回值出，少碰全局。

3. **import 路径只看文件位置**：模块搜索的是运行时所在目录，不是 `.py` 文件自己所在目录。从别的目录用相对路径启动脚本就可能找不到模块；排错先 `pwd` 看当前目录，再核对文件名和拼写。

4. **模块一被导入就执行顶层代码**：`import` 会先把模块从头到尾执行一遍，顶层直接写打印、联网、删文件，导入时就会触发副作用。"直接运行才做"的代码放进 `if __name__ == "__main__":` 块。

5. **返回多个值却当成多个参数理解**：`return a, b` 实际打包成一个元组，调用处用 `x, y = func(...)` 解包。直接拿返回值去下标或传参，类型会对不上；多返回值就是"一个元组拆成多个名字"。

## 五、检查清单

```text
[ ] 能用 def 写出带参数和 return 的函数，并说出四要素
[ ] 会用默认参数和关键字参数，知道不传就走默认值
[ ] 能解释局部与全局作用域的区别，知道少用 global
[ ] 会把函数写进单独的 .py 模块，认出三种 import 写法
[ ] 能读懂 ModuleNotFoundError，先查文件名和运行目录
[ ] 知道不写 return 的函数返回 None，能接住返回值再使用
[ ] 会用 if __name__ == "__main__": 区分直接运行与被导入
[ ] 在 ~/py-lab 有自己的 func.py 和 tools.py，敢改参数和函数名重跑
```
