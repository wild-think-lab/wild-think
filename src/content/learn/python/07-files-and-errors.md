---
title: 第 7 章 · 文件读写与异常处理（手把手）
module: 熟练篇
summary: 从 with 写读一个文本文件开始，逐步处理编码、逐行读大文件、读写 JSON 与 CSV，再把崩溃改成可重试、可兜底的异常结构。
minutes: 75
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

- **Python 3.10+**：`python3 -V`
- **工作目录**：`mkdir -p ~/py-lab && cd ~/py-lab`
- **一个可写目录**：本章会创建 `data/` 放测试文件

```bash
cd ~/py-lab
python3 -V
mkdir -p data
# 预期：Python 3.10+，data 目录已建
```

**没装 Python：**

```bash
# Ubuntu / Debian
sudo apt update && sudo apt install -y python3 python3-venv

# Rocky / Alma 9
sudo dnf install -y python3.12

# 虚拟环境
python3 -m venv .venv && source .venv/bin/activate
```

Windows：`py -3 -m venv .venv`，激活 `.venv\Scripts\activate`，命令里 `python3` 换成 `python`。

## 一、先弄懂：文件、编码、异常三件事

### 打开文件的两种方式

```python
f = open("a.txt")       # 手动关，容易忘
f.close()

with open("a.txt") as f:  # 自动关，异常也会关
    ...
```

**只用 `with`**。忘记 `close()` 会导致文件句柄泄漏，程序跑久了报 `Too many open files`。

### 编码：中文乱码的唯一原因

Python 3 在 Linux 上默认编码是 UTF-8，但 **Windows 默认是 GBK**。同一个文件在 Windows 写、Linux 读，就会出现 `UnicodeDecodeError` 或乱码。

**规则：只要读写的文件可能含中文，就显式写 `encoding="utf-8"`**，不依赖系统默认。

### 文本模式 vs 二进制模式

| 模式 | 说明 | 用在 |
| --- | --- | --- |
| `"r"` | 读文本 | 日志、配置、CSV |
| `"w"` | 写文本，**清空原文件** | 生成新文件 |
| `"a"` | 追加 | 写日志 |
| `"x"` | 只在文件不存在时创建 | 防止覆盖 |
| `"rb"/"wb"` | 二进制 | 图片、压缩包 |

**`"w"` 是覆盖不是追加**，这是新手最容易丢数据的地方。

### 异常处理的三段式

```python
try:
    可能出错的代码
except 具体异常 as e:
    出错了怎么办
else:
    没出错时执行
finally:
    无论成败都执行（清理）
```

**只接你知道怎么处理的异常**。`except Exception: pass` 会把所有错误吞掉，包括你写错的变量名。

## 二、动手 A：文本文件的写与读

### 第 1 步：写文件

```bash
cat > file_write.py <<'EOF'
from pathlib import Path

p = Path("data/hello.txt")

with p.open("w", encoding="utf-8") as f:
    f.write("第一行：你好\n")
    f.write("第二行：wild-think\n")
    f.writelines(["第三行：a\n", "第四行：b\n"])

print("写入完成，大小:", p.stat().st_size, "字节")
EOF
python3 file_write.py
# 预期：写入完成，大小: 约 60 字节
```

**注意 `\n`**：`write()` 不会自动换行，不写 `\n` 所有内容会挤在一行。

### 第 2 步：三种读法

```bash
cat > file_read.py <<'EOF'
from pathlib import Path

p = Path("data/hello.txt")

# 1. 一次读完
text = p.read_text(encoding="utf-8")
print("read_text:")
print(text)

# 2. 按行读成列表
lines = p.read_text(encoding="utf-8").splitlines()
print("行数:", len(lines))
for i, line in enumerate(lines, 1):
    print(f"  {i}: {line!r}")

# 3. 流式逐行读（大文件唯一正确姿势）
print("逐行读:")
with p.open("r", encoding="utf-8") as f:
    for line in f:
        print("  >", line.rstrip("\n"))
EOF
python3 file_read.py
# 预期：
# read_text: 四行内容
# 行数: 4
#   1: '第一行：你好'
#   ...
# 逐行读: 四行，每行前缀 >
```

**大文件别用 `read()`**：一个 2 GB 日志读进内存会直接 OOM。`for line in f` 是按块读，内存占用恒定。

### 第 3 步：编码踩坑与修复

```bash
cat > enc_bug.py <<'EOF'
from pathlib import Path

p = Path("data/gbk.txt")

# 故意用 GBK 写中文
p.write_bytes("这是 GBK 编码的内容\n".encode("gbk"))

try:
    print(p.read_text(encoding="utf-8"))
except UnicodeDecodeError as e:
    print("读取失败:", e)
    print("正确读法:", p.read_text(encoding="gbk").strip())
EOF
python3 enc_bug.py
# 预期：
# 读取失败: 'utf-8' codec can't decode byte 0xd5 in position 0: invalid continuation byte
# 正确读法: 这是 GBK 编码的内容
```

**排查乱码的顺序**：先确认文件真实编码（`file -i data/gbk.txt`），再用对应编码读，最后考虑转成 UTF-8 统一。

```bash
file -i data/gbk.txt
# 预期：charset=iso-8859-1 或 unknown-8bit（说明不是 UTF-8）
```

### 第 4 步：追加与安全创建

```bash
cat > file_append.py <<'EOF'
from pathlib import Path

log = Path("data/app.log")

# 追加：多次运行不会丢历史
for i in range(3):
    with log.open("a", encoding="utf-8") as f:
        f.write(f"run {i}\n")

print(log.read_text(encoding="utf-8"))

# 安全创建：文件已存在就报错，防止覆盖
try:
    with log.open("x", encoding="utf-8") as f:
        f.write("only if new")
except FileExistsError as e:
    print("已存在，拒绝覆盖:", e)
EOF
python3 file_append.py
# 预期：打印三次 run 0/1/2；再打印 "已存在，拒绝覆盖"
```

## 三、动手 B：JSON 与 CSV

### 第 1 步：JSON 读写

```bash
cat > json_demo.py <<'EOF'
import json
from pathlib import Path

servers = [
    {"name": "web-01", "ip": "10.0.0.11", "role": "web", "cpu": 35.5},
    {"name": "db-01",  "ip": "10.0.0.21", "role": "db",  "cpu": 82.0},
]

p = Path("data/servers.json")

# 写：ensure_ascii=False 才能保留中文，indent 让文件可读
with p.open("w", encoding="utf-8") as f:
    json.dump(servers, f, ensure_ascii=False, indent=2)

print(p.read_text(encoding="utf-8"))

# 读
data = json.loads(p.read_text(encoding="utf-8"))
print("类型:", type(data).__name__, "条数:", len(data))
print("第一台:", data[0]["name"], data[0]["cpu"])
EOF
python3 json_demo.py
# 预期：打印带缩进的 JSON；"类型: list 条数: 2"；"第一台: web-01 35.5"
```

**`ensure_ascii=False` 不加会变成 `\u4e2d\u6587`**，人能读但没法直接改。中文配置务必加。

### 第 2 步：JSON 解析失败的两种典型

```bash
cat > json_bad.py <<'EOF'
import json

cases = [
    '{"a": 1,}',                 # 多余逗号
    "{'a': 1}",                  # 单引号
    '{"a": 1} extra',            # 尾部多余内容
]

for s in cases:
    try:
        json.loads(s)
        print("OK:", s)
    except json.JSONDecodeError as e:
        print(f"失败: {s!r} -> {e.msg} (line {e.lineno} col {e.colno})")
EOF
python3 json_bad.py
# 预期：三条都失败，分别提示 Expecting property name / Expecting property name enclosed in double quotes / Extra data
```

**JSON 只认双引号**，Python 字典的 repr（单引号）不是合法 JSON。要互转用 `json.dumps`。

### 第 3 步：CSV 读写

```bash
cat > csv_demo.py <<'EOF'
import csv
from pathlib import Path

p = Path("data/servers.csv")

rows = [
    {"name": "web-01", "ip": "10.0.0.11", "cpu": "35.5"},
    {"name": "db-01",  "ip": "10.0.0.21", "cpu": "82.0"},
]

# 写：newline="" 是 Windows 下防空行的关键
with p.open("w", encoding="utf-8", newline="") as f:
    writer = csv.DictWriter(f, fieldnames=["name", "ip", "cpu"])
    writer.writeheader()
    writer.writerows(rows)

print(p.read_text(encoding="utf-8"))

# 读
with p.open("r", encoding="utf-8", newline="") as f:
    for row in csv.DictReader(f):
        cpu = float(row["cpu"])
        flag = "HIGH" if cpu > 80 else "ok"
        print(f"{row['name']:8} {row['ip']:12} {cpu:5.1f} {flag}")
EOF
python3 csv_demo.py
# 预期：
# name,ip,cpu
# web-01,10.0.0.11,35.5
# db-01,10.0.0.21,82.0
# web-01   10.0.0.11    35.5 ok
# db-01    10.0.0.21    82.0 HIGH
```

**`newline=""` 不能省**：不加的话 Windows 上每行之间会多一个空行。

## 四、动手 C：把崩溃改成可处理的异常

### 第 1 步：先看没有异常处理会怎样

```bash
cat > err_crash.py <<'EOF'
from pathlib import Path

def load_config(path):
    return Path(path).read_text(encoding="utf-8")

print(load_config("data/not-exist.conf"))
EOF
python3 err_crash.py
# 预期：Traceback ... FileNotFoundError: [Errno 2] No such file or directory: 'data/not-exist.conf'
# 后面的代码全部不执行
```

### 第 2 步：分层接住具体异常

```bash
cat > err_handle.py <<'EOF'
import json
from pathlib import Path

def load_config(path):
    p = Path(path)
    try:
        text = p.read_text(encoding="utf-8")
    except FileNotFoundError:
        print(f"[WARN] {p} 不存在，使用默认配置")
        return {}
    except PermissionError:
        print(f"[ERROR] {p} 无读权限")
        raise
    except UnicodeDecodeError:
        print(f"[ERROR] {p} 编码不是 UTF-8")
        raise

    try:
        return json.loads(text)
    except json.JSONDecodeError as e:
        print(f"[ERROR] {p} JSON 格式错: {e.msg} 第 {e.lineno} 行")
        raise ValueError(f"配置文件格式错误: {p}") from e

print("缺失文件:", load_config("data/not-exist.conf"))
EOF
python3 err_handle.py
# 预期：[WARN] data/not-exist.conf 不存在，使用默认配置
#      缺失文件: {}
```

**三个要点**：

- `FileNotFoundError` 能兜底就给默认值；
- `PermissionError`、`UnicodeDecodeError` 兜不住，打完日志要 `raise`，别假装成功；
- `raise ... from e` 保留原始异常链，排查时能看到根因。

### 第 3 步：else / finally 与重试

```bash
cat > err_finally.py <<'EOF'
import time
from pathlib import Path

def read_with_retry(path, retries=3, delay=0.5):
    p = Path(path)
    for attempt in range(1, retries + 1):
        try:
            return p.read_text(encoding="utf-8")
        except FileNotFoundError:
            print(f"第 {attempt} 次：文件还没出现，等 {delay}s")
            time.sleep(delay)
    raise FileNotFoundError(f"{path} 重试 {retries} 次仍不存在")

# else/finally 演示
def parse_int(s):
    try:
        v = int(s)
    except ValueError:
        print(f"不是整数: {s!r}")
        v = None
    else:
        print("解析成功:", v)
    finally:
        print("-- 本轮结束 --")
    return v

parse_int("42")
parse_int("abc")

try:
    read_with_retry("data/later.txt", retries=2, delay=0.2)
except FileNotFoundError as e:
    print("最终失败:", e)
EOF
python3 err_finally.py
# 预期：
# 解析成功: 42
# -- 本轮结束 --
# 不是整数: 'abc'
# -- 本轮结束 --
# 第 1 次：文件还没出现，等 0.2s
# 第 2 次：文件还没出现，等 0.2s
# 最终失败: data/later.txt 重试 2 次仍不存在
```

### 第 4 步：自定义异常，让调用方分得清

```bash
cat > err_custom.py <<'EOF'
class ConfigError(Exception):
    """配置相关错误基类"""

class ConfigMissing(ConfigError):
    pass

class ConfigInvalid(ConfigError):
    pass

def load(name):
    if name != "good":
        raise ConfigMissing(f"缺少配置: {name}")
    return {"ok": True}

for n in ["good", "bad"]:
    try:
        print(n, "->", load(n))
    except ConfigInvalid:
        print(n, "-> 格式错，需要人工修")
    except ConfigMissing as e:
        print(n, "-> 缺失，用默认值:", e)
EOF
python3 err_custom.py
# 预期：
# good -> {'ok': True}
# bad -> 缺失，用默认值: 缺少配置: bad
```

**自定义异常的价值**：调用方可以 `except ConfigMissing` 只处理"缺配置"，其它错误继续往上抛，不会一锅端。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `UnicodeDecodeError` | 文件不是 UTF-8 / 没写 encoding | `file -i 文件名`，试 `gbk` |
| 写到文件里的中文变 `\uXXXX` | JSON 没加 `ensure_ascii=False` | `json.dump(..., ensure_ascii=False)` |
| `FileNotFoundError` | 路径相对当前工作目录 | `Path.cwd()`、用绝对路径 |
| `PermissionError` | 文件属主/权限 | `ls -l`，别用 root 乱写 |
| `IsADirectoryError` | 把目录当文件读 | 先 `p.is_file()` |
| 文件内容被清空 | 用了 `"w"` 而不是 `"a"` | 检查 mode |
| `Too many open files` | 忘了 close | 全部改 `with` |
| CSV 多空行 | 没写 `newline=""` | 打开时加参数 |
| 异常被吞、程序静默出错 | `except Exception: pass` | 改成具体异常并打日志 |

## 六、五个坑

1. **不写 encoding**
   现象：本机好好的，换台机器就乱码或报错。
   原因：依赖系统默认编码（Windows GBK / Linux UTF-8）。
   怎么避免：所有 `open` 显式 `encoding="utf-8"`。

2. **用 `"w"` 追加日志**
   现象：每次运行日志只剩最后一次。
   原因：`"w"` 先截断文件。
   怎么避免：追加用 `"a"`，要防覆盖用 `"x"`。

3. **`read()` 读大文件**
   现象：内存飙到几个 G 然后 OOM。
   原因：一次性读进内存。
   怎么避免：`for line in f` 流式处理，或分块 `f.read(8192)`。

4. **裸 `except:` 一锅端**
   现象：程序不崩，但结果就是不对，也看不到错。
   原因：把所有异常（包括 KeyboardInterrupt、NameError）都吞了。
   怎么避免：只接具体异常；兜不住的记录后 `raise`。

5. **JSON 当 Python 字典用**
   现象：`json.loads("{'a':1}")` 报错。
   原因：JSON 只认双引号、不认 Python 字面量。
   怎么避免：用 `json.dumps` 生成，别手拼字符串。

## 七、本章要点与练习

**要点**

- 只用 `with open(...)`，永远显式 `encoding="utf-8"`；
- `"w"` 覆盖、`"a"` 追加、`"x"` 防覆盖；
- 大文件流式读，别 `read()` 全量；
- JSON 用 `ensure_ascii=False`，CSV 用 `newline=""`；
- 异常只接具体类型，兜不住要 `raise`，重试用循环 + 退避。

**练习**

1. 写一个函数，把 `data/` 下所有 `.log` 文件按行合并到一个 `all.log`，保留原文件名前缀。
2. 生成 10 万行 CSV，再用 `DictReader` 统计每台主机的平均 CPU，比较一次性读与流式读的内存差异。
3. 故意造一个 GBK 文件，写脚本自动检测编码并转成 UTF-8。
4. 给"读配置"函数加重试：文件不存在时等 1 秒重试 3 次，仍失败抛自定义异常。
5. 用 `try/except/else/finally` 写一个"安全写文件"函数：写失败不残留半个文件（先写临时文件再 `replace`）。
