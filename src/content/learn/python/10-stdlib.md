---
title: 第 10 章 · 常用标准库：别再手写轮子
module: 熟练篇
summary: 掌握常用标准库的正确写法：路径、JSON、时间处理，不再为常规需求重复造轮子。
minutes: 35
---

## 一、先弄懂它是什么

想象家里的工具箱：螺丝刀、卷尺、剪刀出厂就配好，不用自己打铁做一把。**标准库**就是 Python 随安装一起带来的这套工具箱，处理文件路径、时间、JSON 这类通用活，`import` 就能用，不用再去网上下载。

一句话定义：标准库是随 Python 一起安装、无需 pip 下载的内置模块；它只提供文件、时间、JSON 这类通用能力，不替你判断业务规则对不对。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 模块 | 一个 `.py` 文件，里面装着一组相关函数和数据，用 `import` 引入 |
| 标准库 | 随 Python 安装自带的模块集合，不用 pip 下载 |
| pathlib | 用对象方式处理文件路径的模块，跨平台拼接路径 |
| os | 提供操作系统层面接口的模块，如取当前目录、列目录 |
| sys | 解释器相关信息的模块，如命令行参数、退出状态 |
| datetime | 处理日期与时间的模块，负责解析、格式化、时间加减 |
| json | 读写 JSON 文本的模块，在字典与 JSON 字符串之间转换 |
| 时区感知（aware） | 带时区信息的时间对象；不带时区的叫 naive，跨时区容易错乱 |

首次出现的说法先就地讲清：**naive 时间**就是没写属于哪个时区的时间，机器一换就对不上；**aware 时间**则明确标注了时区。

## 二、动手：路径、JSON、时间各跑一遍

**Step 1｜确认这些模块都能直接导入**

标准库不用安装，先验证五个模块在当前解释器里都能引入。

```bash
python3 -c "import os, sys, json, datetime; from pathlib import Path; print('ok')"
# 预期：打印 ok
```

若报 `ModuleNotFoundError`，说明当前解释器安装不完整或用错了解释器；先 `which python3` 核对路径。

**Step 2｜用 pathlib 拼接路径并建目录**

路径不要用字符串手拼分隔符，交给 pathlib 的 `/` 操作符，换系统也不会错。

```python
from pathlib import Path

p = Path("~/lab") / "reports"
p.mkdir(parents=True, exist_ok=True)
print(p.exists())
# 预期：True；reports 目录被建好
```

若目录没建成，先看 `parents=True` 是否带上（父目录不存在时一并创建），以及当前目录有没有写权限。

**Step 3｜读写 JSON 文件**

把字典写成 JSON 文本，再读回来；中文要保留、编码要显式指定。

```python
import json
from pathlib import Path

cfg = {"name": "demo", "level": 3}
Path("cfg.json").write_text(
    json.dumps(cfg, ensure_ascii=False, indent=2),
    encoding="utf-8")
back = json.loads(Path("cfg.json").read_text(encoding="utf-8"))
print(back["name"])
# 预期：demo
```

若中文变成 `\uXXXX`，是 dumps 没加 `ensure_ascii=False`；若读文件抛 `UnicodeDecodeError`，是读写时漏了 `encoding="utf-8"`。

**Step 4｜用 datetime 取时间并做加减**

存储时间先带上 UTC 时区，展示时再格式化，避免跨时区差几小时。

```python
from datetime import datetime, timezone, timedelta

now = datetime.now(timezone.utc)
print(now.strftime("%Y-%m-%d %H:%M:%S"))
print(now - timedelta(days=1))
# 预期：打印当前 UTC 时间与前一天的同一时刻
```

若比对出来差 8 小时，多半是用了不带时区的本地时间；检查 `datetime.now()` 是否传了 `timezone.utc`。

**Step 5｜看 sys 与 os 的常用项**

脚本拿到命令行参数、知道自己跑在哪个目录，是工具化的起点。

```python
import sys, os

print(sys.argv)
print(os.getcwd())
# 预期：argv 是命令行参数列表；getcwd 是当前工作目录
```

`sys.argv` 第一个元素永远是脚本名，后面才是传入的参数；若取不到预期参数，先打印整个列表核对顺序。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `FileNotFoundError` | 文件路径不对，或目录还没建 | Path 拼出的完整路径、mkdir 是否执行 |
| `UnicodeDecodeError` 或中文乱码 | 读写没指定 `encoding="utf-8"` | open、read_text、write_text 的 encoding 参数 |
| JSON 里中文变成 `\uXXXX` | dumps 用了默认 `ensure_ascii=True` | dumps 加上 `ensure_ascii=False` |
| 时间跨时区比对差几小时 | 存了不带时区的 naive 时间 | datetime 是否带 `timezone.utc` |
| 取 JSON 字段报 `KeyError` | 字段不存在或拼写不一致 | 先打印整个字典核对键名 |
| 路径在 Windows 与 Linux 表现不一致 | 用字符串手拼路径分隔符 | 改用 Path，用 `/` 拼接路径 |

## 四、五个坑

1. **读写文件不指定 encoding**：Windows 默认编码不是 UTF-8，中文读写会乱码或抛 `UnicodeDecodeError`。`open`、`read_text`、`write_text` 都要显式写 `encoding="utf-8"`。
2. **用字符串拼路径**：手写 `"dir" + "/" + name"` 在 Linux 能用，到 Windows 分隔符不同就出错。路径交给 pathlib 的 `/` 拼接，目录创建用 `mkdir(parents=True, exist_ok=True)`。
3. **存数据库用不带时区的本地时间**：`datetime.now()` 是 naive 时间，换台机器或跨时区比较就差几个小时。存储用 UTC aware 时间，展示时再转本地。
4. **JSON 转存中文依赖默认参数**：默认 `ensure_ascii=True` 把中文转成 `\uXXXX`，人读不了、体积也更大。对外文件一律 `ensure_ascii=False`，并带上缩进方便核对。
5. **指望标准库替你做业务校验**：标准库只给通用能力，字段是否齐全、数值是否合法仍要自己判断；不要以为 json 读成功就代表数据没问题。

## 五、检查清单

```text
[ ] 知道标准库随 Python 自带，import 即可用，不用 pip 下载
[ ] 能用 pathlib 的 / 拼接路径，并用 mkdir 建好父目录
[ ] 能用 json.dumps / json.loads 在字典与 JSON 文本间转换，中文不乱码
[ ] 读写文件时记得显式传 encoding="utf-8"
[ ] 能用 datetime 取 UTC 时间、格式化字符串、做天数加减
[ ] 能分清 naive 时间与带时区的 aware 时间
[ ] 知道 sys.argv 是命令行参数列表、os.getcwd 是当前目录
[ ] 有自己的练习目录（如 ~/lab），敢删掉生成的文件再跑一遍
```
