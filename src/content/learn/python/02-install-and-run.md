---
title: 第 2 章 · 装环境：解释器、编辑器、第一次运行
module: 入门篇
summary: 讲清解释器、PATH 与编辑器怎么配合，装好后用命令逐项验证，第一次写代码不卡在环境上。
minutes: 30
---

## 一、先弄懂它是什么

想象开一家小饭馆：后厨做菜是**解释器（真正执行代码的程序）**，贴配方单的地方是**编辑器（写代码文本的程序）**，门岗还得知道后厨在哪条街——这条地址就是 **PATH（系统查找命令时依次翻的目录列表）**。环境要解决的就是这三样东西配不配得起来。

一句话定义：Python 环境是"解释器 + 编辑器 + 包管理器"，只负责让代码能被找到、能被执行；它不替你把逻辑写对，也不保证代码没有 Bug。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 解释器 | 执行 Python 代码的程序，Linux/macOS 命令名通常是 `python3`，Windows 是 `python` |
| PATH | 系统找命令时依次翻的目录列表；解释器不在列表里，命令行就报找不到 |
| pip / pip3 | Python 自带的包管理器，用来安装第三方库，本章先确认它在 |
| 编辑器 | 写代码文本的程序，VS Code 免费跨平台、插件全，本课程统一用它 |
| REPL | 敲一行立刻算一行的交互模式，临时试算最方便 |
| 脚本文件 | 把代码存成 `.py` 文件再交给解释器跑，是正式写法 |
| venv | 给单个项目隔离依赖的虚拟环境，第 8 章细讲，本章只验证可用 |

## 二、动手：把环境装好并跑通第一行

**Step 1｜先看现有环境有没有残留**

```bash
python3 --version
# 预期：打印 3.10 以上版本号；提示 command not found 就是没装或不在 PATH
# Windows PowerShell 上命令名是 python，不是 python3
```

看到找不到命令先往下装，别急着改代码；若版本还是 2.x，统一只用 3.x，不要碰 2.x。

**Step 2｜安装解释器**

```bash
# Ubuntu / Debian
sudo apt update && sudo apt install -y python3 python3-pip python3-venv
# Rocky / CentOS
sudo dnf install -y python3 python3-pip
```

Windows 上到 Python 官网下载 3.10 以上安装包，第一屏**必须勾选 `Add python.exe to PATH`** 再安装，装完新开一个终端。`apt` 找不到包就先 `sudo apt update`；不要把系统 `python` 软链接改到 `python3`，系统工具还依赖旧路径。

**Step 3｜装完逐项验证四件事**

```bash
python3 --version            # 预期：打印版本号，解释器在
python3 -m pip --version     # 预期：打印 pip 版本与路径，包管理器在
python3 -c "print('ok')"     # 预期：输出 ok，解释器能执行代码
python3 -m venv /tmp/vtest && rm -rf /tmp/vtest
# 预期：无报错，venv 模块可用（第 8 章要用）
```

第四条若报 `No module named venv`，Ubuntu 下补装 `python3-venv`，再重跑这条命令。

**Step 4｜写第一个脚本，并读懂找不到文件的报错**

```bash
mkdir -p ~/py-lab && cd ~/py-lab
cat > hello.py <<'EOF'
name = "小明"
print(f"hello, {name}")
EOF
python3 hello.py
# 预期：输出 hello, 小明
```

故意再跑一次：`cd /tmp && python3 hello.py`，预期看到 `can't open file ... No such file or directory`。报错里的路径就是解释器实际去找文件的位置；环境类问题先查命令在不在、文件在不在、目录对不对，再怀疑代码。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `command not found` / `不是内部或外部命令` | 解释器没装，或装了但没进 PATH | 重装勾选 Add to PATH，重开终端后再验 `python3 --version` |
| `python` 指向 2.x，`python3` 才是 3.x | 历史遗留的命令名冲突 | Linux 用 `python3`、Windows 用 `python`，不改系统软链接 |
| `No module named pip` | 装了解释器但没装包管理器 | `python3 -m ensurepip`，或 Ubuntu 装 `python3-pip` |
| `No module named venv` | 发行版把 venv 拆成独立包 | Ubuntu 补装 `python3-venv`，重跑 Step 3 第四条 |
| `can't open file 'hello.py'` | 当前目录不在脚本所在位置 | `pwd` 确认目录，`cd ~/py-lab` 后再运行 |
| 库装了仍 `ModuleNotFoundError` | 包装到了另一个 Python 版本 | `python3 -m pip list` 看当前解释器实际装了什么 |
| 中文文件名或空格导致报错 | 文件名含中文、空格或特殊字符 | 文件名一律英文无空格，如 `~/py-lab` |

## 四、五个坑

1. **安装时漏勾 PATH**：这个勾选决定系统能不能在任意目录找到 `python`。漏勾后解释器其实装上了，命令行却报找不到；事后改环境变量容易配错，最省事是重装一次并勾选它。

2. **`python` 与 `python3` 混用**：两个命令可能指向不同版本，包装到 3.x、运行用 2.x，就会"明明装了却找不到模块"。固定一个命令名贯穿全程，排错先确认敲的是哪一个。

3. **一开始就装一堆库**：新人容易把教程里的包一口气全装上，结果版本冲突、环境混乱。第一阶段只用标准库和解释器本身，真正需要某个功能时再装。

4. **在错误目录下运行脚本**：解释器只认当前工作目录下的相对路径，脚本放在 `~/py-lab`、终端停在 `/tmp`，自然报找不到。每次跑前先 `pwd` 确认位置。

5. **改完文件没保存就运行**：保存前运行看到的还是旧内容，于是反复怀疑逻辑。养成"先保存、再运行"的习惯，vim 里记得 `:w`。

## 五、检查清单

```text
[ ] python3 --version（Windows 为 python）能确认解释器是 3.10 以上版本
[ ] 知道 PATH 是什么，能说出找不到命令先查哪一处
[ ] python3 -m pip --version 能确认包管理器在当前解释器里可用
[ ] 验证过 venv 模块可用，知道它给单个项目隔离依赖
[ ] 能新建 ~/py-lab，写出 hello.py 并用命令跑通看到预期输出
[ ] 读懂 can't open file 这类报错：先查目录和文件名，而不是先改代码
[ ] 知道 Linux 用 python3、Windows 用 python，不会去改系统软链接
[ ] 有自己的练习目录 ~/py-lab，敢改敢删，文件名保持英文无空格
```
