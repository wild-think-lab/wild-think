---
title: 第 3 章 · 变量与数据类型：盒子怎么装东西（手把手）
module: 基础篇
summary: 从"变量到底是什么"讲起，先弄清名字绑定对象（不是盒子装东西），再逐个动手体会 int/float/str/bool/None 的行为与坑：整数除法、浮点误差、字符串不可变、真假值判断，最后用类型转换把用户输入变成能算的数。
minutes: 100
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 装 Python 3 用 `yum install python3`（自带 3.6，**没有 3.10+ 的 `match` 语法与 `dict | dict` 合并**），Rocky 9 是 3.9，Ubuntu 22.04 是 3.10。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 |
| --- | --- |
| Python | 3.8+ |
| 工作目录 | `~/py-lab/ch03` |

```bash
python3 -V
mkdir -p ~/py-lab/ch03 && cd ~/py-lab/ch03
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

## 一、先弄懂：变量是"名字"，不是"盒子"

### 名字绑定对象

```python
a = [1, 2, 3]
b = a          # b 和 a 指向同一个列表，不是复制
b.append(4)
print(a)       # [1, 2, 3, 4]
print(id(a) == id(b))   # True
```

**"盒子装东西"的比喻在 Python 里会害你**：正确的是"标签贴在对象上"。赋值 = 贴标签，不是复制内容。

| 说法 | 正确性 |
| --- | --- |
| 变量是装值的盒子 | ❌ 容易误解 |
| 变量是贴在对象上的名字 | ✅ |
| `b = a` 复制了列表 | ❌（只有 `a.copy()`/`list(a)` 才复制） |

### 可变与不可变（决定"改它会不会影响别人"）

| 类型 | 可变？ | 例子 |
| --- | --- | --- |
| `int` `float` `bool` `str` `tuple` | 不可变 | `s[0]='x'` 报错 |
| `list` `dict` `set` | 可变 | `l[0]=1` 生效 |

**函数传参也是贴标签**：传可变对象进函数，函数内修改会影响外部。

### 六种基础类型一览

| 类型 | 字面量 | 用途 | 坑 |
| --- | --- | --- | --- |
| `int` | `42`、`0x1f`、`1_000` | 整数，**无上限** | 除以 0 报错 |
| `float` | `3.14`、`1e-3` | 小数 | `0.1+0.2 != 0.3` |
| `str` | `"abc"`、`'a'`、`f"{x}"` | 文本，不可变 | 拼接慢、编码 |
| `bool` | `True`/`False` | 真假 | `"False"` 是真 |
| `None` | `None` | 空值 | 用 `is None` 判断 |
| `complex` | `1+2j` | 复数 | 很少用 |

## 二、动手 A：数字与运算

### 第 1 步：整数与除法三种

```bash
python3 - <<'PY'
a, b = 7, 2
print(a / b)    # 3.5   真除法，总是 float
print(a // b)   # 3     向下取整
print(a % b)    # 1     取余
print(a ** b)   # 49    幂
print(-7 // 2)  # -4    向下取整（不是向零）
print(divmod(7, 2))  # (3, 1)
PY
# 预期：3.5 / 3 / 1 / 49 / -4 / (3, 1)
```

**`-7 // 2 == -4`** 是新手最容易错的地方：Python 的 `//` 是"地板除"。

### 第 2 步：浮点误差与正确比较

```bash
python3 - <<'PY'
print(0.1 + 0.2)                 # 0.30000000000000004
print(0.1 + 0.2 == 0.3)          # False
import math
print(math.isclose(0.1 + 0.2, 0.3))   # True

from decimal import Decimal
print(Decimal("0.1") + Decimal("0.2") == Decimal("0.3"))  # True（金额用这个）
PY
# 预期：0.30000000000000004 / False / True / True
```

**涉及钱必须用 `Decimal` 或整数分**，别用 float。

### 第 3 步：数字的常用方法

```bash
python3 - <<'PY'
n = -42
print(abs(n), int("42"), float("3.5"), round(3.14159, 2))
print(int("0x1f", 16), bin(10), hex(255))
print(1_000_000)          # 下划线只是可读性
print(2**100)             # 大整数无溢出
PY
# 预期：42 42 3.5 3.14 / 31 0b1010 0xff / 1000000 / 1267650600228229401496703205376
```

**`round(2.5)` 是 2 不是 3**（银行家舍入）；要"四舍五入"用 `Decimal` 的 `ROUND_HALF_UP`。

## 三、动手 B：字符串

### 第 1 步：三种引号与转义

```bash
python3 - <<'PY'
s1 = 'single'
s2 = "double"
s3 = """多行
字符串"""
print(s1, s2)
print(repr(s3))          # 看到 \n
print('it\'s')           # 转义
print(r'C:\new\table')   # 原始字符串，\n 不转义
PY
# 预期：single double / '多行\n字符串' / it's / C:\new\table
```

### 第 2 步：f-string（首选）

```bash
python3 - <<'PY'
name, score = "水冰月", 91.5
print(f"{name} 得分 {score:.1f}")
print(f"{score:>8.2f}|")     # 右对齐宽度 8
print(f"{name!r}")           # repr
print(f"{3.14159:.3f}")
print(f"{1234567:,}")        # 千分位
PY
# 预期：水冰月 得分 91.5 /    91.50| / '水冰月' / 3.142 / 1,234,567
```

### 第 3 步：切片与不可变

```bash
python3 - <<'PY'
s = "python"
print(s[0], s[-1], s[:3], s[3:], s[::-1])
try:
    s[0] = "P"
except TypeError as e:
    print("不可变:", e)
print("Py" + s[1:])           # 只能造新字符串
PY
# 预期：p n pyt hon nohtyp / 不可变: 'str' object does not support item assignment / Python
```

**`s[::-1]` 是反转**；`s[3:]` 是从索引 3 到末尾。

### 第 4 步：常用方法与性能坑

```bash
python3 - <<'PY'
s = "  Hello, World  "
print(s.strip())              # 去两端空白
print(s.strip().lower().replace("world", "python"))
print("a,b,,c".split(","))    # ['a', 'b', '', 'c']
print("-".join(["2026", "12", "12"]))
print("abc".startswith("ab"), "abc".find("z"))

# 拼接性能： join 优于 +
import time
n = 20000
t = time.perf_counter(); r = ""
for i in range(n): r += str(i)
t1 = time.perf_counter() - t
t = time.perf_counter(); r2 = "".join(str(i) for i in range(n))
t2 = time.perf_counter() - t
print(f"+= {t1:.4f}s  join {t2:.4f}s  结果一致={r == r2}")
PY
# 预期：Hello, World / hello, python / ['a', 'b', '', 'c'] / 2026-12-12 / True -1 / join 明显更快
```

### 第 5 步：编码（中文乱码的根源）

```bash
python3 - <<'PY'
s = "中文"
b = s.encode("utf-8")
print(b)                       # b'\xe4\xb8\xad\xe6\x96\x87'
print(b.decode("utf-8"))       # 中文
print(len(s), len(b))          # 2 6 —— 字符数与字节数不同
PY
# 预期：b'...' / 中文 / 2 6
```

**读文件永远显式 `encoding="utf-8"`**：`open("a.txt", encoding="utf-8")`。

## 四、动手 C：bool、None 与类型转换

### 第 1 步：真假值规则

```bash
python3 - <<'PY'
vals = [0, 1, -1, "", "0", [], [0], {}, None, 0.0]
for v in vals:
    print(f"{v!r:>6} -> {bool(v)}")
PY
# 预期：0/""/[]/{}/None/0.0 为 False，其余（含 "0"、[0]）为 True
```

**`"0"` 是 True、`"False"` 是 True**：字符串非空就真。别拿字符串当布尔。

### 第 2 步：None 的正确判断

```bash
python3 - <<'PY'
x = None
print(x == None)     # True，但不推荐
print(x is None)     # 推荐：身份比较
def f(): pass
print(f() is None)   # True：无 return 就是 None
PY
# 预期：True / True / True
```

**`==` 可能被自定义 `__eq__` 影响，`is None` 永远安全**。

### 第 3 步：类型转换与"用户输入"

```bash
python3 - <<'PY'
raw = " 42 "
print(int(raw), float(raw))
try:
    int("abc")
except ValueError as e:
    print("转换失败:", e)

# 典型场景：命令行读到的都是字符串
age = "18"
print(age + "1")        # 181（拼接）
print(int(age) + 1)     # 19（运算）
print(bool(""), bool("0"), bool(0))
PY
# 预期：42 42.0 / 转换失败: invalid literal for int() with base 10: 'abc' / 181 / 19 / False True False
```

```bash
# 从标准输入读并安全转换
python3 - <<'PY'
import sys
line = sys.stdin.readline().strip()
try:
    n = int(line)
    print(f"两倍是 {n*2}")
except ValueError:
    print(f"不是整数: {line!r}", file=sys.stderr)
PY
echo "21" | python3 /dev/stdin 2>/dev/null || true
```

### 第 4 步：类型检查与 isinstance

```bash
python3 - <<'PY'
print(type(1), type(1.0), type("1"), type(None))
print(isinstance(1, int), isinstance(True, int))   # True True（bool 是 int 子类）
print(isinstance("1", (int, float)))               # False
print(isinstance(2.0, (int, float)))               # True
PY
# 预期：<class 'int'> ... / True True / False / True
```

**`isinstance(True, int)` 为 True** 是个经典陷阱：`bool` 继承自 `int`。

### 第 5 步：小练习——把一个"脏输入"洗干净

```bash
cat > clean.py <<'EOF'
"""把用户输入清洗成可用数字，失败给提示。"""
import sys


def to_number(text: str) -> float | None:
    t = text.strip().replace(",", "").replace("￥", "")
    if not t:
        return None
    try:
        return float(t)
    except ValueError:
        return None


def main() -> int:
    samples = [" 1,234 ", "￥99.5", "", "abc", " -7 "]
    for s in samples:
        v = to_number(s)
        print(f"{s!r:>10} -> {v}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
EOF
python3 clean.py
# 预期：1234.0 / 99.5 / None / None / -7.0
```

**Python 3.9 及以下不支持 `float | None` 写法的类型注解**：改成 `Optional[float]`（`from typing import Optional`）。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `0.1+0.2 != 0.3` | 二进制浮点 | `math.isclose` / Decimal |
| `"1"+1` 报 TypeError | 类型不匹配 | `type()`、显式转换 |
| `int("1.5")` 报错 | 字符串带小数点 | 先 `float()` 再 `int()` |
| 中文长度不对 | 字符 vs 字节 | `len(s)` vs `len(s.encode())` |
| 改字符串报错 | str 不可变 | 造新字符串 |
| `b = a` 改 b 影响 a | 同一对象 | `id()`、`.copy()` |
| `if s:` 判断错 | 非空字符串都真 | 显式 `s != ""` |
| `round(2.5)==2` | 银行家舍入 | 用 Decimal 明确模式 |

## 六、五个坑

1. **用 float 算钱**
   现象：对账差一分。
   怎么避免：`Decimal` 或整数分。

2. **`is` 用来比数值**
   现象：大整数或字符串偶发不等。
   怎么避免：值比较用 `==`，`is` 只用于 `None`/`True`/`False`。

3. **`for` 循环里 `s += x` 拼大字符串**
   现象：几万次就明显慢。
   怎么避免：`"".join(list)`。

4. **`bool("0")` 当假**
   现象：逻辑反了。
   怎么避免：显式比较字符串内容。

5. **忽略编码**
   现象：读文件乱码/写 CSV 打不开。
   怎么避免：读写都写 `encoding="utf-8"`。

## 七、本章要点与练习

**要点**

- 变量是名字绑定对象，`b = a` 不复制；
- 可变对象进函数会被改，不可变不会；
- `//` 是地板除，涉及钱用 Decimal；
- f-string 是格式化首选，`join` 优于 `+`；
- `is None` 而非 `== None`；`"0"` 是 True。

**练习**

1. 用 REPL 验证 `b = a` 与 `b = a.copy()` 的差别（用 `id()` 证明）。
2. 计算 0.1+0.2 并用两种方式正确判断它等于 0.3。
3. 把 `"  1,234.5 "` 清洗成 float，失败返回 None。
4. 比较 `+=` 与 `join` 拼接 5 万次的耗时。
5. 写一段代码，把 `"中文"` 分别按 utf-8/gbk 编码，观察字节长度差异。
