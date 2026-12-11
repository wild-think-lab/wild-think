---
title: 第 5 章 · 函数与模块：把代码拆开（手把手）
module: 入门篇
summary: 从写第一个带返回值的函数开始，逐步踩默认参数可变对象、*args、作用域三个坑，再把代码拆成两个文件与一个包，每步都有可粘贴代码和预期输出。
minutes: 70
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

- **Python 3.10+**：`python3 -V` 有输出（3.12 最好，3.8 也能跑本章全部例子）
- **虚拟环境**：已按 [第 2 章](/wild-think/learn/python/02-install-and-run/) 建好 `.venv` 并会激活
- **一个工作目录**：`mkdir -p ~/py-lab && cd ~/py-lab`
- **编辑器**：VS Code / Vim / nano 都行，不需要 IDE

**没装 Python？按发行版选一行：**

```bash
# Ubuntu 22.04 / Debian 12
sudo apt update && sudo apt install -y python3 python3-venv python3-pip

# Rocky 9 / Alma 9
sudo dnf install -y python3.12 python3.12-pip

# CentOS 7（自带 3.6，太旧）—— 装完一定要确认版本
sudo yum install -y centos-release-scl
sudo yum install -y rh-python38
scl enable rh-python38 bash
python3 -V
```

```bash
# 三种系统都这样建虚拟环境
cd ~/py-lab
python3 -m venv .venv
source .venv/bin/activate
python -V
# 预期：Python 3.x.x，且命令提示符前出现 (.venv)
```

Windows 用户：`py -3 -m venv .venv`，激活用 `.venv\Scripts\activate`；后面命令里把 `python3` 换成 `python`。

## 一、先弄懂：函数与模块各解决什么

代码写长了会遇到两个问题：**同样的逻辑抄了三遍**（改一处要改三处），和**一个文件两千行**（找东西靠搜索）。

- **函数**：把一段逻辑包起来，起个名字，需要时调一次；
- **模块**：把一组函数放进一个 `.py` 文件，别的文件 `import` 进来用；
- **包**：一个文件夹里放多个模块，加一个 `__init__.py`，用 `from 包 import 模块`。

一句话原则：**重复两次以上就抽函数，一个文件超过 300 行就拆模块**。

### 函数的四个组成部分

```python
def 函数名(参数):
    """文档字符串，写清干什么"""
    逻辑
    return 结果        # 没有 return 就返回 None
```

- **参数**是输入，**返回值**是输出；
- 函数内定义的变量是**局部变量**，函数结束就没了；
- `return` 一旦执行，函数立刻结束，后面的代码不跑。

### 默认参数的"可变对象"陷阱

默认值在**函数定义时只算一次**，之后所有调用共享同一个对象。所以 `def f(x=[])` 是经典 bug：第一次 append 的东西会留到第二次调用。

正确写法是默认值用 `None`，函数体里再创建：

```python
def add_item(item, box=None):
    if box is None:
        box = []
    box.append(item)
    return box
```

### `*args` 与 `**kwargs`

| 写法 | 收什么 | 拿到的是 |
| --- | --- | --- |
| `*args` | 多余的位置参数 | 元组 |
| `**kwargs` | 多余的关键字参数 | 字典 |

调用时反过来用：`f(*列表)` 把列表摊开，`f(**字典)` 把字典摊成关键字参数。

### 作用域：LEGB 与 global/nonlocal

Python 找变量按 **L → E → G → B**：局部 → 外层函数 → 全局 → 内置。

- **读**：自动往外找，不用声明；
- **写**：赋值默认创建新的局部变量。想改全局要 `global`，想改外层函数变量要 `nonlocal`。

## 二、动手 A：从第一个函数到三个坑

### 第 1 步：写一个能返回值的函数

```bash
cd ~/py-lab
cat > step1.py <<'EOF'
def netmask_to_prefix(mask: str) -> int:
    """把 255.255.255.0 转成 24"""
    bits = 0
    for part in mask.split("."):
        bits += bin(int(part)).count("1")
    return bits

print(netmask_to_prefix("255.255.255.0"))
print(netmask_to_prefix("255.255.255.192"))
EOF
python3 step1.py
# 预期：
# 24
# 26
```

**看不出区别**：函数不能直接跑，必须被调用（`print(...)` 那一行）。只写 `def` 不调用，什么都不会发生。

### 第 2 步：亲手撞一次可变默认参数

```bash
cat > step2.py <<'EOF'
def bad(item, box=[]):
    box.append(item)
    return box

def good(item, box=None):
    if box is None:
        box = []
    box.append(item)
    return box

print("bad  1:", bad("a"))
print("bad  2:", bad("b"))      # 期望 [] -> ['b']，实际 ['a','b']
print("good 1:", good("a"))
print("good 2:", good("b"))
EOF
python3 step2.py
# 预期：
# bad  1: ['a']
# bad  2: ['a', 'b']     <- 上一次的结果留下来了
# good 1: ['a']
# good 2: ['b']          <- 每次都是新的
```

想看清"共享的是同一个对象"，加一行：

```python
print(bad.__defaults__)   # 预期：(['a', 'b'],) 默认值本身被改了
```

### 第 3 步：用 `*args` / `**kwargs` 写一个通用日志函数

```bash
cat > step3.py <<'EOF'
def log(level, *args, sep=" ", **kwargs):
    msg = sep.join(str(a) for a in args)
    extra = " ".join(f"{k}={v}" for k, v in kwargs.items())
    print(f"[{level}] {msg}" + (f" | {extra}" if extra else ""))

log("INFO", "user", "login", "ok")
log("WARN", "disk", 91, "%", host="web-1", mount="/data", sep="-")

nums = [1, 2, 3]
log("DEBUG", *nums, sep=",")
# 预期：
# [INFO] user login ok
# [WARN] disk-91-% | host=web-1 mount=/data
# [DEBUG] 1,2,3
```

### 第 4 步：作用域，读得到、写不着

```bash
cat > step4.py <<'EOF'
count = 0

def try_write():
    count = 10          # 这是新的局部变量，不是全局那个

def really_write():
    global count
    count = 10

try_write()
print("after try_write:", count)     # 0

really_write()
print("after really_write:", count)  # 10

def outer():
    n = 1
    def inner():
        nonlocal n
        n += 1
    inner(); inner()
    return n

print("outer:", outer())             # 3
EOF
python3 step4.py
# 预期：
# after try_write: 0
# after really_write: 10
# outer: 3
```

**这是本章最隐蔽的坑**：`count = 10` 看起来在改全局，其实创建了局部变量。Python 里"赋值即声明"，想改外层必须显式声明。

## 三、动手 B：把代码拆成模块与包

### 第 1 步：一个文件里两个函数

```bash
mkdir -p ~/py-lab/netkit
cd ~/py-lab/netkit
cat > ipcalc.py <<'EOF'
"""IP 计算小工具：只做本章演示，生产用 ipaddress 标准库"""

def mask_to_prefix(mask: str) -> int:
    return sum(bin(int(p)).count("1") for p in mask.split("."))

def host_count(mask: str) -> int:
    prefix = mask_to_prefix(mask)
    return 2 ** (32 - prefix) - 2

if __name__ == "__main__":
    print(mask_to_prefix("255.255.255.0"), host_count("255.255.255.0"))
EOF
python3 ipcalc.py
# 预期：24 254
```

`if __name__ == "__main__":` 的意思是：**被 import 时不执行，直接运行时才执行**。没有这行，别人一 import 你的模块就会顺带跑测试代码。

### 第 2 步：另一个文件 import 它

```bash
cd ~/py-lab/netkit
cat > main.py <<'EOF'
import ipcalc

print("prefix:", ipcalc.mask_to_prefix("255.255.255.192"))
print("hosts :", ipcalc.host_count("255.255.255.192"))

from ipcalc import host_count as hc
print("alias :", hc("255.255.255.0"))
EOF
python3 main.py
# 预期：
# prefix: 26
# hosts : 62
# alias : 254
```

**关键规则**：`import` 只找三个地方——**当前脚本所在目录**、`PYTHONPATH`、`site-packages`。所以 `main.py` 和 `ipcalc.py` 必须在同一目录。

**出了错怎么办**：

| 报错 | 原因 | 处置 |
| --- | --- | --- |
| `ModuleNotFoundError: No module named 'ipcalc'` | 不在同一目录 / 在别的目录运行 | `cd` 到文件所在目录，或 `export PYTHONPATH=$PWD` |
| `ImportError: cannot import name 'hc'` | 名字拼错 | 对照被导入文件里的函数名 |
| 改了 `ipcalc.py` 不生效 | 生成了 `__pycache__` 旧字节码 / 没重跑 | 正常情况 Python 会自己判断，实在不行 `rm -rf __pycache__` |
| 循环导入（A import B，B import A） | 两个模块互相依赖 | 把公共部分抽到第三个模块，或把 import 挪进函数内 |

### 第 3 步：做成一个包

```bash
cd ~/py-lab
mkdir -p mypkg
touch mypkg/__init__.py
cat > mypkg/__init__.py <<'EOF'
from .ipcalc import mask_to_prefix, host_count
__all__ = ["mask_to_prefix", "host_count"]
EOF
cp netkit/ipcalc.py mypkg/ipcalc.py
cat > use_pkg.py <<'EOF'
from mypkg import mask_to_prefix, host_count
import mypkg.ipcalc as m

print(mask_to_prefix("255.255.255.128"))
print(host_count("255.255.255.128"))
print(m.__doc__)
EOF
python3 use_pkg.py
# 预期：
# 25
# 126
# IP 计算小工具：只做本章演示，生产用 ipaddress 标准库
```

目录结构现在是这样：

```text
py-lab/
├── mypkg/
│   ├── __init__.py     <- 有空文件才算包
│   └── ipcalc.py
├── netkit/
│   ├── ipcalc.py
│   └── main.py
└── use_pkg.py
```

**`__init__.py` 是包的开关**，没有它，`from mypkg import ...` 在旧版本 Python 里直接失败。

### 第 4 步：用标准库替代手写（收尾对照）

```bash
python3 - <<'EOF'
import ipaddress
net = ipaddress.ip_network("192.168.10.0/24")
print(net.prefixlen, net.num_addresses, net.netmask)
print(list(net.hosts())[0], list(net.hosts())[-1])
EOF
# 预期：
# 24 256 255.255.255.0
# 192.168.10.1 192.168.10.254
```

自己写的 `mask_to_prefix` 只用来理解原理，**真项目一律用 `ipaddress`**，别重复造轮子。

## 四、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 函数返回 `None` | 忘了 `return` | 函数体最后有没有 return |
| 第二次调用函数带着上次的数据 | 默认参数是可变对象 | 默认值改 `None`，函数内创建 |
| `UnboundLocalError` | 函数内赋值了同名变量，又提前读它 | 是不是漏了 `global`/`nonlocal` |
| `NameError: name 'x' is not defined` | 变量在别的函数里 / 拼错 | 检查作用域与拼写 |
| `ModuleNotFoundError` | 路径不对 / 没装 | `python3 -c "import sys; print(sys.path)"` |
| `TypeError: f() takes 2 positional arguments but 3 were given` | 参数个数或 `*args` 没写 | 对照 `def` 签名 |
| 改模块不生效 | 有旧 `__pycache__` 或跑的是别的副本 | `python3 -c "import 模块; print(模块.__file__)"` |
| `ImportError: attempted relative import with no known parent package` | 直接跑了包内文件 | 用 `python3 -m 包.模块` 从外层跑 |

## 五、五个坑

1. **用列表/字典当默认参数**
   现象：两次调用互相污染。
   原因：默认值只在定义时创建一次。
   怎么避免：默认 `None`，函数内 `if x is None: x = []`。

2. **`global` 满天飞**
   现象：状态改来改去，出了 bug 找不到谁改的。
   原因：用全局变量代替参数与返回值。
   怎么避免：优先"参数进、返回值出"；真要共享状态，用类或配置对象。

3. **`import *`**
   现象：名字冲突、看不出变量从哪来，覆盖了内置函数也不知道。
   原因：`from x import *` 把一堆名字塞进当前命名空间。
   怎么避免：显式 `import 模块` 或 `from 模块 import 具体名字`。

4. **把可执行代码写在模块顶层**
   现象：一 import 就打印、就连数据库。
   原因：没有 `if __name__ == "__main__":` 保护。
   怎么避免：脚本入口全部放进这个判断里，模块顶层只留定义。

5. **在一个文件里堆两千行**
   现象：改一个函数怕碰坏别的，复用只能复制粘贴。
   原因：没有按职责拆模块。
   怎么避免：一个文件一类职责，超过 300 行就找拆分点；拆完用 `python3 -m` 跑一遍确认导入没坏。

## 六、本章要点与练习

**要点**

- 函数 = 输入（参数）+ 处理 + 输出（`return`），没 `return` 返回 `None`；
- 默认参数别用可变对象，`*args` 收元组、`**kwargs` 收字典；
- 赋值即声明，改外层变量要 `global` / `nonlocal`；
- `import` 只看当前目录、`PYTHONPATH`、`site-packages`；
- 包靠 `__init__.py`，脚本入口靠 `if __name__ == "__main__":`。

**练习**

1. 写 `port_check(host, port, timeout=1)`，返回 `True/False`，用 `socket` 实现并在 `127.0.0.1:22` 上测试。
2. 故意写一个 `def f(a, b=[])`，连续调三次，把 `f.__defaults__` 打印出来观察。
3. 把 `netkit` 改成包结构，用 `python3 -m netkit.main` 运行，确认相对导入能跑。
4. 写一个 `mylog.py`，提供 `info/warn/error` 三个函数，另一个脚本 import 使用。
5. 用 `python3 -c "import 模块; print(模块.__file__)"` 排查一次"改了不生效"，记录你实际加载的是哪个文件。
