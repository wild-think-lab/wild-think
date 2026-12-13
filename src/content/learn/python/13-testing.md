---
title: 第 13 章 · 测试与质量：pytest 与调试的分工（手把手）
module: 进阶篇
summary: 从"改一行代码要手动点十遍"讲起，先分清断言、单测、调试各自干什么，再手把手写第一个 pytest 测试、用 pytest 的断言与异常捕获、用 fixture 造数据、用参数化覆盖边界，最后讲 pdb 与 breakpoint 怎么在测试失败后定位到具体一行。
minutes: 115
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum install python3`（3.6，**`pytest` 需 ≥7.0 才有部分新特性，老版本仍可跑**），Rocky 9 为 3.9，Ubuntu 22.04 为 3.10；`pytest-cov`、`pdb` 均来自 pip，不需要系统包。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 |
| --- | --- |
| Python | 3.8+ |
| pytest | 7.x（pip 安装） |
| 可选 | pytest-cov、pytest-mock |

```bash
mkdir -p ~/py-lab/ch13 && cd ~/py-lab/ch13
python3 -m venv .venv && source .venv/bin/activate
pip install --quiet pytest pytest-cov
python -m pytest --version
# 预期：pytest 7.x
```

### 装法与发行版差异（Python 3 与 pip）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Python 3 | `yum install -y python3` | `dnf install -y python3` | 自带 | 自带 |
| 装 pip | `yum install -y python3-pip` | `dnf install -y python3-pip` | `apt install -y python3-pip` | `apt install -y python3-pip` |
| 建虚拟环境 | `python3 -m venv .venv` | 同左 | 先 `apt install -y python3-venv`，再 `python3 -m venv .venv` | 同 Ubuntu |
| 换国内源 | `pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 `python3` 是 3.6，`match`、`str.removeprefix` 等 3.9+ 语法不可用，要更高版本得装 SCL 或源码编译；Ubuntu 22.04 是 3.10、Debian 12 是 3.11，本章脚本都能直接跑。CentOS 7 源已进 vault，`yum` 报 `Cannot find a valid baseurl` 时把 `mirrorlist` 换成 `baseurl=https://vault.centos.org/7.9.2009/os/$basearch/`。

## 一、先弄懂：测试、调试、断言不是一回事

| 名词 | 干什么 | 什么时候用 |
| --- | --- | --- |
| `assert` | 在运行时检查一个条件 | 写测试、防御性检查 |
| 单元测试 | 自动验证一个函数的行为 | 每次改代码后 |
| 调试器（pdb） | 停下来看变量、单步执行 | 测试失败后找原因 |
| 覆盖率 | 看哪些代码没被测到 | 提交前评估 |

### pytest 为什么比 `unittest` 好用

| 维度 | unittest | pytest |
| --- | --- | --- |
| 断言 | `assertEqual(a, b)` | 原生 `assert a == b` |
| 失败信息 | 自己拼 | 自动 diff |
| 前置数据 | setUp/tearDown | fixture（可复用、可作用域） |
| 参数化 | 手写循环 | `@pytest.mark.parametrize` |
| 选择执行 | 类名/方法名 | `-k` 表达式 |

### 测试的三条原则

1. **快**：单测不该依赖网络、数据库、真实时间；
2. **独立**：任一用例单独跑也能过；
3. **可重复**：跑一百次结果一样（不依赖随机、不依赖顺序）。

## 二、动手 A：第一个测试

### 第 1 步：被测代码

```bash
cat > calc.py <<'EOF'
"""被测试的模块。"""


def div(a: float, b: float) -> float:
    if b == 0:
        raise ValueError("除数不能为 0")
    return a / b


def parse_percent(text: str) -> float:
    """'85%' -> 0.85；'85' -> 0.85；非法抛 ValueError。"""
    t = text.strip().rstrip("%")
    if not t:
        raise ValueError(f"空输入: {text!r}")
    v = float(t)
    if not 0 <= v <= 100:
        raise ValueError(f"超出范围: {v}")
    return v / 100
EOF

python3 -c "from calc import parse_percent; print(parse_percent('85%'))"
# 预期：0.85
```

### 第 2 步：写测试文件

```bash
cat > test_calc.py <<'EOF'
import pytest

from calc import div, parse_percent


def test_div_normal():
    assert div(6, 3) == 2


def test_div_by_zero():
    with pytest.raises(ValueError, match="除数不能为 0"):
        div(1, 0)


def test_parse_percent_with_sign():
    assert parse_percent("85%") == pytest.approx(0.85)


def test_parse_percent_without_sign():
    assert parse_percent("85") == pytest.approx(0.85)


@pytest.mark.parametrize("bad", ["", "abc", "120", "-1"])
def test_parse_percent_invalid(bad):
    with pytest.raises(ValueError):
        parse_percent(bad)
EOF

python -m pytest -q
# 预期：6 passed
```

**`pytest.approx` 用于浮点比较**：`0.85` 用 `==` 可能失败（二进制表示），appro 按相对误差比。

### 第 3 步：看失败长什么样（关键技能）

```bash
cat > test_fail.py <<'EOF'
from calc import div


def test_intentional_fail():
    assert div(1, 3) == 0.33
EOF
python -m pytest test_fail.py -q 2>&1 | tail -12
# 预期：AssertionError，并显示 assert 0.3333... == 0.33 的 diff
```

**pytest 的失败信息直接给出两侧值**，比 `assertEqual` 强得多。

```bash
rm test_fail.py
```

### 第 4 步：常用命令行参数

```bash
python -m pytest -q                  # 安静模式
python -m pytest -v                  # 每个用例一行
python -m pytest -k "percent"        # 只跑名字含 percent 的
python -m pytest -x                  # 第一个失败就停
python -m pytest --lf                 # 只跑上次失败的
python -m pytest -s                  # 显示 print 输出
python -m pytest --maxfail=2         # 失败 2 个就停
```

```bash
python -m pytest -q -k "percent" -v
# 预期：只跑 5 个 percent 相关用例
```

## 三、动手 B：fixture 与参数化

### 第 1 步：用 fixture 造数据

```bash
cat > store.py <<'EOF'
"""一个极简的内存存储，模拟"需要初始数据"的场景。"""
from __future__ import annotations


class Store:
    def __init__(self) -> None:
        self._data: dict[str, int] = {}

    def set(self, k: str, v: int) -> None:
        self._data[k] = v

    def get(self, k: str) -> int:
        return self._data[k]

    def add(self, k: str, delta: int) -> None:
        self._data[k] = self._data.get(k, 0) + delta

    def __len__(self) -> int:
        return len(self._data)
EOF

cat > test_store.py <<'EOF'
import pytest

from store import Store


@pytest.fixture
def store():
    s = Store()
    s.set("a", 1)
    s.set("b", 2)
    return s


def test_get(store):
    assert store.get("a") == 1


def test_add_existing(store):
    store.add("a", 10)
    assert store.get("a") == 11


def test_add_new(store):
    store.add("c", 5)
    assert store.get("c") == 5


def test_len(store):
    assert len(store) == 2


def test_independent(store):
    # 每个用例拿到全新的 store，不受前面用例影响
    assert len(store) == 2
EOF

python -m pytest test_store.py -q
# 预期：5 passed
```

**fixture 默认函数级作用域**：每个用例一份新数据，这是"独立"的保证。

### 第 2 步：fixture 的作用域与清理

```bash
cat > test_scope.py <<'EOF'
import pytest


@pytest.fixture(scope="module")
def heavy():
    print("\n[setup] 只执行一次")
    data = list(range(3))
    yield data
    print("[teardown] 清理")


def test_one(heavy):
    assert len(heavy) == 3


def test_two(heavy):
    assert heavy[0] == 0
EOF

python -m pytest test_scope.py -q -s
# 预期：只出现一次 [setup]，最后出现 [teardown]
```

| scope | 生命周期 | 适用 |
| --- | --- | --- |
| `function`（默认） | 每用例 | 大多数据 |
| `class` | 每类 | 类内共享 |
| `module` | 每文件 | 昂贵初始化 |
| `session` | 全程 | 数据库/容器 |

### 第 3 步：参数化把边界写全

```bash
cat > test_param.py <<'EOF'
import pytest

from calc import parse_percent


@pytest.mark.parametrize(
    "raw,expected",
    [
        ("0%", 0.0),
        ("0", 0.0),
        ("100%", 1.0),
        ("100", 1.0),
        (" 50 % ", 0.5),
        ("12.5%", 0.125),
    ],
)
def test_valid(raw, expected):
    assert parse_percent(raw) == pytest.approx(expected)


@pytest.mark.parametrize(
    "raw",
    ["", "   ", "abc", "101", "-0.1", "%"],
)
def test_invalid(raw):
    with pytest.raises(ValueError):
        parse_percent(raw)
EOF

python -m pytest test_param.py -q
# 预期：12 passed（6 + 6）
```

**边界值三件套**：最小、最大、刚好越界。

### 第 4 步：monkeypatch 替换外部依赖

```bash
cat > fetcher.py <<'EOF'
import time


def now_ts() -> int:
    return int(time.time())


def greet() -> str:
    return f"hour={time.localtime().tm_hour}"
EOF

cat > test_fetcher.py <<'EOF'
import fetcher


def test_now_ts(monkeypatch):
    monkeypatch.setattr(fetcher.time, "time", lambda: 1734000000)
    assert fetcher.now_ts() == 1734000000


def test_greet(monkeypatch):
    class T:
        tm_hour = 9

    monkeypatch.setattr(fetcher.time, "localtime", lambda *_: T())
    assert fetcher.greet() == "hour=9"
EOF

python -m pytest test_fetcher.py -q
# 预期：2 passed（不依赖真实时间）
```

**依赖真实时间的测试迟早会在别的时间点挂**，用 monkeypatch 固定它。

## 四、动手 C：覆盖率与调试

### 第 1 步：跑覆盖率

```bash
python -m pytest -q --cov=. --cov-report=term-missing 2>&1 | tail -8
# 预期：表格显示 Name/Stmts/Miss/Cover，未覆盖行号列在 Missing
```

| 指标 | 参考线 |
| --- | --- |
| 核心逻辑 | ≥ 80% |
| CLI 参数解析 | 可放宽 |
| 追求 100% | 通常不划算 |

**覆盖率不等于质量**：测了但没测边界，100% 也会挂。

### 第 2 步：用 pdb 定位失败

```bash
cat > test_pdb.py <<'EOF'
from calc import div


def test_debug_me():
    total = 0
    for i in (1, 2, 3):
        total += div(10, i)
    assert total == 18          # 故意写成错的结果
EOF

python -m pytest test_pdb.py -q 2>&1 | grep -E "assert|Error" | head -3
# 预期：显示实际值（18.33...），说明断言写错
```

**主动进入调试**：

```bash
# 方式一：pytest 内置
python -m pytest test_pdb.py --pdb 2>&1 | tail -5
# 预期：进入 (Pdb) 提示符，可输入 p total / p i / c 继续

# 方式二：代码里打断点
python3 - <<'PY'
import pdb
def f(x):
    y = x * 2
    pdb.set_trace()      # 或 breakpoint()（3.7+）
    return y + 1
print(f(3))
PY
# 在 (Pdb) 里输入: p y  → 6 ; n → 下一行 ; c → 继续
```

**pdb 六个命令够用**：`p 表达式`、`n` 下一行、`s` 进入函数、`c` 继续、`l` 看代码、`q` 退出。

### 第 3 步：把测试接进提交流程

```bash
cat > .gitignore <<'EOF'
.venv/
__pycache__/
.pytest_cache/
.coverage
htmlcov/
EOF

# 一条命令跑全部检查（脚本化）
cat > check.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
source .venv/bin/activate
python -m pytest -q --cov=. --cov-report=term-missing --cov-fail-under=60
echo "全部检查通过"
EOF
chmod +x check.sh && ./check.sh 2>&1 | tail -4
# 预期：passed + 覆盖率表 + "全部检查通过"
```

**`--cov-fail-under`** 把覆盖率变成硬门槛，防"越写越低"。

### 第 4 步：什么该测、什么不该测

| 该测 | 不该测 |
| --- | --- |
| 边界（0、空、越界、None） | 第三方库内部 |
| 异常分支 | 纯表达式（`a+b`） |
| 业务规则（折扣、校验） | UI 像素级细节 |
| 数据转换（parse/format） | 时间相关的"今天" |

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `ModuleNotFoundError` | 路径没加/没装 | `pyproject` 或 `pythonpath` |
| 测试互相影响 | 共享了可变数据 | fixture 改函数级 |
| 浮点断言失败 | 二进制表示 | `pytest.approx` |
| 依赖真实时间的用例偶发失败 | 没用 monkeypatch | 固定 time |
| `--cov` 报 no data | 没装 cov / 路径不对 | `pip install pytest-cov` |
| 覆盖率虚高 | 只测了顺利路径 | 看 Missing 行号 |
| `--pdb` 进不去 | 用了 `-q` 且失败被吞 | 直接 `--pdb` 不加 `-q` |

## 六、五个坑

1. **只测"正常路径"**
   现象：线上被空值打挂。
   怎么避免：参数化把边界写全。

2. **测试之间共享数据**
   现象：单独跑过，一起跑挂。
   怎么避免：fixture 函数级 + 不用全局可变。

3. **断言浮点用 `==`**
   现象：偶发失败。
   怎么避免：`pytest.approx`。

4. **测了实现细节**
   现象：重构就挂一堆测试。
   怎么避免：测行为与输出，不测内部调用顺序。

5. **不写 `--cov-fail-under`**
   现象：覆盖率一路下滑没人管。
   怎么避免：设门槛并进 CI。

## 七、本章要点与练习

**要点**

- 断言、单测、调试三者分工明确；
- pytest 用原生 `assert`，失败自动给 diff；
- fixture 保证独立，scope 控制生命周期；
- 参数化覆盖边界，monkeypatch 隔离外部依赖；
- pdb 六命令足够，覆盖率不是质量。

**练习**

1. 给 `parse_percent` 写 10 个用例，覆盖 6 个合法与 4 个非法输入。
2. 用 fixture 造一个带 3 条数据的 Store，写 4 个用例验证独立。
3. 用 `monkeypatch` 固定时间，测一个依赖"当前小时"的函数。
4. 跑 `--cov` 找出未覆盖行，补一个用例把它覆盖。
5. 用 `--pdb` 调试一个故意写错的断言，在调试器里打印中间变量。
