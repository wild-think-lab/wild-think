---
title: 第 4 章 · 流程控制：if、for、while（手把手，缩进就是语法）
module: 基础篇
summary: 从"缩进错了程序就跑不了"讲起，先把 if/elif/else、for、while、break/continue 逐个跑通，再讲 Python 特有的 for-else、range 边界、遍历时改列表的坑，最后用一个小型报表程序把四种结构合在一起用。
minutes: 105
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 装 Python 3 是 `yum install python3`（3.6），**没有海象运算符 `:=`（3.8+）也没 match（3.10+）**；Rocky 9 为 3.9，Ubuntu 22.04 为 3.10。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 |
| --- | --- |
| Python | 3.8+（CentOS 7 的 3.6 会标注差异） |
| 编辑器 | 必须能显式显示 Tab/空格 |

```bash
python3 -V
mkdir -p ~/py-lab/ch04 && cd ~/py-lab/ch04
# 预期：Python 3.x
```

### 装法与发行版差异（Python 3 与 pip）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Python 3 | `yum install -y python3` | `dnf install -y python3` | 自带 | 自带 |
| 装 pip | `yum install -y python3-pip` | `dnf install -y python3-pip` | `apt install -y python3-pip` | `apt install -y python3-pip` |
| 建虚拟环境 | `python3 -m venv .venv` | 同左 | 先 `apt install -y python3-venv`，再 `python3 -m venv .venv` | 同 Ubuntu |
| 换国内源 | `pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 `python3` 是 3.6，`match`、`str.removeprefix` 等 3.9+ 语法不可用，要更高版本得装 SCL 或源码编译；Ubuntu 22.04 是 3.10、Debian 12 是 3.11，本章脚本都能直接跑。CentOS 7 源已进 vault，`yum` 报 `Cannot find a valid baseurl` 时把 `mirrorlist` 换成 `baseurl=https://vault.centos.org/7.9.2009/os/$basearch/`。

## 一、先弄懂：缩进是语法，不是排版

```python
if True:
    print("在 if 里")      # 4 个空格
print("在外面")
```

| 规则 | 说明 |
| --- | --- |
| 同一块缩进必须一致 | 4 空格是惯例 |
| Tab 与空格不能混用 | 混用报 `TabError` |
| 冒号 `:` 是块开始 | 漏了报 `SyntaxError` |
| 块内至少一行 | 空块用 `pass` |

**判断语句结束靠缩进，不靠分号或大括号**——所以编辑器必须显示空白字符。

### 三种语句的选择

| 用途 | 用哪个 |
| --- | --- |
| 按条件分支 | `if / elif / else` |
| 遍历已知序列 | `for` |
| 次数不定、靠条件停 | `while` |
| 两者都需要计数时 | `for range(n)`（更安全） |

## 二、动手 A：if 的四种写法

### 第 1 步：基础分支

```bash
python3 - <<'PY'
score = 87
if score >= 90:
    level = "A"
elif score >= 80:
    level = "B"
elif score >= 60:
    level = "C"
else:
    level = "D"
print(f"score={score} level={level}")
PY
# 预期：score=87 level=B
```

**`elif` 顺序很重要**：条件从上到下短路，把最严的条件放最前。

### 第 2 步：三元表达式

```bash
python3 - <<'PY'
n = 7
parity = "奇数" if n % 2 else "偶数"
print(parity)
print("成年" if n >= 18 else "未成年")
PY
# 预期：奇数 / 未成年
```

### 第 3 步：链式比较与 in

```bash
python3 - <<'PY'
age = 25
print(18 <= age < 60)               # 链式比较
print(age in range(18, 60))         # 也可
cmd = "restart"
print(cmd in {"start", "stop", "restart"})   # 集合成员判断，O(1)
PY
# 预期：True / True / True
```

### 第 4 步：条件表达式的坑（别写 `if x == True`）

```bash
python3 - <<'PY'
items = []
if items:                 # 空列表为假
    print("有元素")
else:
    print("空列表")

flag = "0"
if flag:                  # 非空字符串为真！
    print("flag 被当成真：", repr(flag))

if not items:
    print("用 not 表达空判断更清楚")
PY
# 预期：空列表 / flag 被当成真： '0' / 用 not 表达空判断更清楚
```

## 三、动手 B：for 的各种形态

### 第 1 步：range 的边界

```bash
python3 - <<'PY'
print(list(range(5)))          # 0..4
print(list(range(1, 6)))       # 1..5
print(list(range(0, 10, 3)))   # 0,3,6,9
print(list(range(5, 0, -1)))   # 5..1
print(len(range(1000000)))     # 惰性，不占内存
PY
# 预期：[0,1,2,3,4] / [1..5] / [0,3,6,9] / [5,4,3,2,1] / 1000000
```

**`range(5)` 不含 5**：这是 off-by-one 错误的头号来源。

### 第 2 步：遍历序列与带下标

```bash
python3 - <<'PY'
fruits = ["苹果", "香蕉", "橙子"]
for f in fruits:
    print(f)

for i, f in enumerate(fruits, start=1):
    print(f"{i}. {f}")

for a, b in zip([1, 2], ["x", "y"]):
    print(a, b)
PY
# 预期：三行水果 / 1. 苹果 ... / 1 x, 2 y
```

**`zip` 按最短截断**：长度不等时多余的被丢弃（3.10+ 可 `strict=True` 报错）。

### 第 3 步：遍历字典

```bash
python3 - <<'PY'
d = {"a": 1, "b": 2}
for k in d:                    # 默认遍历键
    print(k)
for k, v in d.items():
    print(k, v)
for v in d.values():
    print(v)
PY
# 预期：a b / a 1 b 2 / 1 2
```

### 第 4 步：for-else（Python 特有）

```bash
python3 - <<'PY'
needle = "oracle"
hay = ["mysql", "redis", "oracle"]

for item in hay:
    if item == needle:
        print("找到:", item)
        break
else:
    print("没找到")          # 只有没 break 才执行

hay2 = ["mysql", "redis"]
for item in hay2:
    if item == needle:
        break
else:
    print("第二批没找到")
PY
# 预期：找到: oracle / 第二批没找到
```

**`for ... else` 的 else = "循环正常跑完（没有 break）"**，用它代替"设个 flag 再判断"。

### 第 5 步：遍历时不要改列表

```bash
python3 - <<'PY'
nums = [1, 2, 3, 4, 5, 6]
for n in nums:
    if n % 2 == 0:
        nums.remove(n)         # 错！迭代中被跳过元素
print("错误结果:", nums)

nums = [1, 2, 3, 4, 5, 6]
nums = [n for n in nums if n % 2 != 0]
print("正确结果:", nums)

nums = [1, 2, 3, 4, 5, 6]
for n in nums[:]:              # 遍历副本
    if n % 2 == 0:
        nums.remove(n)
print("副本遍历:", nums)
PY
# 预期：错误结果: [1, 3, 5]（看似对，实际是巧合）／[1,3,5]／[1,3,5]
```

**改成更难触发巧合的例子就能看出错**：`[1,2,2,3]` 删偶数会漏掉一个 2。正确做法：列表推导或遍历副本。

## 四、动手 C：while、break/continue 与一个完整程序

### 第 1 步：while 的条件更新

```bash
python3 - <<'PY'
n = 27
steps = 0
while n != 1:
    n = n // 2 if n % 2 == 0 else 3 * n + 1
    steps += 1
    if steps > 200:
        print("超步数上限，可能死循环")
        break
print(f"steps={steps}")
PY
# 预期：steps=111（27 的考拉兹序列）
```

**while 必须保证条件最终会变假**：否则死循环。加"步数上限"是实用习惯。

### 第 2 步：break 与 continue

```bash
python3 - <<'PY'
for i in range(1, 11):
    if i == 3:
        continue          # 跳过本次
    if i == 7:
        break             # 结束整个循环
    print(i, end=" ")
print()
PY
# 预期：1 2 4 5 6
```

**`continue` 只影响本次循环**，`break` 结束整层循环（不会跳出外层，除非用标志或 `else`）。

### 第 3 步：输入校验循环（实战形态）

```bash
cat > ask.py <<'EOF'
"""反复询问直到拿到合法整数（最多 3 次）。"""
import sys


def ask_int(prompt: str, tries: int = 3) -> int | None:
    for attempt in range(1, tries + 1):
        raw = input(f"{prompt}（第 {attempt}/{tries} 次）: ").strip()
        if not raw:
            print("不能为空", file=sys.stderr)
            continue
        try:
            return int(raw)
        except ValueError:
            print(f"不是整数: {raw!r}", file=sys.stderr)
    return None


if __name__ == "__main__":
    v = ask_int("请输入数量")
    print("拿到:", v)
EOF
printf 'abc\n\n42\n' | python3 ask.py
# 预期：
# 不能为空 / 不是整数: 'abc' ... 最终 "拿到: 42"
```

### 第 4 步：把小报表写出来（四种结构合用）

```bash
cat > report.py <<'EOF'
"""根据销售记录生成按区域汇总的小报表。"""
from collections import defaultdict

RECORDS = [
    ("东京", "水冰月", 1200),
    ("东京", "水野亚美", 800),
    ("大阪", "火野丽", 1500),
    ("京都", "木野真琴", 300),
    ("东京", "爱野美奈子", 950),
]

THRESHOLD = 1000


def main() -> int:
    total = 0
    by_region = defaultdict(int)

    for region, name, amount in RECORDS:
        if amount <= 0:
            continue                    # 跳过异常数据
        total += amount
        by_region[region] += amount
        tag = "★大单" if amount >= THRESHOLD else ""
        print(f"{region:<4}{name:<8}{amount:>7}{tag}")

    print("-" * 30)
    print(f"总计: {total}")

    for region, amount in sorted(by_region.items(), key=lambda kv: -kv[1]):
        pct = amount / total * 100
        print(f"{region:<4}{amount:>7}  {pct:5.1f}%")

    biggest = max(RECORDS, key=lambda r: r[2])
    print(f"最大单笔: {biggest[0]} {biggest[1]} {biggest[2]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
EOF
python3 report.py
# 预期：5 行明细（含 2 个 ★大单）、总计 4750、按区域降序、最大单笔 大阪 火野丽 1500
```

**Python 3.9 及以下不支持 `int | None`**：改成 `Optional[int]`。

### 第 5 步：用断言与打印自查循环

```bash
python3 - <<'PY'
# 循环里最容易错的是边界，用断言固定预期
def count_between(vals, lo, hi):
    c = 0
    for v in vals:
        if lo <= v <= hi:
            c += 1
    return c

data = [1, 5, 9, 12, 20]
assert count_between(data, 5, 12) == 3, "边界包含两端应算 3 个"
print("断言通过")
PY
# 预期：断言通过
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `IndentationError` | 缩进不一致 | `cat -A` 看 Tab |
| `TabError` | Tab/空格混用 | 编辑器转空格 |
| `SyntaxError: expected ':'` | 漏冒号 | 该行末尾 |
| 循环少一次/多一次 | `range` 边界 | 打印 `list(range(...))` |
| 死循环 | 条件不变假 | 加步数上限 |
| 遍历删元素漏项 | 迭代中改列表 | 列表推导/副本 |
| `for-else` 不符合预期 | 以为 else 是"否则" | 它表示"没 break" |
| `NameError` | 变量在分支里才赋值 | 看所有分支是否都赋值 |

## 六、五个坑

1. **Tab 与空格混用**
   现象：`TabError: inconsistent use of tabs and spaces`。
   怎么避免：编辑器设"Tab 转 4 空格"。

2. **`range(1, n)` 以为包含 n**
   现象：少处理一个。
   怎么避免：要包含就 `range(1, n+1)`。

3. **`while` 忘记更新条件变量**
   现象：死循环把机器跑满。
   怎么避免：循环体开头/结尾固定更新，或加计数上限。

4. **遍历列表时 `remove`**
   现象：漏删。
   怎么避免：列表推导重建。

5. **`if x == True` / `if len(l) > 0`**
   现象：可读性差且易错。
   怎么避免：直接 `if x:` / `if l:`。

## 七、本章要点与练习

**要点**

- 缩进即语法，Tab 与空格不能混；
- `elif` 从上到下短路，严条件在前；
- `range` 不含右端，`zip` 按最短截断；
- `for-else` 表示"没 break"；
- 遍历时改集合要遍历副本或重建。

**练习**

1. 用 `if/elif` 把百分制转五级，边界值各测一次。
2. 用 `for` 打印 1–20 中所有能被 3 整除的数。
3. 用 `while` 求一个数的数字和，并加上步数上限。
4. 用 `for-else` 判断某元素是否在列表中，替换掉 flag 写法。
5. 用 `report.py` 的结构，自己造 8 条数据算出 TOP2 区域。
