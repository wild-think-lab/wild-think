---
title: 第 4 章 · 流程控制：if、for、while（手把手，缩进就是语法）
module: 入门篇
summary: 从"缩进错了就报错"讲起，一步步写条件、三类循环、break/continue/else，最后用嵌套循环打出九九乘法表并解释边界为什么差一。
minutes: 70
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **Python 3.10+**：`python3 -V` 有输出（推荐 3.12）
- **虚拟环境**：已按 [第 2 章](/wild-think/learn/python/02-install-and-run/) 建好 `.venv` 并会激活
- **编辑与运行**：任意编辑器 + 终端即可，不需要 IDE

**还没装？** Ubuntu：`sudo apt install -y python3 python3-venv`；Rocky：`sudo dnf install -y python3.12`；Windows：python.org 安装包勾选 Add to PATH。

> 本章所有示例都可在交互式 `python3` 里逐行验证，不需要建项目。

## 一、先弄懂：Python 靠缩进划分代码块

```python
if score >= 60:
    print("及格")      # 4 个空格，属于 if
print("结束")          # 顶格，不属于 if
```

**两条硬规则**：

1. 冒号 `:` 后面必须换行并缩进；
2. 同一块内缩进必须一致（**统一 4 个空格，不要混 Tab**）。

缩进错会直接报：

```
IndentationError: expected an indented block
IndentationError: unindent does not match any outer indentation level
```

**这是 Python 新手第一个高频错误**，编辑器里打开"显示空白字符"能立刻看出问题。

## 二、动手 A：if / elif / else

```bash
cat > grade.py <<'EOF'
score = int(input("分数: "))

if score >= 90:
    level = "A"
elif score >= 80:
    level = "B"
elif score >= 60:
    level = "C"
else:
    level = "D"

print(f"{score} 分 → {level}")
EOF
python3 grade.py
```

**执行顺序是从上到下，命中一个就跳出**。所以 `>= 90` 必须写在 `>= 80` 前面，顺序颠倒会把 95 分判成 B。

条件组合：

```python
age, has_id = 20, True
if age >= 18 and has_id:
    print("可入场")
if not has_id or age < 18:
    print("不可入场")
```

`and` / `or` / `not`，不要写成 `&&` / `||` / `!`。

## 三、动手 B：for 循环（遍历一切可迭代对象）

```python
for i in range(5):
    print(i, end=" ")
# 预期：0 1 2 3 4
```

**`range` 的三个形态**（最容易错的地方）：

| 写法 | 产生 | 长度 |
| --- | --- | --- |
| `range(5)` | 0,1,2,3,4 | 5 |
| `range(1,6)` | 1,2,3,4,5 | 5 |
| `range(0,10,2)` | 0,2,4,6,8 | 5 |
| `range(5,0,-1)` | 5,4,3,2,1 | 5 |

**`range(a, b)` 不含 b** —— 这条记不住，边界必错。

遍历容器：

```python
names = ["小红", "小刚"]
for n in names:
    print(n)

for idx, n in enumerate(names, start=1):
    print(idx, n)

user = {"name": "小红", "age": 20}
for k, v in user.items():
    print(k, v)
```

## 四、动手 C：while 与"什么时候用哪个"

```python
n = 3
while n > 0:
    print(n)
    n -= 1
print("发射")
```

| 循环 | 用在哪 |
| --- | --- |
| `for` | 次数确定、遍历集合 |
| `while` | 条件满足就继续、次数不确定（等状态、重试） |

**while 必写退出条件**，否则死循环（Ctrl+C 停）。

```python
# 重试三次的典型写法
attempt = 0
while attempt < 3:
    attempt += 1
    print(f"第 {attempt} 次尝试")
```

## 五、动手 D：break / continue / else

```python
for i in range(1, 10):
    if i == 3:
        continue        # 跳过本次，继续下一轮
    if i == 6:
        break           # 直接结束整个循环
    print(i, end=" ")
# 预期：1 2 4 5
```

`for...else` 很少见但很有用：**循环正常跑完（没被 break）才执行 else**。

```python
target = 7
for i in range(1, 6):
    if i == target:
        print("找到了")
        break
else:
    print("没找到")
# 预期：没找到
```

## 六、动手 E：嵌套循环打九九乘法表

```python
for i in range(1, 10):          # 行
    for j in range(1, i + 1):   # 列，到 i 为止
        print(f"{j}×{i}={i*j}", end="\t")
    print()                     # 每行结束换行
```

输出前三行：

```
1×1=1
1×2=2   2×2=4
1×3=3   2×3=6   3×3=9
```

**为什么是 `range(1, i+1)`**：第 i 行要 j 从 1 到 i，而 `range` 不含右端，所以写 `i+1`。**这个 +1 就是"差一错误"的典型**。

## 七、动手 F：用循环处理真实任务

```python
# 统计一段文本里每个词出现次数
text = "a b a c b a"
counts = {}
for w in text.split():
    counts[w] = counts.get(w, 0) + 1
print(counts)
# 预期：{'a': 3, 'b': 2, 'c': 1}

# 过滤 + 转换
nums = [1, 2, 3, 4, 5, 6]
evens_sq = [n*n for n in nums if n % 2 == 0]
print(evens_sq)
# 预期：[4, 16, 36]
```

列表推导式是 for 的紧凑写法，熟练后优先用。

## 八、判据表

| 报错/现象 | 原因 | 修法 |
| --- | --- | --- |
| `IndentationError` | 缩进不一致/缺块 | 统一 4 空格，冒号后必须有块 |
| `SyntaxError: expected ':'` | 忘了冒号 | 补 `:` |
| 循环少执行/多执行一次 | `range` 右端不含 | 检查 `+1` |
| 死循环 | while 没改条件变量 | 循环体内更新变量 |
| `NameError` 在循环内 | 变量作用域/拼写 | 检查定义 |
| 修改列表时遍历 | 边遍历边删 | 遍历副本 `list(a)` |

## 九、五个坑

1. **Tab 与空格混用**
   现象：看着对齐却报 IndentationError。
   怎么避免：编辑器设"Tab 转 4 空格"。

2. **`range(len(x))` 取下标**
   现象：代码啰嗦易越界。
   怎么避免：直接 `for x in items` 或 `enumerate`。

3. **while 里忘了更新条件**
   现象：CPU 打满。
   怎么避免：循环体内第一行就写更新。

4. **边遍历边删元素**
   现象：漏删/索引错乱。
   怎么避免：`for x in list(items):` 或倒序遍历。

5. **`if x = 1`**
   现象：SyntaxError。
   怎么避免：比较用 `==`。

## 十、本章要点与练习

**要点**

- 缩进即语法，冒号后必须有块，统一 4 空格。
- if 从上到下命中即止，范围大的条件放前面。
- `range(a,b)` 不含 b，这是差一错误的根源。
- for 用于确定次数/遍历，while 用于条件驱动。
- `break` 结束循环，`continue` 跳过本轮，`for...else` 处理"没找到"。

**练习**

1. 写分数分级程序，覆盖 90/85/60/59 四个边界各测一次。
2. 用 `for` 打印 1–100 的偶数平方，再用列表推导式重写一遍。
3. 用 `while` 实现"最多重试 3 次，成功即退出"。
4. 打出完整九九乘法表，解释 `range(1, i+1)` 的 `+1` 为什么必须有。
5. 统计一段文本词频，并按次数降序输出前 3。
