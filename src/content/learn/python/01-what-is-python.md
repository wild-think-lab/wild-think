---
title: 第 1 章 · 从第一次运行开始：Python 是什么（手把手）
module: 基础篇
summary: 从"一行代码都没写过"讲起，先弄清解释器与虚拟环境的关系，再装 Python（三条路线，含 CentOS 7 的特殊处理），跑通 REPL 与脚本两种运行方式，看懂报错信息，最后写一个能读参数、能算数的小工具。
minutes: 95
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 **自带 Python 2.7，且系统工具依赖它，绝不能卸载或覆盖**，装 3.x 要用 `yum install python3`（或 SCL）；CentOS 8+/Rocky 用 `dnf install python3`；Ubuntu 22.04 自带 3.10，用 `apt install python3 python3-venv python3-pip`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 怎么确认 |
| --- | --- | --- |
| 系统 | CentOS 7 / Rocky 9 / Ubuntu 22.04 | `cat /etc/os-release` |
| Python | 3.8+ | `python3 -V` |
| pip | 可用 | `python3 -m pip -V` |
| venv | 可用 | `python3 -m venv --help` |

```bash
cat /etc/os-release | head -2
python3 -V 2>&1; python2 -V 2>&1 | head -1
# 预期：发行版信息；python3 版本；CentOS 7 上 python2 是 2.7.x
```

## 一、先弄懂：解释器、标准库、虚拟环境

### Python 程序是怎么跑起来的

```
你写的 .py  ──►  解释器（CPython）逐行编译成字节码  ──►  Python 虚拟机执行
                        │
                        └─ 用到的库：标准库（自带）+ 第三方（pip 装）
```

| 概念 | 说明 | 类比 |
| --- | --- | --- |
| 解释器 | `/usr/bin/python3` | 发动机 |
| 标准库 | `os`、`json`、`pathlib`… 随解释器自带 | 随车工具 |
| 第三方包 | `requests`、`pandas`… 用 pip 装 | 外购配件 |
| 虚拟环境 | 独立的包目录 | 每台车独立的工具箱 |
| `site-packages` | 包安装位置 | 工具箱放哪 |

### 为什么必须用虚拟环境

| 不用 venv | 用 venv |
| --- | --- |
| 所有项目共用一个包版本 | 每项目独立 |
| A 项目要 requests 2.20，B 要 2.31 → 冲突 | 互不影响 |
| 装错可能污染系统 Python | 删目录即可重来 |

**CentOS 7 尤其不能在系统 Python 里 pip install**：会破坏 `yum`（它依赖 Python 2.7，且系统工具依赖固定版本）。

### REPL 与脚本的区别

| 方式 | 命令 | 适用 |
| --- | --- | --- |
| REPL（交互） | `python3` | 试语法、算数、看对象 |
| 脚本 | `python3 x.py` | 正式代码 |
| 模块 | `python3 -m json.tool` | 用标准库工具 |
| 一行 | `python3 -c "print(1+1)"` | 快速验证 |

## 二、动手 A：装好并跑通

### 第 1 步：装 Python 3（三条路线）

**路线 A：发行版包管理器（推荐，最省事）**

```bash
# Rocky / CentOS 8+
sudo dnf install -y python3 python3-pip

# CentOS 7（自带 2.7，额外装 3.6/3.8）
sudo yum install -y python3 python3-pip     # CentOS 7.7+ 有 python3（3.6）
# 若源里没有：sudo yum install -y centos-release-scl && sudo yum install -y rh-python38
#            装完用 scl enable rh-python38 bash 激活

# Ubuntu / Debian
sudo apt update && sudo apt install -y python3 python3-pip python3-venv
```

```bash
python3 -V
python3 -m pip -V
# 预期：Python 3.6+（CentOS 7）/ 3.9+（Rocky 9）/ 3.10（Ubuntu 22.04）；pip 版本
```

**路线 B：官方源码编译（要 3.12 等新版本时）**

```bash
sudo dnf install -y gcc make zlib-devel bzip2-devel openssl-devel libffi-devel \
  readline-devel sqlite-devel xz-devel 2>/dev/null \
  || sudo apt install -y build-essential zlib1g-dev libbz2-dev libssl-dev libffi-dev \
     libreadline-dev libsqlite3-dev liblzma-dev

cd /usr/local/src
sudo curl -fLO https://www.python.org/ftp/python/3.12.7/Python-3.12.7.tgz
sudo tar -xzf Python-3.12.7.tgz && cd Python-3.12.7
sudo ./configure --enable-optimizations --with-ensurepip=install
sudo make -j"$(nproc)" && sudo make altinstall
python3.12 -V
# 预期：Python 3.12.7（用 altinstall 避免覆盖系统 python3）
```

**必须用 `altinstall`**：`make install` 会覆盖 `/usr/bin/python3`，在 CentOS/Rocky 上可能让 `dnf` 出问题。

**路线 C：pyenv（想多版本共存）**

```bash
curl -fsSL https://pyenv.run | bash
# 按提示把三行 export 加到 ~/.bashrc，然后
exec "$SHELL" -l
pyenv install 3.12.7 && pyenv global 3.12.7
python -V
# 预期：Python 3.12.7
```

### 第 2 步：跑通 REPL

```bash
python3
```

在 REPL 里依次输入（每行回车）：

```python
2 + 3
"hello" * 3
import sys; sys.version.split()[0]
type(3.14)
exit()
```

```text
# 预期输出：
# 5
# 'hellohellohello'
# '3.x.x'
# <class 'float'>
```

**`exit()` 或 Ctrl+D 退出**；卡住时 Ctrl+C 中断当前输入。

### 第 3 步：跑通第一个脚本

```bash
mkdir -p ~/py-lab/ch01 && cd ~/py-lab/ch01
cat > hello.py <<'EOF'
#!/usr/bin/env python3
"""第一个脚本：打印环境信息与自己算一道题。"""
import platform
import sys


def main() -> int:
    print(f"Python 版本: {sys.version.split()[0]}")
    print(f"平台: {platform.system()} {platform.release()}")
    print(f"解释器路径: {sys.executable}")
    total = sum(range(1, 101))
    print(f"1+2+...+100 = {total}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
EOF

python3 hello.py
# 预期：
# Python 版本: 3.x.x
# 平台: Linux 5.x
# 解释器路径: /usr/bin/python3
# 1+2+...+100 = 5050
```

**`if __name__ == "__main__":` 的意义**：直接运行才执行 `main()`，被 import 时不执行。这是 Python 的标准骨架。

```bash
chmod +x hello.py && ./hello.py
# 预期：输出同上（靠 shebang 找到解释器）
```

### 第 4 步：看懂报错（最重要的技能）

```bash
cat > boom.py <<'EOF'
def divide(a, b):
    return a / b

print(divide(1, 0))
EOF
python3 boom.py
# 预期：
# Traceback (most recent call last):
#   File "boom.py", line 4, in <module>
#     print(divide(1, 0))
#   File "boom.py", line 2, in divide
#     return a / b
# ZeroDivisionError: division by zero
```

**读报错的顺序：从下往上**——最后一行是异常类型与消息，往上找第一处"你的代码"。

| 异常 | 常见原因 |
| --- | --- |
| `SyntaxError` | 少括号/引号、缩进错 |
| `IndentationError` | Tab 与空格混用 |
| `NameError` | 变量没定义/拼错 |
| `TypeError` | 类型不匹配（`"1"+1`） |
| `ValueError` | 值不合法（`int("abc")`） |
| `FileNotFoundError` | 路径错 |
| `ModuleNotFoundError` | 没装包/名字错 |

## 三、动手 B：虚拟环境与 pip

### 第 1 步：建 venv

```bash
cd ~/py-lab/ch01
python3 -m venv .venv
ls .venv/bin/ | head -5
# 预期：activate、pip、python、python3 等

source .venv/bin/activate
which python; python -V
# 预期：路径在 ~/py-lab/ch01/.venv/bin/python
```

**Ubuntu 报 `ensurepip is not available`**：`sudo apt install -y python3-venv`。

**CentOS 7 用 SCL 的 python3 时**：`scl enable rh-python38 bash` 后再 `python3 -m venv`。

### 第 2 步：装一个包并验证隔离

```bash
pip install --quiet requests
python -c "import requests; print(requests.__version__)"
# 预期：2.x.x

deactivate
python3 -c "import requests" 2>&1 | tail -1
# 预期：ModuleNotFoundError: No module named 'requests' —— 证明隔离生效
```

**`pip install` 慢**：加国内源

```bash
pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple
pip config list
```

### 第 3 步：锁定依赖

```bash
source .venv/bin/activate
pip freeze > requirements.txt
head -3 requirements.txt
# 预期：requests==2.x.x 等

# 换台机器/重装时
# pip install -r requirements.txt
```

**`pip freeze` 输出精确版本**，这是可复现的必要条件。

## 四、动手 C：写一个能用的命令行小工具

### 第 1 步：需求与代码

> 做一个 `calc.py`：支持 `add/sub/mul/div`，从命令行读两个数，除零要给出人话提示。

```bash
cat > calc.py <<'EOF'
#!/usr/bin/env python3
"""最小命令行计算器：python3 calc.py add 1 2"""
import argparse
import sys


def add(a: float, b: float) -> float:
    return a + b


def sub(a: float, b: float) -> float:
    return a - b


def mul(a: float, b: float) -> float:
    return a * b


def div(a: float, b: float) -> float:
    if b == 0:
        raise ValueError("除数不能为 0")
    return a / b


OPS = {"add": add, "sub": sub, "mul": mul, "div": div}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="四则运算")
    parser.add_argument("op", choices=OPS.keys(), help="运算类型")
    parser.add_argument("a", type=float)
    parser.add_argument("b", type=float)
    args = parser.parse_args(argv)

    try:
        result = OPS[args.op](args.a, args.b)
    except ValueError as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 2
    print(f"{result:g}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
EOF

python3 calc.py add 1 2
python3 calc.py div 1 0; echo "退出码=$?"
# 预期：3；错误: 除数不能为 0 / 退出码=2
```

### 第 2 步：验证参数校验

```bash
python3 calc.py mod 1 2 2>&1 | tail -2
# 预期：invalid choice: 'mod'（argparse 自动报错）

python3 calc.py add 1 2>&1 | tail -2
# 预期：the following arguments are required: b

python3 calc.py --help | head -6
# 预期：用法说明
```

### 第 3 步：加一个测试（提前感受第 13 章）

```bash
cat > test_calc.py <<'EOF'
import pytest
from calc import add, div


def test_add():
    assert add(1, 2) == 3


def test_div_zero():
    with pytest.raises(ValueError):
        div(1, 0)
EOF

source .venv/bin/activate
pip install --quiet pytest
python -m pytest -q
# 预期：2 passed
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `python3: command not found` | 没装/不在 PATH | `command -v python3` |
| `No module named X` | 没装或在别的环境 | `which python`、`pip list` |
| `SyntaxError` | 语法/缩进 | 报错行号上一行 |
| `IndentationError` | Tab 混空格 | `cat -A file.py` 看 `^I` |
| `externally-managed-environment`（Ubuntu 23+） | 禁止系统级 pip | 用 venv |
| `ensurepip is not available` | 缺 python3-venv | `apt install python3-venv` |
| 装完包重启失效 | 没 source venv | 每次先 `source .venv/bin/activate` |
| 中文报 `UnicodeEncodeError` | 编码不对 | `PYTHONUTF8=1` |

## 六、五个坑

1. **在 CentOS 7 上用 `python` 命令**
   现象：跑的是 Python 2.7。
   怎么避免：明确写 `python3`，或 venv 激活后用 `python`。

2. **`make install` 覆盖系统 python3**
   现象：`yum`/`dnf` 报错。
   怎么避免：用 `make altinstall`。

3. **全局 `pip install`**
   现象：多项目版本冲突、系统工具损坏。
   怎么避免：一律 venv。

4. **不读报错最后一行**
   现象：改错地方。
   怎么避免：从下往上读，先看异常类型。

5. **不锁依赖版本**
   现象：换机器就崩。
   怎么避免：`pip freeze > requirements.txt`。

## 七、本章要点与练习

**要点**

- 解释器 + 标准库 + 第三方包，第三方包必须进 venv；
- CentOS 7 的 python2 不能动，装 3 走 `yum install python3` 或 SCL；
- 源码安装必须 `altinstall`；
- 报错从下往上读，最后一行最有用；
- 项目骨架：shebang + `main()` + `if __name__`。

**练习**

1. 用三种方式（REPL、脚本、`-c`）各算一次 `2**10`。
2. 装 Python 3.12 到 `/usr/local`（不覆盖系统版本），验证 `python3 -V` 未变。
3. 建一个 venv，装 `requests`，退出后验证系统环境里没有。
4. 故意写三个报错（语法、缩进、类型），各读一遍 traceback 说出原因。
5. 给 `calc.py` 加一个 `pow` 运算，并补一条测试。
