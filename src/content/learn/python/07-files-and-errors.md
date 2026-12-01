---
title: 第 7 章 · 文件读写与异常处理
module: 熟练篇
summary: 用 with 读写文件并指定编码，读写 JSON 与 CSV，学会异常接住、兜底与再抛出。
minutes: 40
---

## 一、先弄懂它是什么

想象去图书馆借书：进门先登记领一张借阅牌（**打开文件，拿到文件句柄**），看完把书还回去、牌子注销；中途出事，管理员也得保证牌子被收回。**异常处理**则像柜台预案：碰到可预期的意外（文件不在、格式坏了）按预案处理，碰到没想到的问题要继续上报，而不是假装没发生。

一句话定义：文件读写是把程序里的数据落盘成文件、或把文件内容读回程序；异常处理是用 `try/except` 接住可预期的错误、决定兜底还是继续抛出。边界：`with` 只保证文件用完自动关闭，不保证内容写对；`except` 只该捕获你知道怎么处理的错误，裸 `except` 会把真正的 Bug 一起藏起来。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 文件句柄 | 打开文件后拿到的操作对象，用它读或写，用完要释放 |
| with 上下文管理器 | `with open(...) as f:` 写法，退出块时自动关闭文件 |
| 编码 | 文字存成字节的规则；中文文件统一显式写 `encoding="utf-8"` |
| 文件模式 | `r` 读、`w` 写并清空、`a` 追加、`x` 不存在才创建 |
| JSON | 结构化文本格式，用 `json` 模块读写，键值对存配置 |
| CSV | 逗号分列的表格文本，用内置 `csv` 模块读，别手 `split(",")` |
| 异常 | 程序出错时抛出的错误对象，带类型和报错信息 |
| try / except | 可能出错的代码放 try，匹配到的错误放 except 处理 |
| raise | 把异常再抛出去交给上层，而不是悄悄吞掉 |
| finally | 无论是否报错都执行的清理块；`with` 已覆盖文件场景 |

## 二、动手：读写一个文件，再接住一次报错

**Step 1｜写一个文本文件**

```python
# 先 mkdir -p ~/py-lab && cd ~/py-lab，再把本片段存成 files.py
with open("notes.txt", "w", encoding="utf-8") as f:
    f.write("第一行\n"); f.write("第二行\n")
# 预期：notes.txt 被创建，里面有两行中文
```

报 `FileNotFoundError` 先看父目录存不存在；`w` 模式一打开就先清空原文件，覆盖前确认这就是要写的文件。

**Step 2｜读回来，逐行处理**

```python
with open("notes.txt", "r", encoding="utf-8") as f:
    for line in f:
        print(line.rstrip())    # rstrip 去掉行尾换行
# 预期：依次打印 第一行、第二行，中间不多出空行
```

中文乱码或方块，先查 `encoding`：不写参数时 Windows 默认可能是 GBK，读 UTF-8 文件就乱码。所有文本操作都显式写 `encoding="utf-8"`。

**Step 3｜读写 JSON 配置**

```python
import json
data = {"hosts": [{"name": "web1", "ip": "192.0.2.10"}]}
with open("cfg.json", "w", encoding="utf-8") as f:
    json.dump(data, f, ensure_ascii=False, indent=2)
with open("cfg.json", encoding="utf-8") as f:
    cfg = json.load(f)
print(cfg["hosts"][0]["ip"])   # 预期：192.0.2.10
```

`ensure_ascii=False` 让中文写成中文，而不是 `\u4f60\u597d` 转义。文件被手改坏时会抛 `JSONDecodeError`，下一步接住它。

**Step 4｜try/except 接住错误，再读 CSV**

```python
try:
    with open("cfg.json", encoding="utf-8") as f:
        cfg = json.load(f)
except FileNotFoundError:
    print("配置文件不存在，用默认值"); cfg = {}
except json.JSONDecodeError as e:
    print(f"配置格式坏了：{e}"); raise   # 真问题不能悄悄吞掉
else:
    print("配置读取成功")
finally:
    print("清理动作无论成败都执行")
# 预期：文件正常走 else；删掉 cfg.json 重跑，走 FileNotFoundError 兜底

import csv
with open("data.csv", "w", newline="", encoding="utf-8") as f:
    w = csv.writer(f); w.writerow(["name", "size"]); w.writerow(["report, v2", "1024"])
with open("data.csv", newline="", encoding="utf-8") as f:
    for row in csv.DictReader(f):
        print(row["name"], row["size"])
# 预期：字段里带逗号也不会被错切，打印 report, v2 1024
```

`else` 只在 `try` 没抛错时执行，`finally` 无论成败都跑。别写 `except Exception: pass`，它会把文件缺失、格式坏、拼写错全吞掉，问题藏到更后面。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `FileNotFoundError` | 文件路径不对，或父目录不存在 | `pwd` 与相对路径，`Path(...).exists()` 确认文件在不在 |
| 中文乱码 / 方块 | 读写没指定 `encoding`，编码规则不一致 | 所有文本 `open` 显式写 `encoding="utf-8"` |
| `JSONDecodeError` | JSON 被改坏、多余逗号或引号不配对 | 在 REPL 用 `json.loads` 单独解析那段文本定位行 |
| `KeyError` 读配置 | 配置缺字段，或键名拼写不一致 | 改用 `get()`，先打印读到的字典核对键 |
| `ValueError: embedded null byte` | 路径里混进不可见字符 | 检查文件名和字符串来源，去掉粘贴带入的空白 |
| CSV 字段被错切 | 用了 `split(",")` 而不是 `csv` 模块 | 改用 `csv.DictReader`，写时 `newline=""` |
| 脚本出错却没有任何提示 | 裸 `except` 把异常吞掉 | 去掉 `except Exception: pass`，按类型分别处理或 `raise` |

## 四、五个坑

1. **不用 `with`，自己开关文件**：手写 `open()` 和 `close()`，中途抛异常就跳过关闭，文件句柄长期不释放，跑久了报 `Too many open files`。文件操作一律走 `with`，退出块自动关闭，报错也不漏。

2. **不写 `encoding` 靠默认值**：不同系统、终端默认编码不一样，读 UTF-8 中文就乱码，换台机器又变好，很难复现。所有文本 `open` 都显式写 `encoding="utf-8"`；二进制图片压缩包才用 `rb`，不需要编码参数。

3. **`w` 模式覆盖原文件**：`w` 一打开就先清空，哪怕后面写失败，原内容也已经没了，误操作丢数据。确认要覆盖再用 `w`；只想追加用 `a`；想"不存在才创建、存在就报错"用 `x`。

4. **裸 `except` 吞掉所有错误**：`except Exception: pass` 会把文件缺失、格式损坏、拼写错误、类型错误全接住再忽略，程序表面照常跑完，问题攒到更后面才爆，查都没法查。只捕获知道怎么处理的类型，处理不了就 `raise` 往上交。

5. **手拼路径字符串**：目录和文件名用 `/`、`\` 硬拼，换平台分隔符就错，父目录不存在还要自己建。优先用 `pathlib.Path`：`Path("~/lab").expanduser() / "out" / "a.txt"`，父目录用 `mkdir(parents=True, exist_ok=True)` 一次性建好。

## 五、检查清单

```text
[ ] 会用 with open 读写文本文件，并显式写 encoding="utf-8"
[ ] 能说出 r、w、a、x 四种模式的差别，知道 w 会先清空文件
[ ] 会用 json.dump / json.load 读写配置，知道 ensure_ascii=False 的作用
[ ] 会用 csv.DictReader 读表格，不再用 split(",") 手拆
[ ] 能写出 try/except/else/finally，说出 else 与 finally 各自何时执行
[ ] 知道只捕获能处理的异常，处理不了用 raise 继续抛出
[ ] 能解释裸 except 的代价，不会写 except Exception: pass 藏 Bug
[ ] 在 ~/py-lab 存过 files.py，删过配置文件、改坏 JSON 重跑两种分支
```
