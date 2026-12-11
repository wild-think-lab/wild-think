---
title: 第 3 章 · 变量与数据类型：盒子怎么装东西（手把手）
module: 入门篇
summary: 把变量当"贴了名字的盒子"，用交互式逐行验证五类基础类型、类型转换与 f-string，并亲手复现"数字+文字"那个必踩报错。
minutes: 65
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **Python 3.10+**：`python3 -V` 有输出（推荐 3.12）
- **虚拟环境**：已按 [第 2 章](/wild-think/learn/python/02-install-and-run/) 建好 `.venv` 并会激活
- **编辑与运行**：任意编辑器 + 终端即可，不需要 IDE

**还没装？** Ubuntu：`sudo apt install -y python3 python3-venv`；Rocky：`sudo dnf install -y python3.12`；Windows：python.org 安装包勾选 Add to PATH。

> 本章所有示例都可在交互式 `python3` 里逐行验证，不需要建项目。

## 一、先弄懂：变量不是盒子本身，是名字

```python
age = 20
```

两件事：**在内存里创建一个整数对象 20**，**把名字 `age` 指向它**。

```python
a = [1, 2]
b = a          # b 指向同一个列表，不是复制
b.append(3)
print(a)       # [1, 2, 3] —— a 也变了
```

**这条是 Python 最容易出 bug 的认知**：赋值给可变对象（list/dict/set）只是贴了第二个名字。

要复制就显式：

```python
c = a.copy()      # 浅拷贝
import copy
d = copy.deepcopy(a)  # 深拷贝
```

## 二、动手 A：打开交互式，边敲边看

```bash
python3
# 预期：>>> 提示符
```

### 五类基础类型

```python
>>> type(42), type(3.14), type("hi"), type(True), type(None)
# 预期：int float str bool NoneType
>>> 7 // 2, 7 % 2, 7 / 2, 2 ** 10
# 预期：3 1 3.5 1024
>>> 0.1 + 0.2
# 预期：0.30000000000000004 —— 浮点误差，金额不要用 float
```

| 类型 | 例子 | 可变 | 常见用途 |
| --- | --- | --- | --- |
| `int` | `42` | 否 | 计数、ID |
| `float` | `3.14` | 否 | 科学计算（金额用 `decimal.Decimal`） |
| `str` | `"hi"` | 否 | 文本 |
| `bool` | `True/False` | 否 | 判断 |
| `NoneType` | `None` | 否 | "没有值" |

容器四件套：`list`（有序可变）、`tuple`（有序不可变）、`dict`（键值）、`set`（去重无序）。

```python
>>> nums = [3,1,2]; nums.sort(); nums
# 预期：[1, 2, 3]
>>> t = (1,2); t[0] = 9
# 预期：TypeError: 'tuple' object does not support item assignment
>>> d = {"a":1}; d["b"]=2; d
# 预期：{'a': 1, 'b': 2}
>>> set([1,1,2])
# 预期：{1, 2}
```

## 三、动手 B：类型转换（显式才行）

```python
>>> int("42"), float("3.5"), str(99), bool(0), bool("")
# 预期：42 3.5 '99' False False
>>> int("42a")
# 预期：ValueError: invalid literal for int() with base 10: '42a'
```

**Python 不做隐式"聪明"转换**，这是它和 JS/PHP 的关键差别。

## 四、动手 C：那个必踩报错

```python
>>> age = 20
>>> print("我今年 " + age + " 岁")
# 预期：TypeError: can only concatenate str (not "int") to str
```

四种修法，从差到好：

```python
print("我今年 " + str(age) + " 岁")   # 1 手工转换
print("我今年", age, "岁")            # 2 print 多参数（自动加空格）
print("我今年 %d 岁" % age)           # 3 旧式格式化
print(f"我今年 {age} 岁")             # 4 f-string（推荐）
```

f-string 还能直接算：

```python
>>> price, qty = 19.9, 3
>>> f"总价 {price*qty:.2f} 元"
# 预期：'总价 59.70 元'
```

## 五、动手 D：写一个能跑的小脚本

```bash
cat > calc.py <<'EOF'
name = input("商品名: ").strip()
price = float(input("单价: "))
qty = int(input("数量: "))
total = price * qty
print(f"{name} × {qty} = {total:.2f} 元")
if total >= 100:
    print("满 100，免运费")
else:
    print(f"还差 {100-total:.2f} 元免运费")
EOF
python3 calc.py
```

三个要点：`input()` 返回**永远是字符串**，要算数必须转；`strip()` 去掉误输入的空格；`:.2f` 控制两位小数。

## 六、动手 E：命名与作用域一瞥

```python
# 好名字
user_count = 3
is_active = True
# 坏名字
a = 3
flag = True
```

规则：小写+下划线、见名知意、不用 `list`/`dict`/`str` 当变量名（会覆盖内置）。

```python
x = 10
def f():
    x = 20      # 局部变量，不影响外面
f()
print(x)        # 10
```

想在函数里改全局必须 `global x`，但**尽量避免**，靠参数与返回值更清晰。

## 七、判据表

| 报错 | 原因 | 修法 |
| --- | --- | --- |
| `TypeError: can only concatenate str` | 数字拼字符串 | f-string 或 `str()` |
| `ValueError: invalid literal for int()` | 字符串里有非数字 | 校验输入，`try/except` |
| `NameError: name 'x' is not defined` | 变量未定义/拼错/作用域 | 检查定义顺序 |
| `TypeError: 'NoneType' object is not subscriptable` | 函数没返回值就索引 | 检查 `return` |
| `IndexError: list index out of range` | 下标越界 | 用 `len()` 判断 |
| `KeyError` | dict 键不存在 | `d.get(k, 默认值)` |

## 八、五个坑

1. **`input()` 直接当数字用**
   现象：`TypeError` 或字符串拼接出错。
   怎么避免：`int(input())` / `float(input())`，并处理异常。

2. **`b = a` 以为复制了列表**
   现象：改 b 影响 a。
   怎么避免：`a.copy()` 或 `copy.deepcopy`。

3. **用 `==` 比较浮点**
   现象：`0.1+0.2 == 0.3` 是 False。
   怎么避免：`abs(x-y) < 1e-9`，金额用 `Decimal`。

4. **用内置名当变量**
   现象：后面 `list()` 报 not callable。
   怎么避免：避开 `list/dict/str/id/type`。

5. **`is` 与 `==` 混用**
   现象：大整数/字符串比较结果不稳定。
   怎么避免：比值用 `==`，比 `None` 用 `is None`。

## 九、本章要点与练习

**要点**

- 变量是名字，可变对象的赋值只是多一个名字。
- 五类基础类型 + 四类容器，`tuple` 不可变、`set` 去重。
- 转换必须显式，Python 不猜。
- `input()` 返回字符串，算数前必转。
- f-string 是拼字符串的首选，`:.2f` 控制小数。

**练习**

1. 在交互式里对五类基础类型各做一次 `type()` 与运算，记录结果。
2. 复现"数字+文字"的 TypeError，用四种写法各修一次。
3. 写 `calc.py`，加上输入非法时的 `try/except` 提示。
4. 验证 `a=[1,2]; b=a` 与 `b=a.copy()` 的行为差异，解释原因。
