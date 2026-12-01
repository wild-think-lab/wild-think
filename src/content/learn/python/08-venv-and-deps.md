---
title: 第 8 章 · 虚拟环境与依赖管理
module: 熟练篇
summary: 每个项目配一套独立环境，锁定依赖版本，让代码换到另一台机器也能原样跑通。
minutes: 30
---

## 一、先弄懂它是什么

想象你同时开两个厨房：A 项目要求用旧型号的锅，B 项目要换新型号。如果两间厨房共用一套锅，必有一边做不出菜。**虚拟环境**就是给每个项目单独配一间厨房，锅具（第三方包）各放各的，互不干扰。

一句话定义：虚拟环境是从系统 Python 复制出来的一个隔离目录，里面有自己的解释器副本和一套独立的第三方包，装在这里的包只服务这个项目。它不负责管理你自己写的代码版本，也不替代系统自带的 Python。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 虚拟环境 | 一个独立目录，拥有自己的解释器副本和一套独立的第三方包 |
| 包（package） | 别人写好、可被 import 进来复用的代码集合，由 pip 负责安装 |
| 依赖 | 项目运行所必需的那些包，少了它对应功能就 import 失败 |
| pip | Python 自带的包安装工具，负责下载、安装、列出、卸载第三方包 |
| requirements.txt | 把当前环境里所有包和精确版本写进的清单文件，用于在别处还原环境 |
| 版本锁定 | 用 `==` 把包固定到具体版本号，避免下次安装时拿到新版本而出错 |
| 激活（activate） | 把当前终端的 python、pip 指向这个虚拟环境的动作，提示符前会出现环境名 |

首次出现的几个说法先就地讲清：**包**就是可以被 `import` 的第三方代码；**依赖**是你的项目离不开的那些包；**激活**就是告诉当前终端"接下来用这间厨房的锅"。

## 二、动手：建环境、装包、导出清单再还原

**Step 1｜确认解释器并进入练习目录**

先确认前提：解释器在不在、当前目录对不对，避免后面把包装到错误的地方。

```bash
python3 --version
mkdir -p ~/lab/myproj && cd ~/lab/myproj
# 预期：先打印 Python 3.x.y；再进入目录，pwd 显示 ~/lab/myproj
```

若提示 `command not found`，说明解释器没装好或不在 PATH 里，先回到环境章节处理；若目录没进去，先 `pwd` 看当前位置。

**Step 2｜创建并激活虚拟环境**

用 `python3 -m venv .venv` 建环境：`-m` 表示把 venv 这个模块当成脚本运行，`.venv` 是环境目录名。

```bash
python3 -m venv .venv
source .venv/bin/activate
# 预期：命令行提示符前出现 (.venv)
```

Windows PowerShell 下激活命令是 `.venv\Scripts\Activate.ps1`。若提示符没变，说明没激活成功；先执行 `which python3`（Windows 用 `Get-Command python`），确认解释器路径指向 `.venv` 内部。

**Step 3｜安装包并核对它确实进了当前环境**

激活状态下装包，验证包只落在这个环境里，而不是写进系统目录。

```bash
pip install requests
pip list
# 预期：列表里出现 requests 及其依赖，版本号与安装时一致
```

若列表里没有刚装的包，多半是包装到了另一个解释器；先 `which pip` 核对 pip 是否来自 `.venv`。

**Step 4｜导出依赖清单，再在新环境里原样还原**

把当前环境的包和版本写进 `requirements.txt`，换到空目录重建环境并按清单还原，验证可复现。

```bash
pip freeze > requirements.txt
# 预期：requirements.txt 里每行形如 requests==2.31.0
deactivate
mkdir -p ~/lab/restore && cd ~/lab/restore
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
# 预期：pip list 列出的包与上一步完全一致
```

若还原时报 `No matching distribution found`，多半是清单里某个版本在当前 Python 版本下不存在；先对比两边 `python3 --version` 是否一致。

**Step 5｜故意弄坏一次：不激活就安装**

退出环境后直接装包，观察包装到了哪里，体会版本冲突是怎么来的。

```bash
deactivate
pip install requests
which python3
# 预期：退出环境后 which python3 指向系统 Python，包装进了系统目录
```

这样装出来的包和系统工具互相依赖，正是版本打架的根源；回到项目时永远先激活环境再装包。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `ModuleNotFoundError: No module named 'requests'` | 包没装，或装到了别的解释器里 | `python3 -m pip list` 看当前环境有没有，`which python3` 确认解释器路径 |
| `No matching distribution found` | 包名拼错、版本号不存在，或当前 Python 版本不支持 | `pip index versions 包名` 看有哪些可用版本，再核对拼写 |
| 装包时报 `Permission denied` | 在系统 Python 上直接装，目录没有写权限 | 先激活虚拟环境；不要用 sudo pip |
| 提示符前没有 `(.venv)` | 环境没激活，或新开了终端窗口激活状态已丢 | 重新执行激活命令，再用 `which python3` 核对路径 |
| 换机器后按清单安装报版本冲突 | 清单锁定的版本与新机器 Python 版本不匹配 | 对比两边 `python3 --version`，必要时放宽版本或升级 |
| 重装后行为和本机不一样 | 只手写了直接依赖，间接依赖没锁定 | 用 `pip freeze` 重新导出完整清单再交付 |

## 四、五个坑

1. **把 `.venv` 提交进代码仓库**：环境目录是从解释器复制出来的，体积大且和机器路径绑定；别人按你的目录找解释器会直接崩。应把 `.venv` 写进忽略清单，只交付 `requirements.txt`。
2. **用 `sudo pip install` 装包**：它绕过虚拟环境把包写进系统目录，系统工具自己也依赖这些库；一旦升级掉版本，可能把系统自带的包管理器弄坏，且出问题时极难定位是哪一层装的。
3. **长期不激活就开工**：终端窗口关掉再打开，激活状态不会保留；没激活时装包进系统环境，运行时又找环境内的包，就会出现"明明装了却 import 不到"。
4. **依赖清单只写直接包、不锁版本**：手写 `requests` 不带 `==`，三个月后重新安装会拉到最新版；新版接口可能已改，脚本在本机好好的，换台机器就报错。要可复现就用 `pip freeze` 锁完整版本树。
5. **多个项目共用一个虚拟环境**：项目 A 要旧版本、项目 B 要新版本，装进同一个环境必然有一个被升级弄坏；环境应按项目隔离，一个项目一个 `.venv`。

## 五、检查清单

```text
[ ] 能说出虚拟环境解决的是"多个项目包版本互相打架"的问题
[ ] 能用 python3 -m venv .venv 创建环境，并在 Linux/macOS 与 Windows 下分别找到激活命令
[ ] 激活后能从提示符或 which python3 确认当前解释器来自 .venv
[ ] 能用 pip install 装包、pip list 查看当前环境已装的包
[ ] 能用 pip freeze > requirements.txt 导出清单，再用 pip install -r 还原
[ ] 知道 .venv 不进版本库、requirements.txt 要进版本库
[ ] 能分辨 ModuleNotFoundError 是"没装"还是"装错了解释器"
[ ] 有自己的练习目录（如 ~/lab），敢删环境重建再还原一遍
```
