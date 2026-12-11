---
title: 第 7 章 · 文件读写与异常处理
module: 熟练篇
summary: 用 with 读写文件并指定编码，读写 JSON 与 CSV，学会异常接住、兜底与再抛出。
minutes: 40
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

去图书馆借书，进门先登记领一张借阅牌，看完把书还回去、牌子注销；中途出事，管理员也得保证牌子被收回。异常处理像柜台预案：碰到可预期的意外，如文件不在、格式坏了，按预案处理；碰到没想到的问题要继续上报，而不是假装没发生。文件读写是把程序数据落盘成文件、或把文件内容读回程序；异常处理是用 `try/except` 接住可预期错误、决定兜底还是继续抛出。`with` 只保证文件用完自动关闭，不保证内容写对；`except` 只该捕获知道怎么处理的错误，裸 `except` 会把真正的 Bug 一起藏起来。

### 文件句柄与 with 上下文管理器

文件句柄是打开文件后拿到的操作对象，用它读或写，用完要释放。手写 `open()` 和 `close()`，中途抛异常就跳过关闭，句柄长期不释放，跑久了报 `Too many open files`。`with open(...) as f:` 是上下文管理器写法，退出块时自动关闭文件，即使块内报错也不漏。文件操作一律走 `with`，不自己开关文件。

### 编码与文件模式

编码是文字存成字节的规则；中文文件统一显式写 `encoding="utf-8"`，不写参数时 Windows 默认可能是 GBK，读 UTF-8 文件就乱码，换台机器又变好，很难复现。文件模式分 `r` 读、`w` 写并清空、`a` 追加、`x` 不存在才创建。`w` 一打开就先清空原文件，哪怕后面写失败，原内容也已经没了；只想追加用 `a`，想不存在才创建用 `x`。二进制图片压缩包才用 `rb`，不需要编码参数。

### JSON 与 CSV 读写

JSON 是结构化文本格式，用 `json` 模块读写，键值对存配置；`ensure_ascii=False` 让中文写成中文，而不是 Unicode 转义。CSV 是逗号分列的表格文本，用内置 `csv` 模块读，别手 `split(",")`；字段里带逗号会被错切，写 CSV 时 `newline=""`，读用 `csv.DictReader` 按列名取。

### 异常的接住、兜底与再抛出

可能出错的代码放 try，匹配到的错误放 except 处理。`else` 只在 try 没抛错时执行，`finally` 无论成败都跑清理。只捕获知道怎么处理的异常类型，处理不了就 `raise` 往上交。`raise` 把异常再抛出去交给上层，而不是悄悄吞掉。别写 `except Exception: pass`，它会把文件缺失、格式坏、拼写错全吞掉，问题藏到更后面。

### 路径拼接的正确做法

目录和文件名用 `/`、`\` 硬拼，换平台分隔符就错，父目录不存在还要自己建。优先用 `pathlib.Path` 拼接路径，父目录用 `mkdir(parents=True, exist_ok=True)` 一次性建好。路径里混进不可见字符会报 embedded null byte，检查文件名和字符串来源，去掉粘贴带入的空白。

### 异常类型要对得上

不同错误对应不同类型：路径不对或父目录不存在是 `FileNotFoundError`；JSON 被改坏、多余逗号或引号不配对是 `JSONDecodeError`；配置缺字段是 `KeyError`。捕获前先分清错误类型，别用一个宽 except 盖住所有分支。读配置缺字段可改用 `get()`，先打印读到的字典核对键名。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 文件句柄 | 打开文件后拿到的操作对象，用完释放 |
| with | 退出块自动关闭文件的上下文写法 |
| 编码 | 文字存成字节的规则，显式指定 utf-8 |
| 文件模式 | r 读、w 清空写、a 追加、x 新建 |
| JSON | 结构化文本格式，json 模块读写 |
| CSV | 逗号分列表格文本，csv 模块解析 |
| try/except | 接住并处理匹配到的异常 |
| raise | 把异常再抛出交给上层 |

合格文件处理与乱猜的差别在用 with 自动关闭、编码显式、格式走模块、异常按类型接、路径用 Path：

- 合格：with 读写并指定 utf-8，JSON/CSV 走对应模块，except 只接能处理的类型，处理不了 raise，路径用 pathlib 拼。
- 不合格：自己开关文件，靠默认编码，手 split 拆 CSV，裸 except 吞错，硬拼路径字符串。

**底线：文件操作用 with 自动关闭；文本显式写 encoding=utf-8；JSON 用 json、CSV 用 csv 模块；except 只接可处理类型，否则 raise；路径用 pathlib 拼接并先建父目录。**

## 二、动手：读写一个文件，再接住一次报错

1. 写一个文本文件：

```python
with open("notes.txt", "w", encoding="utf-8") as f:
    f.write("第一行\n")
    f.write("第二行\n")
# 预期：notes.txt 被创建，里面有两行中文
```

2. 读回来逐行处理：

```python
with open("notes.txt", "r", encoding="utf-8") as f:
    for line in f:
        print(line.rstrip())
# 预期：依次打印两行，中间不多出空行
```

3. 读写 JSON 配置：

```python
import json
data = {"hosts": [{"name": "web1", "ip": "192.0.2.10"}]}
with open("cfg.json", "w", encoding="utf-8") as f:
    json.dump(data, f, ensure_ascii=False, indent=2)
with open("cfg.json", encoding="utf-8") as f:
    cfg = json.load(f)
print(cfg["hosts"][0]["ip"])   # 预期：192.0.2.10
```

4. try/except 接住错误：

```python
try:
    with open("cfg.json", encoding="utf-8") as f:
        cfg = json.load(f)
except FileNotFoundError:
    print("配置文件不存在，用默认值"); cfg = {}
except json.JSONDecodeError as e:
    print(f"配置格式坏了：{e}"); raise
else:
    print("配置读取成功")
finally:
    print("清理动作无论成败都执行")
```

5. 读写 CSV：

```python
import csv
with open("data.csv", "w", newline="", encoding="utf-8") as f:
    w = csv.writer(f)
    w.writerow(["name", "size"])
    w.writerow(["report, v2", "1024"])
with open("data.csv", newline="", encoding="utf-8") as f:
    for row in csv.DictReader(f):
        print(row["name"], row["size"])
# 预期：字段带逗号也不会被错切
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| FileNotFoundError | 文件路径不对或父目录不存在 | 核对相对路径，用 Path 确认文件在不在 |
| 中文乱码或方块 | 读写没指定 encoding | 所有文本 open 显式写 encoding=utf-8 |
| JSONDecodeError | JSON 被改坏、逗号引号不配对 | 用 json.loads 单独解析那段文本定位行 |
| KeyError 读配置 | 配置缺字段或键名拼写不一致 | 改用 get()，打印读到的字典核对键 |
| embedded null byte | 路径混进不可见字符 | 检查文件名与字符串来源，去空白 |
| CSV 字段被错切 | 用 split 而不是 csv 模块 | 改用 DictReader，写时 newline 为空 |
| 出错却没有提示 | 裸 except 把异常吞掉 | 去掉 except Exception pass，按类型处理或 raise |
| 句柄耗尽 Too many open files | 不用 with 未及时关闭 | 文件操作改走 with 上下文管理器 |

## 四、五个坑

1. **不用 with，自己开关文件**
   现象：跑久了报 Too many open files，句柄长期不释放。
   原因：中途抛异常跳过了 close。
   怎么避免：文件操作一律走 with，退出块自动关闭，报错也不漏。

2. **不写 encoding 靠默认值**
   现象：读 UTF-8 中文乱码，换台机器又变好。
   原因：不同系统终端默认编码不一致。
   怎么避免：所有文本 open 显式写 encoding=utf-8，二进制才用 rb。

3. **w 模式覆盖原文件**
   现象：写失败但原内容已经被清空丢数据。
   原因：w 一打开就先清空。
   怎么避免：确认要覆盖再用 w，追加用 a，不存在才创建用 x。

4. **裸 except 吞掉所有错误**
   现象：程序表面跑完，问题攒到更后面才爆，查都没法查。
   原因：except Exception pass 把缺失、损坏、拼写错全接住忽略。
   怎么避免：只捕获能处理的类型，处理不了 raise 往上交。

5. **手拼路径字符串**
   现象：换平台分隔符就错，父目录不存在还要自己建。
   原因：目录文件名用斜杠硬拼。
   怎么避免：优先 pathlib.Path 拼接，父目录 mkdir parents 一次性建好。

## 五、检查清单

```
[ ] 会用 with open 读写文本文件，并显式写 encoding=utf-8
[ ] 能说出 r、w、a、x 四种模式差别，知道 w 会先清空
[ ] 会用 json.dump/json.load 读写配置，知道 ensure_ascii=False 作用
[ ] 会用 csv.DictReader 读表格，不再用 split 手拆
[ ] 能写出 try/except/else/finally，说清 else 与 finally 何时执行
[ ] 知道只捕获能处理的异常，处理不了用 raise 继续抛出
[ ] 能解释裸 except 的代价，不写 except Exception pass 藏 Bug
[ ] 会用 pathlib 拼接路径并一次性建父目录
[ ] 认得 FileNotFoundError、JSONDecodeError、KeyError 各自对应场景
[ ] 在练习目录存过脚本，删配置、改坏 JSON 重跑两种分支
```
