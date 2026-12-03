---
title: 第 2 章 · 装环境：解释器、编辑器、第一次运行
module: 入门篇
summary: 讲清解释器、PATH 与编辑器怎么配合，装好后用命令逐项验证，第一次写代码不卡在环境上。
minutes: 30
---

## 一、先弄懂它是什么

想象开一家小饭馆：后厨做菜是**解释器（真正执行代码的程序）**，贴配方单的地方是**编辑器（写代码文本的程序）**，门岗还得知道后厨在哪条街——这条地址就是 **PATH（系统查找命令时依次翻的目录列表）**。环境要解决的就是这三样东西配不配得起来。这一章讲多版本共存、虚拟环境、依赖锁定与运行方式；语言本质在 Python 是什么那一章，流程控制在控制流那一章，这里不展开。

### 版本管理与多版本共存

一台机器可能需要多个 Python 版本：老项目要 3.10，新项目用 3.12。直接装系统包容易互相覆盖，用版本管理器隔离各版本解释器。

```
pyenv：按目录切换 Python 版本，各版本解释器独立安装
系统 python：包管理器维护，系统工具可能依赖，不要随意改软链接
```

判据：`which python3` 与 `python3 --version` 对上当前用的是哪一套；版本对不上时先确认命令路径，而不是先改代码。

### venv 创建与激活

虚拟环境给单个项目隔离依赖，不同项目的包互不干扰。

```
python3 -m venv .venv        # 在项目目录建 .venv
source .venv/bin/activate    # Linux/macOS 激活
.venv\Scripts\activate       # Windows PowerShell 激活
deactivate                   # 退出当前环境
```

判据：激活后命令行前缀出现环境名，`python3 -m pip list` 只列出本环境装的包；不激活时直接跑脚本，用的仍是系统解释器。

### pip 与依赖锁定文件

```
pip install requests：装当前环境的包
pip freeze > requirements.txt：导出当前依赖版本清单
pip install -r requirements.txt：按清单在新环境复装
```

判据：可复现的项目要把锁定清单提交进仓库；只记库名不记版本，换机器装到新版本可能行为不一致。生产环境优先按锁定清单安装。

### 为什么 `python -m` 优于直接跑脚本

```
python3 -m pip：以模块方式调用，绑定当前解释器对应的 pip
python3 script.py：直接跑脚本，shebang 与 PATH 决定用哪个解释器
```

判据：用 `python3 -m pip` 能保证包装进当前这个解释器；直接敲 `pip` 可能指向另一套 Python，出现"明明装了却找不到"。跑库提供的命令行入口时同理优先 `-m`。

### 常见 PATH 问题

```
解释器不在 PATH：命令行报找不到，重装时勾选 Add to PATH 或补环境变量
脚本找不到文件：当前工作目录不在脚本所在位置
包装到另一版本：pip 与 python 不是同一套环境
```

判据：环境类问题先查命令在不在、文件在不在、目录对不对，再怀疑代码。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 解释器 | 执行 Python 代码的程序，Linux/macOS 常 `python3`，Windows 常 `python` |
| PATH | 系统找命令时依次翻的目录列表 |
| venv | 给单个项目隔离依赖的虚拟环境 |
| pip | Python 包管理器，装第三方库 |
| 锁定文件 | 记录依赖与版本的清单，保证环境可复现 |
| 脚本文件 | 代码存成 `.py` 再交解释器跑，正式写法 |

一套合格的环境搭建与一套不合格的，差别在版本隔离、环境独立、依赖可复现、运行方式稳：

- 合格：多版本用版本管理器隔离，项目走 venv，依赖锁定进清单，包用 `python -m pip` 安装，PATH 问题先查命令路径。
- 不合格：系统 Python 全局装一堆包，多版本互相覆盖，无锁定清单，pip 与解释器混用，漏勾 PATH，错误目录跑脚本。

**底线：多版本用版本管理器隔离；项目依赖进 venv；依赖版本锁定进清单；装包用 `python -m pip`；环境问题先查命令路径与目录。**

## 二、动手：把环境装好并跑通第一行

1. 看现有环境与版本：

```bash
python3 --version
# 预期：打印 3.10 以上版本号；command not found 就是没装或不在 PATH
which python3
# 预期：打印当前解释器路径，核对版本与路径一致
```

Windows PowerShell 命令名是 `python`；版本还是 2.x 时统一只用 3.x，不改系统软链接。

2. 安装解释器与 venv 支持：

```bash
# Ubuntu / Debian
sudo apt update && sudo apt install -y python3 python3-pip python3-venv
# Rocky / CentOS
sudo dnf install -y python3 python3-pip
```

Windows 官网下载 3.10 以上安装包，第一屏勾选 `Add python.exe to PATH`，装完新开终端。

3. 为项目建虚拟环境并激活：

```bash
mkdir -p ~/py-lab && cd ~/py-lab
python3 -m venv .venv
source .venv/bin/activate    # Windows: .venv\Scripts\activate
python3 -m pip --version
# 预期：pip 版本与路径都指向 .venv 内的解释器
```

报 `No module named venv`，Ubuntu 下补装 `python3-venv` 再重跑。

4. 装包并锁定依赖：

```bash
python3 -m pip install requests
python3 -m pip freeze > requirements.txt
cat requirements.txt
# 预期：清单里出现 requests 及其依赖与固定版本号
```

新机器复装：`python3 -m pip install -r requirements.txt`。

5. 写第一个脚本并跑通：

```bash
cat > hello.py <<'EOF'
name = "小明"
print(f"hello, {name}")
EOF
python3 hello.py
# 预期：输出 hello, 小明
```

故意再跑一次：`cd /tmp && python3 hello.py`，预期 `can't open file ... No such file or directory`，报错路径就是解释器实际去找文件的位置。

**演练要求**：确认解释器版本与路径；会建并激活 venv；用 `python -m pip` 装包；能导出锁定清单并复装；知道 `-m` 绑定当前解释器；读懂找不到文件报错先查目录。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| command not found / 不是内部或外部命令 | 解释器没装或没进 PATH | 重装勾选 Add to PATH，重开终端验版本 |
| `python` 指向 2.x，`python3` 才是 3.x | 历史命令名冲突 | Linux 用 python3、Windows 用 python，不改系统软链接 |
| `No module named pip` | 装了解释器没装包管理器 | `python3 -m ensurepip` 或装 python3-pip |
| `No module named venv` | 发行版把 venv 拆成独立包 | Ubuntu 补装 python3-venv 重跑 |
| 库装了仍 ModuleNotFoundError | 包装到另一个 Python 版本 | `python3 -m pip list` 看当前解释器实际装了什么 |
| 新机器装到新版本行为变了 | 缺锁定清单，版本未固定 | requirements.txt 是否提交并按清单安装 |
| can't open file 'hello.py' | 当前目录不在脚本位置 | `pwd` 确认目录，cd 到脚本所在位置 |
| 激活 venv 后仍用系统包 | 环境未真正激活 | 命令行前缀与 pip 路径是否指向 .venv |

## 四、五个坑

1. **安装时漏勾 PATH**
   现象：解释器装上了，命令行却报找不到。
   原因：漏勾 Add to PATH，系统在 PATH 里找不到命令。
   怎么避免：安装时勾选，事后改环境变量易错，必要时重装一次并勾选。

2. **`python` 与 `python3` 混用**
   现象：包装到 3.x、运行用 2.x，明明装了却找不到模块。
   原因：两个命令指向不同解释器。
   怎么避免：固定一个命令名贯穿，排错先确认敲的是哪一个。

3. **一开始就装一堆库**
   现象：版本冲突、环境混乱。
   原因：教程里的包一口气全装上。
   怎么避免：第一阶段只用标准库，真正需要某功能时再装并进锁定清单。

4. **全局环境装项目依赖**
   现象：不同项目包版本互相冲突，卸一个影响另一个。
   原因：没用 venv 隔离，都装进系统解释器。
   怎么避免：每个项目建 venv，依赖装在环境内，锁定清单随项目走。

5. **在错误目录下运行脚本**
   现象：解释器报找不到文件。
   原因：解释器只认当前工作目录下的相对路径。
   怎么避免：跑前先 `pwd` 确认位置，文件名保持英文无空格。

## 五、检查清单

```
[ ] python3 --version（Windows 为 python）确认是 3.10 以上
[ ] 知道 PATH 是什么，找不到命令先查命令路径
[ ] 多版本用版本管理器或 venv 隔离，不改系统软链接
[ ] 会建 venv 并激活，确认 pip 路径指向环境内
[ ] 用 python3 -m pip 安装，绑定当前解释器
[ ] 会用 pip freeze 导出锁定清单并按清单复装
[ ] 知道 python -m 跑模块优于直接敲脚本命令
[ ] 能新建 ~/py-lab 写出 hello.py 跑通预期输出
[ ] 读懂 can't open file 报错：先查目录和文件名
[ ] 文件名保持英文无空格，有独立练习目录
```
