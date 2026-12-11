---
title: 第 8 章 · 虚拟环境与依赖管理
module: 熟练篇
summary: 每个项目配一套独立环境，锁定依赖版本，让代码换到另一台机器也能原样跑通。
minutes: 30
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

多个项目共用一套全局 Python 环境，会出现版本互相牵制：A 项目要旧版库，B 项目要新版，装到一起就冲突。虚拟环境给每个项目一套独立的解释器与包目录，互不干扰；依赖清单锁定版本，换机器能原样还原。这一章讲 venv 创建激活、导出与还原清单、版本约束写法、冲突排查，以及 `python -m` 与 PATH 的常见坑。Python 语法与类型在对应章节，测试在测试章节。

### 为什么需要独立环境

全局环境所有项目共用包目录，升级一个包可能打破另一个项目。虚拟环境在项目目录下建独立副本，包装进这个目录，删除环境不影响全局。多项目并行时，每个项目一套环境是默认做法。

### venv 创建与激活

```
python -m venv .venv：在项目下创建虚拟环境
激活：Windows 用 .venv\Scripts\activate，Linux 用 source .venv/bin/activate
退出：deactivate
```

激活后命令行前缀出现环境名，`pip` 与 `python` 都指向环境内；没激活时装包可能落到全局，要先用解释器路径确认当前环境。

### 导出与还原清单

```
pip freeze > requirements.txt：把当前环境包与版本导出清单
pip install -r requirements.txt：按清单在新环境还原
```

清单是环境快照；换机器先建环境、激活、再按清单安装。提交代码时忽略环境目录本身，只保留清单文件。

### 版本约束写法

```
== 精确版本：锁定完全相同版本
>= 最低版本：允许新版但不低于下限
~= 兼容版本：限制大版本内升级
无版本：不锁版本，还原时可能装到新版行为变化
```

可复现优先用精确或兼容约束；过宽的下限约束在新机器上可能拉到不兼容新版。开发与运行依赖可以分两份清单，测试、lint 等工具不混进运行环境；换环境时按用途安装对应清单，避免线上多出不必要的包。

### 依赖冲突排查

多个包要求同一库的不同版本时，安装解析报冲突。`pip check` 检查已装环境的依赖是否满足。排查顺序：先看冲突双方各自要求的版本范围，协调可共存的版本，必要时升级或降级其中一方；不要装完跑不起来才发现缺依赖。

### python -m 与 PATH 的坑

用 `python -m pip` 而不是直接 `pip`，能确保装到当前 `python` 对应的环境；直接调用 `pip` 可能命中 PATH 里另一个解释器的 pip。命令前确认 `which python` 与 `which pip` 指向同一环境；PATH 里残留旧路径会导致激活后仍用错解释器。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 虚拟环境 | 项目独立的解释器与包目录 |
| venv | Python 自带创建环境的模块 |
| 激活 | 把环境解释器与包目录加入当前会话 |
| requirements.txt | 依赖包与版本清单 |
| 版本约束 | 限定可安装的版本范围 |
| 依赖冲突 | 同库不同版本要求互斥 |
| pip check | 检查已装依赖是否满足 |
| PATH | 命令查找的目录顺序 |

合格环境管理与全局乱装的差别在每项目独立、清单锁定、约束明确、冲突先查、解释器对得上：

- 合格：项目下建 venv 激活后装包，导出清单锁版本，约束写清范围，冲突用 pip check 核对，python -m 确认解释器。
- 不合格：全局装包，清单不锁版本，冲突强装，pip 与 python 指向不同解释器。

**底线：每项目一套 venv；激活后再装包；清单锁版本可还原；约束按可复现选择；冲突先看版本范围；用 python -m 保证装到当前解释器。**

## 二、动手：建环境、装包、导出清单再还原

1. 创建并激活环境：

```bash
python -m venv .venv
# Windows
.venv\Scripts\activate
# Linux
source .venv/bin/activate
# 预期：前缀出现 (.venv)；python 与 pip 指向环境内
```

2. 安装包并确认来源：

```bash
python -m pip install requests
python -m pip show requests
# 预期：包装进当前环境；show 查看版本与安装位置
```

用 `python -m pip` 避免调用到其他解释器的 pip。

3. 导出依赖清单：

```bash
python -m pip freeze > requirements.txt
# 预期：生成包名加版本的清单；提交该文件，忽略 .venv 目录
```

4. 新环境还原：

```bash
python -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
# 预期：按清单装回相同版本；换机器可复现环境
```

5. 检查依赖一致性：

```bash
python -m pip check
# 预期：无输出表示已装依赖满足；报错列出缺失或版本不符的包
```

```bash
which python
which pip
# 预期：两者都指向当前激活环境；不一致说明 PATH 残留或未激活
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 装包落到全局环境 | 环境未激活或 pip 指向别处 | 确认激活前缀，用 python -m pip 安装 |
| 换机器跑不起来 | 依赖未导出清单或版本未锁 | 核对 requirements.txt 是否提交并还原 |
| 新机器装到不兼容新版 | 版本约束过宽无锁定 | 检查约束写法，用精确或兼容版本 |
| 安装报依赖冲突 | 同库不同版本要求互斥 | 看双方版本范围，协调可共存版本 |
| pip check 报缺失依赖 | 已装环境未满足要求 | 按提示补装或调整版本 |
| 激活后仍用旧解释器 | PATH 残留旧路径 | 核对 which python 与 pip 指向环境内 |
| 环境目录被提交进仓库 | 未忽略 venv 目录 | 忽略 .venv，只保留清单文件 |
| 删除环境后全局缺包 | 包装在了环境内而非全局 | 理解环境隔离，全局与环境分开 |

## 四、五个坑

1. **不建环境全局装包**
   现象：项目间包版本互相牵制，升一个坏一个。
   原因：共用全局包目录。
   怎么避免：每个项目建独立 venv，激活后再装。

2. **清单不锁版本**
   现象：新机器还原时装到新版，行为变化报错。
   原因：requirements 未写版本或约束过宽。
   怎么避免：用精确或兼容约束锁定，保证可复现。

3. **直接用 pip 而非 python -m pip**
   现象：包装到了另一个解释器环境。
   原因：PATH 里 pip 与当前 python 不对应。
   怎么避免：统一 `python -m pip`，装前核对解释器路径。

4. **依赖冲突强行装过**
   现象：装完运行报模块版本不符。
   原因：未协调版本就忽略冲突安装。
   怎么避免：pip check 核对，协调双方可共存版本后再装。

5. **把环境目录提交仓库**
   现象：仓库臃肿，跨平台路径出错。
   原因：未忽略 venv 目录。
   怎么避免：忽略环境目录，只提交依赖清单。

## 五、检查清单

```
[ ] 理解多项目共用全局环境会版本冲突
[ ] 会用 python -m venv 创建项目虚拟环境
[ ] 会在 Windows 与 Linux 分别激活并退出环境
[ ] 理解激活后 python 与 pip 指向环境内
[ ] 会用 pip freeze 导出依赖清单
[ ] 会用 pip install -r 按清单还原环境
[ ] 认得 ==、>=、~= 版本约束的差别
[ ] 会用 pip check 排查依赖缺失与版本不符
[ ] 知道用 python -m pip 并核对 PATH 指向
[ ] 有练习目录，敢建环境、装包、导出清单并在新环境还原
```
