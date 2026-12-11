---
title: 第 2 章 · 装环境：解释器、虚拟环境与第一次运行（手把手）
module: 入门篇
summary: 从"装哪个版本、装在哪、PATH 是什么"讲起，按系统分步装 Python 3.12，建虚拟环境，跑通第一个脚本，并把常见报错一个个修掉。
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

## 一、先弄懂：解释器、PATH、包管理器

三件事必须先分清：

1. **解释器**：`python3` 这个可执行文件，负责逐行执行 `.py`；
2. **PATH**：终端敲命令时，系统按 PATH 里的目录顺序找同名文件。**"命令找不到"九成是 PATH 问题**；
3. **包管理器**：`pip` 往"某个解释器"的 site-packages 里装库。**装错解释器 = 代码里 import 不到**。

一条命令看清你的现状：

```bash
which -a python3
python3 -V
python3 -c 'import sys; print(sys.executable, sys.path[:3])'
# 预期：打印解释器路径与三个搜索路径
```

**强烈建议**：系统自带 Python **不要动**（很多系统工具依赖它），用 pyenv 或系统包管理器另装一个。

## 二、动手 A：安装（三种系统各一条路）

### Ubuntu / Debian

```bash
sudo apt update
sudo apt install -y python3 python3-venv python3-pip
python3 -V
# 预期：Python 3.12.x（22.04 是 3.10，24.04 是 3.12）
```

### Rocky / RHEL 9

```bash
sudo dnf install -y python3.12 python3.12-pip
python3.12 -V
# 预期：Python 3.12.x
sudo alternatives --install /usr/bin/python3 python3 /usr/bin/python3.12 1
```

### Windows

从 python.org 下载 3.12 安装包，**安装第一屏必须勾选 "Add python.exe to PATH"**，再选 "Install Now"。

```powershell
python --version
py -0
# 预期：列出已安装的所有版本
```

### macOS

```bash
brew install python@3.12
python3.12 -V
```

## 三、动手 B：虚拟环境（每个项目一个）

### 第 1 步：建与激活

```bash
mkdir -p ~/py-lab && cd ~/py-lab
python3 -m venv .venv
source .venv/bin/activate        # Windows: .venv\Scripts\activate
which python
# 预期：/home/you/py-lab/.venv/bin/python —— 路径变了才算激活成功
python -V
```

**判断是否激活，只看 `which python` 是否指向 `.venv`**，不要看提示符前缀（可能被改过）。

### 第 2 步：装包只装进这个环境

```bash
pip install requests
pip show requests | head -5
# 预期：Location 指向 .venv/lib/.../site-packages
python -c 'import requests; print(requests.__version__)'
# 预期：2.x.x
```

### 第 3 步：导出依赖

```bash
pip freeze > requirements.txt
cat requirements.txt
# 预期：requests==2.x.x 及依赖
deactivate
```

**为什么必须用虚拟环境**：不同项目依赖版本冲突；系统 Python 被污染后难以回退；部署时靠 `requirements.txt` 复现环境。

## 四、动手 C：第一个脚本，按四种方式跑

```bash
cat > hello.py <<'EOF'
import sys
from datetime import datetime

def greet(name: str) -> str:
    return f"hello, {name}"

if __name__ == "__main__":
    who = sys.argv[1] if len(sys.argv) > 1 else "world"
    print(greet(who), datetime.now().isoformat(timespec="seconds"))
EOF
```

```bash
python3 hello.py
# 预期：hello, world 2026-12-11T10:30:00
python3 hello.py 小红
# 预期：hello, 小红 ...
python3 -i hello.py     # 跑完进交互式，可继续调 greet
python3 -m py_compile hello.py && echo "语法 OK"
```

**`if __name__ == "__main__":` 的意义**：直接运行才执行，被 import 时不执行。这是 Python 项目的基本惯例。

## 五、判据表：四类高频报错

| 报错 | 原因 | 处理 |
| --- | --- | --- |
| `command not found: python3` | 没装或不在 PATH | `which -a`、重装勾 PATH |
| `ModuleNotFoundError: No module named 'requests'` | 装到了别的解释器 | 激活 venv 后再 `pip install` |
| `SyntaxError: invalid syntax` | 版本差异（如 3.12 的 f-string 规则）或用 python2 跑 | `python3 -V` 核对 |
| `error: externally-managed-environment` | 系统 Python 禁止 pip 直装（PEP 668） | 用 venv，别用 `--break-system-packages` |
| `Permission denied` 装包 | 试图装到系统目录 | 用 venv 或 `--user` |

## 六、五个坑

1. **全局 `pip install`**
   现象：项目间版本打架，系统工具崩。
   怎么避免：一项目一 venv。

2. **用 `python` 而不是 `python3`**
   现象：某些系统 `python` 不存在或指向 2.7。
   怎么避免：明确 `python3`，或 venv 里用 `python`（此时指向 venv 的 3.x）。

3. **`pip` 与 `python -m pip` 混用**
   现象：装的包跑不到。
   怎么避免：统一 `python -m pip install`，保证同一个解释器。

4. **venv 目录提交进 Git**
   现象：仓库巨大、跨平台不可用。
   怎么避免：`.gitignore` 加 `.venv/`，只提交 `requirements.txt`。

5. **Windows 上 PowerShell 禁止激活脚本**
   现象：`cannot be loaded because running scripts is disabled`。
   怎么避免：`Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`，或直接 `.venv\Scripts\python.exe`。

## 七、本章要点与练习

**要点**

- 解释器、PATH、pip 绑定同一个 Python 才不会 import 失败。
- 系统 Python 不要动，另装一个版本。
- 一个项目一个 venv，`which python` 验证激活。
- `requirements.txt` 是环境复现的唯一凭据。
- `python -m pip` 比裸 `pip` 稳。

**练习**

1. 装 Python 3.12，用 `which -a python3` 与 `sys.executable` 确认路径。
2. 建 venv，装 `requests`，用 `pip show` 确认 Location 在 venv 内。
3. 故意不激活 venv 装包，复现 `ModuleNotFoundError`，再修复。
4. 写一个读命令行参数的脚本，用 `python3 脚本 参数` 跑通，并加 `--help` 说明。
