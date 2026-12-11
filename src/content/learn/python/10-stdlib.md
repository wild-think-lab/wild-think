---
title: 第 10 章 · 常用标准库：别再手写轮子
module: 熟练篇
summary: 掌握常用标准库的正确写法：路径、JSON、时间处理，不再为常规需求重复造轮子。
minutes: 35
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **Python 3.10+**：`python3 -V` 有输出（推荐 3.12）
- **虚拟环境**：已按 [第 2 章](/wild-think/learn/python/02-install-and-run/) 建好 `.venv` 并会激活
- **编辑与运行**：任意编辑器 + 终端即可，不需要 IDE

**还没装？** Ubuntu：`sudo apt install -y python3 python3-venv`；Rocky：`sudo dnf install -y python3.12`；Windows：python.org 安装包勾选 Add to PATH。

> 本章所有示例都可在交互式 `python3` 里逐行验证，不需要建项目。

## 一、先弄懂它是什么

常规需求——拼路径、计数分组、循环取序列、读写 JSON、解析命令行参数——Python 标准库大多已经提供成熟实现。自己手写容易在跨平台边界、空值、编码上出错。这一章讲几类高频标准库的正确姿势，以及什么时候该用标准库、什么时候引第三方。语言基础在前面章节。

### pathlib 处理路径

`pathlib.Path` 用对象表示路径，斜杠拼接自动适配系统，不用手写字符串拼接。支持 `/` 连接、`name`、`suffix`、`parent` 取组成部分，读写文件可直接调对象方法。相比手写字符串拼路径，pathlib 不会漏处理分隔符与相对目录。

### collections 计数与分组

`Counter` 统计可迭代对象中元素出现次数，一行完成词频与 Top 统计；`defaultdict` 给缺失键自动建默认容器，适合分组累加；`namedtuple` 给元组字段命名。需要计数、分组、默认值时先查 collections，不要手写字典判空累加。

### itertools 序列处理

`itertools` 提供惰性迭代工具：`chain` 串联多序列、`groupby` 相邻分组、`islice` 切片、`product` 笛卡尔积。迭代器惰性求值，不一次性展开全量，适合大序列。需要组合、切片、分组序列时优先用标准工具。

### json 读写

`json.dumps` 序列化对象为字符串，`json.loads` 解析字符串；读写文件用 `dump`/`load`。注意中文默认转义，要保留中文传 `ensure_ascii=False`；解析失败抛 `JSONDecodeError`。数字、布尔、空值与 Python 类型对应要清楚。

### argparse 命令行参数

`argparse` 定义位置参数、选项与帮助信息，自动生成用法说明。脚本需要带参运行时用它解析，不必手写 `sys.argv` 拆分。支持类型转换、默认值、必填校验与帮助文本。

### dataclasses 替代手写类

`@dataclass` 自动生成构造、比较与表示方法，存放纯数据的类不必手写 `__init__` 与 `__repr__`。行为复杂的类仍用普通类；只装字段数据时 dataclass 更简洁。

### 标准库与第三方库的分界

标准库覆盖通用、稳定的基础能力；专项需求（数据表格、Web 框架、科学计算）用成熟第三方库。分界原则：先查标准库有没有，有就不自己造；标准库不覆盖的领域，选维护活跃的第三方包。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| Path | pathlib 的路径对象，跨平台拼接与取部件 |
| Counter | 元素计数的字典子类 |
| defaultdict | 缺失键自动生成默认值的字典 |
| itertools | 惰性序列组合与切片工具集 |
| json | JSON 序列化与解析模块 |
| argparse | 命令行参数解析与帮助生成 |
| dataclass | 自动生成数据类样板方法 |
| 惰性求值 | 迭代器按需产出元素，不一次展开全量 |

合格用法与手写轮子的差别在先查标准库、用对象接口、注意编码与异常：

- 合格：路径用 Path，计数分组用 collections，序列用 itertools，JSON 注意中文与异常，参数用 argparse，数据类用 dataclass。
- 不合格：手写拼路径字符串，字典判空累加，自己解析命令行，手写数据类构造，重复造标准库已有工具。

**底线：路径用 pathlib，计数分组用 collections，序列组合用 itertools，JSON 注意 ensure_ascii 与异常，参数用 argparse，纯数据类用 dataclass；标准库没有再引第三方。**

## 二、动手：路径、JSON、时间各跑一遍

1. 用 pathlib 拼路径取部件：

```python
from pathlib import Path

p = Path("data") / "report.csv"
print(p.name, p.suffix, p.parent)
# 预期：report.csv、.csv、data；斜杠拼接自动适配系统分隔符
```

路径拼接不再手写 `/` 与 `os.path.join`；取文件名、后缀、父目录用对象属性。

2. 用 Counter 与 defaultdict 统计分组：

```python
from collections import Counter, defaultdict

words = ["a", "b", "a", "c", "b", "a"]
print(Counter(words))
# 预期：Counter({'a': 3, 'b': 2, 'c': 1})

groups = defaultdict(list)
for w in words:
    groups[w].append(w)
# 预期：缺失键自动建空列表，不用先判空
```

词频与分组累加先查 collections，避免手写字典初始化判断。

3. 用 itertools 串联与切片：

```python
from itertools import chain, islice

combined = chain([1, 2], [3, 4])
print(list(islice(combined, 2)))
# 预期：[1, 2]；迭代器惰性取值，不一次展开全部
```

大序列组合用迭代器工具，减少中间列表占用。

4. 读写 JSON 保留中文：

```python
import json

data = {"name": "野生思考", "tags": ["blog", "linux"]}
text = json.dumps(data, ensure_ascii=False)
print(text)
# 预期：中文不转义；解析用 json.loads，失败捕获 JSONDecodeError
```

需要写文件用 `json.dump`，读用 `json.load`；解析坏 JSON 要处理异常。

5. 用 argparse 解析参数：

```python
import argparse

parser = argparse.ArgumentParser()
parser.add_argument("--input", required=True)
parser.add_argument("--count", type=int, default=1)
args = parser.parse_args()
print(args.input, args.count)
# 预期：自动校验必填与类型，缺参打印帮助信息
```

脚本带参运行走 argparse，帮助文本与类型转换自动生成。

6. 用 dataclass 装纯数据：

```python
from dataclasses import dataclass

@dataclass
class Point:
    x: int
    y: int
# 预期：自动生成构造、比较与字符串表示，不必手写 __init__
```

只装字段的数据用 dataclass；带复杂行为与方法的类仍写普通类。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 路径在别的系统分隔符出错 | 手写字符串拼路径 | 改用 pathlib.Path 斜杠拼接 |
| 计数字典反复判空初始化 | 没用 Counter 或 defaultdict | 计数用 Counter，分组累加用 defaultdict |
| 大序列拼出多个中间列表 | 没用惰性迭代工具 | 用 itertools chain、islice 按需取值 |
| JSON 中文变成转义码 | dumps 未设 ensure_ascii=False | 序列化时保留中文，核对编码 |
| 解析坏 JSON 直接崩溃 | 未捕获解析异常 | 捕获 JSONDecodeError 并给错误提示 |
| 命令行参数手写 sys.argv 拆分 | 没用 argparse | 改用 argparse 定义选项、类型与必填 |
| 数据类手写一堆样板方法 | 没用 dataclass | 纯数据字段用 @dataclass 自动生成 |
| 标准库已有能力却自写实现 | 没先查标准库 | 按需求对照标准模块，优先复用 |

## 四、五个坑

1. **手写字符串拼路径**
   现象：换系统后分隔符不一致，路径拼接出错。
   原因：没用跨平台路径对象。
   怎么避免：用 Path 斜杠拼接，取部件用属性方法。

2. **字典计数反复判空**
   现象：累加前写 if 键不存在再初始化，代码冗长易错。
   原因：没用 collections 现成结构。
   怎么避免：计数用 Counter，分组累加用 defaultdict。

3. **JSON 中文被转义**
   现象：输出里中文变成一串 u 开头转义。
   原因：dumps 默认 ensure_ascii 为 True。
   怎么避免：传 ensure_ascii=False 保留中文，注意文件编码。

4. **自己解析命令行参数**
   现象：必填校验、类型转换、帮助文本都要手写。
   原因：没用 argparse。
   怎么避免：参数定义交给 argparse，复用类型转换与帮助生成。

5. **纯数据类手写构造与比较**
   现象：类里一大段样板 __init__ 与 __repr__。
   原因：没用 dataclass。
   怎么避免：只装字段的数据用 @dataclass，复杂行为再写普通类。

## 五、检查清单

```
[ ] 会用 pathlib.Path 拼接路径并取 name、suffix、parent
[ ] 会用 Counter 做元素计数与 Top 统计
[ ] 会用 defaultdict 自动建默认容器做分组累加
[ ] 认得 chain、islice、groupby、product 等 itertools 工具
[ ] 会用 json dumps/loads 与 dump/load，注意 ensure_ascii=False
[ ] 知道 JSON 解析失败抛 JSONDecodeError 需处理
[ ] 会用 argparse 定义位置参数、选项、类型与必填
[ ] 会用 @dataclass 简化纯数据类的样板方法
[ ] 理解标准库优先，专项需求再选成熟第三方库
[ ] 有练习目录，敢把一段手写的路径、计数或参数解析换成标准库写法
```
