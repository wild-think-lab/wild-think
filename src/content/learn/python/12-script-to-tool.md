---
title: 第 12 章 · 把脚本变成能交付的工具
module: 进阶篇
summary: 把一次性脚本整理成别人也能复跑的工具：日志分析、批量改文件与返回码约定。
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

一次性脚本自己跑顺手，交付给别人时要能看懂参数、给出明确报错、装好就能用。把脚本变成工具，核心是参数规范、入口可装、日志与退出码有约定、说明可读。这一章讲 `argparse` 子命令、`pyproject.toml` 的入口点、`pipx`/`uv tool install` 分发、日志与退出码约定，以及 README 与 `--help` 的可读性。语言基础与模块拆分在对应章节。

### 从脚本到工具的差别

脚本习惯把路径、参数写死在文件里；工具要把可变项暴露成命令行参数，给默认值与帮助说明。别人不看源码就能通过 `--help` 知道用法；错误时退出码与信息可读，而不是抛一串堆栈。可重复、可安装、可解释，是工具化的三个目标。

### argparse 子命令

```
ArgumentParser：主解析器，定义全局参数
add_subparsers：带子命令，各子命令有独立参数
parse_args：解析后按子命令分发到对应函数
```

一个工具做多件事时用子命令分组，如统计、导出、清理。每个子命令写自己的参数、帮助描述与处理函数；主程序解析后按子命令调度。参数类型、必填项、校验在解析层完成。

### 入口点与 pyproject

```
[project.scripts]：声明命令名到模块函数的映射
安装后系统 PATH 里出现对应命令，直接调用
```

在 `pyproject.toml` 的 `[project.scripts]` 里写命令名与入口函数（如 `mytool = mypkg.cli:main`），打包安装后生成可执行命令。入口函数接收参数、返回退出码。这样别人不用记 Python 模块路径，直接敲命令即可。

### 分发：pipx 与 uv tool install

```
pipx install：为工具建隔离环境，暴露全局命令
uv tool install：同类隔离分发，速度更快
```

工具类应用适合隔离环境安装，避免依赖污染全局 Python；库才装到项目虚拟环境。分发前确认入口点声明正确、依赖清单完整，别人一条命令装好即用。

### 日志与退出码约定

```
退出码 0：成功
非零：失败，按类型区分参数错、运行错、未找到等
日志：分级输出，关键步骤与错误带上下文
```

工具不要把异常堆栈直接抛给最终用户；捕获后输出可读错误并返回非零退出码，便于脚本调用方判断成败。日志区分普通信息与错误，安静模式可减少输出。

### README 与 --help 可读性

`--help` 是命令行里的说明书：每个参数写清含义、默认值、示例；README 给出安装、快速开始、常见用法与退出码说明。帮助文案简洁具体，示例能直接复制运行；参数命名一致，避免同义参数并存。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| argparse | 命令行参数解析库 |
| 子命令 | 一个工具下分组的独立操作 |
| 入口点 | 安装后生成命令的模块函数映射 |
| pyproject.toml | 项目元数据与依赖配置文件 |
| pipx | 隔离环境安装命令行工具 |
| 退出码 | 标识成功与失败类型的状态码 |
| --help | 命令行内的参数说明 |
| README | 安装用法与示例的项目说明 |

合格工具与一次性脚本的差别在参数外露、入口可装、依赖隔离、退出码可读、说明齐全：

- 合格：argparse 分子命令带帮助，入口点声明命令，pipx/uv 隔离安装，错误可读加非零退出码，README 与 --help 给示例。
- 不合格：参数写死在源码，无入口点靠手跑模块，依赖装全局，出错抛堆栈，没有帮助说明。

**底线：可变项用 argparse 子命令外露；入口点声明命令可安装；工具隔离分发；退出码分级、错误可读；--help 与 README 给可复制示例。**

## 二、动手：写日志统计脚本，再做一个批量改名工具

1. 定义子命令与参数：

```python
import argparse

def main():
    parser = argparse.ArgumentParser(prog="mytool", description="日志统计与批量改名")
    sub = parser.add_subparsers(dest="command", required=True)

    p_stat = sub.add_parser("stats", help="统计日志错误数")
    p_stat.add_argument("file", help="日志文件路径")

    p_rename = sub.add_parser("rename", help="批量改名")
    p_rename.add_argument("dir", help="目标目录")
    p_rename.add_argument("--dry-run", action="store_true", help="只打印不执行")

    args = parser.parse_args()
    if args.command == "stats":
        return stats(args.file)
    return rename(args.dir, args.dry_run)
```

子命令各带参数与帮助；`dest` 记录选中的命令再分发。

2. 退出码与错误处理：

```python
import sys

def stats(path):
    try:
        with open(path, encoding="utf-8") as f:
            count = sum(1 for line in f if "error" in line)
        print(f"errors={count}")
        return 0
    except FileNotFoundError:
        print(f"找不到文件: {path}", file=sys.stderr)
        return 2

if __name__ == "__main__":
    sys.exit(main())
```

成功返回 0，文件不存在返回 2；错误信息走标准错误，`sys.exit` 把退出码交给调用方。

3. 声明入口点：

```toml
[project]
name = "mytool"
version = "0.1.0"

[project.scripts]
mytool = "mypkg.cli:main"
```

安装后 PATH 出现 `mytool`，`main` 作为命令入口返回退出码。

4. 隔离安装与验证帮助：

```bash
pipx install .
mytool --help
mytool stats app.log
# 预期：隔离环境装好命令；--help 列出子命令与参数；stats 输出错误数
```

```bash
uv tool install .
# 预期：同样隔离安装，适合追求安装速度的场景
```

5. 写 README 快速开始：

```text
### 安装
pipx install .

### 统计日志错误
mytool stats app.log

### 批量改名（先彩排）
mytool rename ./files --dry-run
```

README 给可复制命令；`--dry-run` 先打印改动再实际执行。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 别人不知道怎么用 | 参数未外露、无帮助说明 | 补 argparse 参数描述与 --help 示例 |
| 安装后找不到命令 | 未声明入口点 | 检查 [project.scripts] 命令与函数映射 |
| 工具依赖污染全局环境 | 未用隔离方式安装 | 用 pipx 或 uv tool install 隔离安装 |
| 调用方无法判断成败 | 未规范退出码 | 成功 0、失败非零，按类型区分 |
| 用户看到一堆堆栈 | 异常未捕获转换为可读错误 | 捕获异常输出可读信息并返回非零 |
| 子命令参数混乱 | 未用子命令分组 | 按操作拆分子命令，各写参数与帮助 |
| 帮助文案看不懂 | 参数描述缺含义与示例 | 补默认值、用途与可复制示例 |
| 改名等操作误改文件 | 缺 dry-run 彩排 | 提供 dry-run 先打印改动范围 |

## 四、五个坑

1. **参数写死在源码里**
   现象：换个文件或目录就要改代码。
   原因：可变项未暴露成命令行参数。
   怎么避免：用 argparse 把路径、开关等做成参数，给默认值与帮助。

2. **只给源码不给入口点**
   现象：别人要记模块路径和 Python 命令才能跑。
   原因：未在 pyproject 声明 scripts 入口点。
   怎么避免：配置 [project.scripts] 映射命令到 main，安装后直接敲命令。

3. **工具依赖装进全局环境**
   现象：与其他 Python 环境依赖冲突。
   原因：工具用普通 pip 安装到全局。
   怎么避免：命令行工具用 pipx 或 uv tool install 隔离环境分发。

4. **出错直接抛堆栈给用户**
   现象：最终用户面对难懂的异常栈。
   原因：未捕获并转换错误信息。
   怎么避免：捕获异常输出可读错误到标准错误，返回非零退出码。

5. **README 与 --help 缺示例**
   现象：参数看不懂用法，要翻源码。
   原因：帮助描述和示例不全。
   怎么避免：每个参数写清含义默认值，README 给可复制的快速开始命令。

## 五、检查清单

```
[ ] 说得出脚本与工具在可重复、可安装、可解释上的差别
[ ] 会用 argparse 定义主解析器与全局参数
[ ] 会用 add_subparsers 做子命令分组与分发
[ ] 知道在 pyproject.toml 声明 [project.scripts] 入口点
[ ] 了解 pipx 与 uv tool install 的隔离分发方式
[ ] 会用退出码区分成功与不同类型失败
[ ] 能把异常捕获为可读错误并写到标准错误
[ ] 会写 --help 参数描述与默认值
[ ] 知道危险操作提供 dry-run 彩排开关
[ ] 有练习目录，敢把一个脚本加上子命令、入口点与说明文档
```
