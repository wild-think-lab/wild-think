---
title: 第 12 章 · 把脚本变成能交付的工具（手把手）
module: 进阶篇
summary: 从"脚本只有自己会用"讲起，把一份几十行的脚本升级成可交付工具：目录结构、argparse 子命令、配置文件、日志与退出码、README、打包成可安装的 wheel 与 console_scripts 命令，最后装到干净环境里验证。
minutes: 120
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 装 Python 3 用 `yum install python3`（3.6，**setuptools 版本老，`pyproject.toml` 的某些字段不支持**），Rocky 9 为 3.9，Ubuntu 22.04 为 3.10；**`pipx` 在 CentOS 7 老源里没有**，用 `python3 -m pip install --user pipx` 代替。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| Python | 3.8+ | CentOS 7 的 3.6 需降级写法 |
| pip / venv | 可用 | |
| 构建工具 | `build`、`setuptools` | 本章安装 |
| 可选 | `pipx`、`twine` | 装命令/发包 |

```bash
python3 -V
python3 -m pip -V
python3 -m venv --help >/dev/null && echo "venv ok"
# 预期：版本与 ok
```

### 装法与发行版差异（Python 3 与 pip）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Python 3 | `yum install -y python3` | `dnf install -y python3` | 自带 | 自带 |
| 装 pip | `yum install -y python3-pip` | `dnf install -y python3-pip` | `apt install -y python3-pip` | `apt install -y python3-pip` |
| 建虚拟环境 | `python3 -m venv .venv` | 同左 | 先 `apt install -y python3-venv`，再 `python3 -m venv .venv` | 同 Ubuntu |
| 换国内源 | `pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 `python3` 是 3.6，`match`、`str.removeprefix` 等 3.9+ 语法不可用，要更高版本得装 SCL 或源码编译；Ubuntu 22.04 是 3.10、Debian 12 是 3.11，本章脚本都能直接跑。CentOS 7 源已进 vault，`yum` 报 `Cannot find a valid baseurl` 时把 `mirrorlist` 换成 `baseurl=https://vault.centos.org/7.9.2009/os/$basearch/`。

## 一、先弄懂：脚本与工具差在哪

| 维度 | 脚本 | 可交付工具 |
| --- | --- | --- |
| 入口 | `python x.py` | 一个命令 `mytool` |
| 参数 | `sys.argv` 手搓 | `argparse` 校验与帮助 |
| 配置 | 写死在代码里 | 配置文件 + 环境变量 + 命令行 |
| 出错 | 抛 traceback | 人话提示 + 明确退出码 |
| 依赖 | "我机器上有" | `pyproject.toml` 声明 |
| 分发 | 发 zip | wheel 包 / 私有源 |
| 文档 | 无 | README + `--help` |

### 一个标准工具的结构

```
mytool/
├── pyproject.toml        # 元数据 + 依赖 + 入口点
├── README.md
├── src/
│   └── mytool/
│       ├── __init__.py   # 版本号
│       ├── cli.py        # argparse 入口
│       ├── core.py       # 业务逻辑（可单测）
│       └── config.py     # 配置读取
└── tests/
    └── test_core.py
```

**`src/` 布局的好处**：必须安装后才能导入，避免"本地能跑、装完报错"。

### 退出码约定（工具必须遵守）

| 码 | 含义 |
| --- | --- |
| 0 | 成功 |
| 1 | 通用错误 |
| 2 | 参数错误（argparse 默认） |
| 3 | 依赖/环境不满足 |
| 4 | 数据错误 |

## 二、动手 A：从脚本到有结构的项目

### 第 1 步：建骨架

```bash
mkdir -p ~/py-lab/mytool/src/mytool ~/py-lab/mytool/tests
cd ~/py-lab/mytool
touch src/mytool/__init__.py tests/test_core.py
cat > src/mytool/__init__.py <<'EOF'
__version__ = "0.1.0"
EOF
find . -type f | sort
# 预期：列出 pyproject 之前的空结构
```

### 第 2 步：写业务逻辑（可单测）

```bash
cat > src/mytool/core.py <<'EOF'
"""核心逻辑：磁盘用量统计，不做 IO 以外的杂事。"""
from __future__ import annotations

import os
from dataclasses import dataclass


@dataclass(frozen=True)
class DirUsage:
    path: str
    files: int
    total_bytes: int

    @property
    def total_mb(self) -> float:
        return round(self.total_bytes / 1024 / 1024, 1)


def scan(path: str, max_depth: int = 3) -> DirUsage:
    """统计目录下文件数与总大小（限制深度，避免扫整个盘）。"""
    root = os.path.abspath(path)
    if not os.path.isdir(root):
        raise FileNotFoundError(f"目录不存在: {root}")

    files = 0
    total = 0
    base_depth = root.rstrip(os.sep).count(os.sep)

    for cur, dirs, names in os.walk(root):
        depth = cur.rstrip(os.sep).count(os.sep) - base_depth
        if depth >= max_depth:
            dirs[:] = []
        for n in names:
            fp = os.path.join(cur, n)
            try:
                st = os.stat(fp)
            except OSError:
                continue
            files += 1
            total += st.st_size

    return DirUsage(root, files, total)
EOF
python3 -c "import sys; sys.path.insert(0,'src'); from mytool.core import scan; print(scan('src'))"
# 预期：DirUsage(path='.../src', files=3, total_bytes=...)
```

### 第 3 步：写 CLI（argparse 子命令）

```bash
cat > src/mytool/cli.py <<'EOF'
"""命令行入口：mytool du <path> / mytool version"""
from __future__ import annotations

import argparse
import logging
import sys

from . import __version__
from .core import scan

log = logging.getLogger("mytool")

EXIT_OK, EXIT_ERR, EXIT_ENV, EXIT_DATA = 0, 1, 3, 4


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="mytool",
        description="目录用量小工具",
        epilog="示例: mytool du /var/log --depth 2",
    )
    p.add_argument("-v", "--verbose", action="count", default=0, help="增加日志详细度")
    p.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    sub = p.add_subparsers(dest="cmd", required=True)

    du = sub.add_parser("du", help="统计目录用量")
    du.add_argument("path", help="目标目录")
    du.add_argument("--depth", type=int, default=3, help="最大递归深度（默认 3）")
    du.add_argument("--json", action="store_true", help="以 JSON 输出")

    return p


def setup_logging(verbose: int) -> None:
    level = logging.WARNING if verbose == 0 else logging.INFO if verbose == 1 else logging.DEBUG
    logging.basicConfig(level=level, format="%(levelname)s %(name)s: %(message)s")


def cmd_du(args: argparse.Namespace) -> int:
    try:
        usage = scan(args.path, args.depth)
    except FileNotFoundError as exc:
        log.error("%s", exc)
        return EXIT_DATA
    except PermissionError as exc:
        log.error("权限不足: %s", exc)
        return EXIT_DATA

    if args.json:
        import json

        print(json.dumps(
            {"path": usage.path, "files": usage.files, "mb": usage.total_mb},
            ensure_ascii=False,
        ))
    else:
        print(f"{usage.path}\t{usage.files} 个文件\t{usage.total_mb} MB")
    return EXIT_OK


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    setup_logging(args.verbose)

    try:
        if args.cmd == "du":
            return cmd_du(args)
        parser.error(f"未知子命令: {args.cmd}")
    except KeyboardInterrupt:
        print("已中断", file=sys.stderr)
        return 130
    return EXIT_OK


if __name__ == "__main__":
    raise SystemExit(main())
EOF

PYTHONPATH=src python3 -m mytool.cli du src
PYTHONPATH=src python3 -m mytool.cli --version
PYTHONPATH=src python3 -m mytool.cli du /no/such/dir; echo "退出码=$?"
# 预期：一行统计 / mytool 0.1.0 / ERROR 与 退出码=4
```

**注意**：`cmd_du` 里 `import json` 放在用到处，避免顶层依赖变重（小工具也讲究）。

### 第 4 步：加配置文件与环境变量

```bash
cat > src/mytool/config.py <<'EOF'
"""配置来源优先级：命令行 > 环境变量 > 配置文件 > 默认值。"""
from __future__ import annotations

import json
import os
from pathlib import Path

DEFAULT_CONFIG = {"depth": 3, "exclude": []}


def load_config(path: str | None = None) -> dict:
    cfg = dict(DEFAULT_CONFIG)

    candidates = [path] if path else [
        os.environ.get("MYTOOL_CONFIG"),
        str(Path.home() / ".config" / "mytool" / "config.json"),
    ]
    for c in candidates:
        if c and Path(c).is_file():
            cfg.update(json.loads(Path(c).read_text(encoding="utf-8")))
            break

    if "MYTOOL_DEPTH" in os.environ:
        cfg["depth"] = int(os.environ["MYTOOL_DEPTH"])
    return cfg
EOF
PYTHONPATH=src python3 -c "
from mytool.config import load_config
import os
print(load_config())
os.environ['MYTOOL_DEPTH']='1'
print(load_config())
"
# 预期：{'depth': 3, 'exclude': []} 与 {'depth': 1, ...}
```

### 第 5 步：写 pyproject.toml（含入口点）

```bash
cat > pyproject.toml <<'EOF'
[build-system]
requires = ["setuptools>=68", "wheel"]
build-backend = "setuptools.build_meta"

[project]
name = "mytool-demo"
version = "0.1.0"
description = "目录用量小工具（教学示例）"
requires-python = ">=3.8"
readme = "README.md"
dependencies = []

[project.optional-dependencies]
dev = ["pytest>=7", "build>=1.0"]

[project.scripts]
mytool = "mytool.cli:main"

[tool.setuptools.packages.find]
where = ["src"]

[tool.pytest.ini_options]
pythonpath = ["src"]
testpaths = ["tests"]
EOF

cat > README.md <<'EOF'
# mytool-demo

目录用量统计小工具。

## 安装
    python3 -m pip install .

## 使用
    mytool du /var/log --depth 2
    mytool du /var/log --json
    mytool --version

## 退出码
- 0 成功
- 2 参数错误
- 4 数据错误（路径不存在/无权限）
EOF
```

**CentOS 7 的 setuptools 可能 < 68**：把 `requires = ["setuptools>=61"]` 下调，或先 `pip install -U setuptools`。

## 三、动手 B：测试、构建、安装

### 第 1 步：写测试

```bash
cat > tests/test_core.py <<'EOF'
import os
import tempfile

import pytest

from mytool.core import scan


def test_scan_counts_files(tmp_path):
    (tmp_path / "a.txt").write_text("12345", encoding="utf-8")
    (tmp_path / "sub").mkdir()
    (tmp_path / "sub" / "b.txt").write_text("678", encoding="utf-8")

    u = scan(str(tmp_path))
    assert u.files == 2
    assert u.total_bytes == 8


def test_scan_depth_limit(tmp_path):
    deep = tmp_path / "d1" / "d2" / "d3" / "d4"
    deep.mkdir(parents=True)
    (deep / "x.txt").write_text("x", encoding="utf-8")
    (tmp_path / "top.txt").write_text("t", encoding="utf-8")

    assert scan(str(tmp_path), max_depth=1).files == 1
    assert scan(str(tmp_path), max_depth=5).files == 2


def test_scan_missing_dir():
    with pytest.raises(FileNotFoundError):
        scan("/no/such/dir")
EOF

python3 -m venv .venv && source .venv/bin/activate
pip install --quiet -e ".[dev]"
python -m pytest -q
# 预期：3 passed
```

### 第 2 步：装成命令并验证

```bash
source .venv/bin/activate
which mytool
mytool --version
mytool du src
mytool du src --json
# 预期：路径在 .venv/bin/mytool；版本；一行统计；JSON
```

**`mytool` 命令找不到**：`pip install -e .` 没执行成功，或 venv 没激活。

### 第 3 步：构建 wheel 并在干净环境验证

```bash
python -m build 2>/dev/null || pip install --quiet build && python -m build
ls dist/
# 预期：mytool_demo-0.1.0-py3-none-any.whl 与 .tar.gz

# 干净环境安装
python3 -m venv /tmp/clean-venv && /tmp/clean-venv/bin/pip install --quiet dist/*.whl
/tmp/clean-venv/bin/mytool --version
/tmp/clean-venv/bin/mytool du /tmp --depth 1
# 预期：版本与统计输出
```

**这一步是"能不能交付"的唯一判据**：本机能跑不算，干净环境能装能跑才算。

### 第 4 步：帮别人装（三种方式）

| 方式 | 命令 | 适用 |
| --- | --- | --- |
| wheel 文件 | `pip install mytool-0.1.0.whl` | 内网/离线 |
| 源码目录 | `pip install /path/to/mytool` | 开发协作 |
| 私有源 | `pip install --index-url https://pypi.demo/simple mytool-demo` | 团队规模大 |

```bash
# pipx 隔离安装（推荐给"命令式工具"）
python3 -m pip install --user pipx 2>/dev/null || true
python3 -m pipx install dist/*.whl 2>/dev/null && pipx list | head -5 \
  || echo "pipx 不可用，用 venv 安装亦可"
```

## 四、动手 C：让它"出错也说人话"

### 第 1 步：三种典型错误的提示与退出码

```bash
source .venv/bin/activate
mytool du /no/such/dir; echo "码=$?"
# 预期：ERROR mytool: 目录不存在: /no/such/dir / 码=4

mytool du; echo "码=$?"
# 预期：the following arguments are required: path / 码=2

mytool nosuchcmd; echo "码=$?"
# 预期：invalid choice: 'nosuchcmd' / 码=2

mytool du /root; echo "码=$?"
# 预期：非 root 时 ERROR 权限不足 / 码=4
```

### 第 2 步：加 `--help` 的可读性

```bash
mytool --help
mytool du --help
# 预期：带 description/epilog 与子命令说明
```

### 第 3 步：把工具塞进定时任务与脚本（交付的最后一步）

```bash
cat > /tmp/nightly.sh <<'EOF'
#!/usr/bin/env bash
set -uo pipefail
OUT=/tmp/mytool-$(date +%F).json
if mytool du /var/log --json > "$OUT"; then
  echo "OK $OUT"
else
  code=$?
  echo "FAIL code=$code" >&2
  exit "$code"
fi
EOF
chmod +x /tmp/nightly.sh
source .venv/bin/activate && /tmp/nightly.sh
# 预期：OK /tmp/mytool-2026-12-12.json
```

**工具能被脚本调用（退出码正确、输出可解析）才算真正交付**。

### 第 4 步：交付清单

| 项 | 检查 |
| --- | --- |
| `pyproject.toml` 声明依赖与入口 | ✅ |
| `--help` 与子命令帮助可读 | ✅ |
| 退出码符合约定 | ✅ |
| README 有安装与用法 | ✅ |
| 测试覆盖核心逻辑 | ✅ |
| 干净环境 `pip install` 后命令可用 | ✅ |
| 无硬编码路径/密钥 | ✅ |

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 装完 `mytool: command not found` | 入口点没写/venv 未激活 | `pyproject.toml [project.scripts]` |
| `ModuleNotFoundError: mytool` | 没安装（src 布局） | `pip install -e .` |
| `--version` 报 argparse 错 | `action="version"` 写错 | 用 `version=...` |
| 子命令必填报错 | `required=True` 忘 dest | 看 `add_subparsers` |
| wheel 装完跑不起来 | 缺依赖声明 | `dependencies=[...]` |
| 中文输出乱码 | 未指定编码 | `ensure_ascii=False` + UTF-8 |
| 打包含 tests | 包发现范围错了 | `[tool.setuptools.packages.find]` |

## 六、五个坑

1. **把业务逻辑写进 `cli.py`**
   现象：无法单测。
   怎么避免：`core.py` 纯函数，`cli.py` 只解析参数。

2. **不用 `src/` 布局**
   现象：本地能导入，装完报错。
   怎么避免：`src/mytool/` + `packages.find where=["src"]`。

3. **traceback 直接给用户看**
   现象：报错无法理解。
   怎么避免：捕获具体异常，给中文提示与退出码。

4. **忘记 `--help` 里的示例**
   现象：用户不知道怎么写。
   怎么避免：`epilog` 放 2–3 条示例。

5. **只在本机测**
   现象：交付后装不上。
   怎么避免：干净 venv 装 wheel 再跑一遍。

## 七、本章要点与练习

**要点**

- 结构：`src/` 布局 + `core` 与 `cli` 分离；
- 参数用 argparse 子命令，自带 `--help` 与校验；
- 配置优先级：命令行 > 环境变量 > 文件 > 默认；
- 退出码要约定，错误要人话；
- 交付判据：干净环境装 wheel 后命令可用。

**练习**

1. 按本章骨架建项目，`mytool du src` 能出统计。
2. 给 `du` 加 `--depth` 与 `--json` 两个选项并各测一次。
3. 写 3 个测试，覆盖正常、深度限制、路径不存在。
4. 构建 wheel 并在新 venv 中安装验证。
5. 用脚本调用 `mytool --json`，把结果写入带日期的文件。
