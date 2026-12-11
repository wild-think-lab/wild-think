---
title: 第 10 章 · 常用标准库：别再手写轮子（手把手）
module: 熟练篇
summary: 按"运维脚本最常遇到的六件事"组织：路径与文件、JSON、时间、命令行参数、日志、并发，每个库都给一段能直接跑的代码与预期输出，最后拼成一个小工具。
minutes: 100
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

- **Python 3.10+**（本章用到 `match`、`|` 类型语法）
- 虚拟环境已建好（[第 8 章](/wild-think/learn/python/08-venv-and-deps/)）
- 工作目录：`mkdir -p ~/py-lab/stdlib && cd ~/py-lab/stdlib`

```bash
cd ~/py-lab/stdlib
python -V
# 预期：Python 3.10+
```

**本章全部只用标准库，不需要 pip 安装任何东西。**

## 一、先弄懂：标准库的分层

| 层次 | 典型模块 | 用途 |
| --- | --- | --- |
| 动手脚 | `pathlib`、`os`、`shutil`、`subprocess` | 路径、文件、调外部命令 |
| 处理数据 | `json`、`csv`、`re`、`textwrap` | 解析与格式化 |
| 处理时间 | `datetime`、`zoneinfo`、`time` | 时区与耗时 |
| 做工具 | `argparse`、`logging`、`sys` | 参数、日志、退出码 |
| 提效率 | `concurrent.futures`、`itertools`、`functools` | 并发与函数工具 |

**原则**：能标准库解决就别引第三方依赖——依赖越少，部署越稳。

### 一个容易踩的前提

`subprocess` 调外部命令时，**不要 `shell=True` 拼字符串**。用列表参数，避免空格与注入问题：

```python
# 好
subprocess.run(["df", "-h"], check=True, capture_output=True, text=True)
# 坏
subprocess.run("df -h " + user_input, shell=True)
```

## 二、动手 A：路径、文件与命令

### 第 1 步：`pathlib` 取代 `os.path`

```python
# p1_paths.py
from pathlib import Path

base = Path.home() / "py-lab" / "stdlib" / "data"
base.mkdir(parents=True, exist_ok=True)

log = base / "app.log"
log.write_text("line1\nline2\n", encoding="utf-8")

print(log)
print(log.exists(), log.suffix, log.stem)
print(log.stat().st_size)
for p in base.iterdir():
    print("entry:", p.name)
```

```bash
python p1_paths.py
# 预期：
# /home/你的用户/py-lab/stdlib/data/app.log
# True .log app
# 12
# entry: app.log
```

**`/` 运算符拼路径**是 `pathlib` 最好用的地方，跨平台自动处理分隔符。

### 第 2 步：读大文件用流式

```python
# p2_read.py
from pathlib import Path

log = Path.home() / "py-lab" / "stdlib" / "data" / "app.log"

# 小文件
print(log.read_text(encoding="utf-8").splitlines())

# 大文件：逐行，不占内存
with log.open(encoding="utf-8") as f:
    for i, line in enumerate(f, 1):
        if i > 3:
            break
        print(i, line.rstrip())
```

```bash
python p2_read.py
# 预期：['line1', 'line2'] 与 1 line1 / 2 line2
```

### 第 3 步：`shutil` 做复制与磁盘检查

```python
# p3_shutil.py
import shutil
from pathlib import Path

base = Path.home() / "py-lab" / "stdlib" / "data"
src = base / "app.log"
dst = base / "app.bak"

shutil.copy2(src, dst)              # 保留元数据
print("copied:", dst.exists())

total, used, free = shutil.disk_usage("/")
print(f"disk free: {free/1024**3:.1f} GiB of {total/1024**3:.1f} GiB")

shutil.rmtree(base / "tmpdir", ignore_errors=True)
```

```bash
python p3_shutil.py
# 预期：copied: True 与 disk free: xx.x GiB of xx.x GiB
```

### 第 4 步：`subprocess` 调外部命令并处理失败

```python
# p4_subprocess.py
import subprocess

def run(cmd: list[str]) -> tuple[int, str]:
    r = subprocess.run(cmd, capture_output=True, text=True)
    return r.returncode, (r.stdout or r.stderr).strip()

code, out = run(["df", "-h", "/"])
print("rc:", code)
print(out.splitlines()[0])

code, out = run(["ls", "/definitely-not-exist"])
print("rc:", code, "err:", out.splitlines()[0] if out else "")
```

```bash
python p4_subprocess.py
# 预期：
# rc: 0
# Filesystem      Size  Used Avail Use% Mounted on
# rc: 2 err: ls: cannot access '/definitely-not-exist': No such file or directory
```

**`check=True` 会抛 `CalledProcessError`**，适合"失败就该终止"的场景；想自己判断就用返回码。

**Windows 上 `df` 不存在**，可换成 `["cmd", "/c", "dir"]` 测试。

## 三、动手 B：JSON、时间、正则

### 第 1 步：JSON 读写与两个坑

```python
# p5_json.py
import json
from pathlib import Path

p = Path.home() / "py-lab" / "stdlib" / "data" / "hosts.json"

data = {"hosts": [{"name": "srv-1", "cpu": 4}, {"name": "srv-2", "cpu": 8}]}
p.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
print(p.read_text(encoding="utf-8"))

loaded = json.loads(p.read_text(encoding="utf-8"))
print(loaded["hosts"][1]["name"])

# 坑：中文被转义
print(json.dumps({"名字": "水手月亮"}))
print(json.dumps({"名字": "水手月亮"}, ensure_ascii=False))
```

```bash
python p5_json.py
# 预期：格式化后的 JSON、srv-2，以及两行对比（第一行是 \uXXXX，第二行是中文）
```

**两个坑**：`ensure_ascii=False` 才不转义中文；`json.load` 遇到非法 JSON 抛 `JSONDecodeError`，要 `try/except` 包住。

### 第 2 步：时间——带时区才算对

```python
# p6_time.py
from datetime import datetime, timezone, timedelta
from zoneinfo import ZoneInfo

now_utc = datetime.now(timezone.utc)
now_sh = datetime.now(ZoneInfo("Asia/Shanghai"))
print(now_utc.isoformat())
print(now_sh.isoformat())
print(now_sh.strftime("%Y-%m-%d %H:%M:%S %Z"))

# 解析与计算
start = datetime(2026, 12, 11, 9, 0, tzinfo=ZoneInfo("Asia/Shanghai"))
end = start + timedelta(hours=3, minutes=30)
print("end:", end.strftime("%H:%M"))
print("diff:", (end - start).total_seconds() / 3600, "h")

# 时间戳互转
ts = int(now_utc.timestamp())
print("ts:", ts, "->", datetime.fromtimestamp(ts, tz=timezone.utc).isoformat())
```

```bash
python p6_time.py
# 预期：两行 ISO 时间（差 8 小时）、2026-12-11 .. CST、end: 12:30、diff: 3.5 h、ts 往返一致
```

**别用 `datetime.now()` 裸调**：无时区对象在跨机器比较时会错。要么全程 UTC，要么显式带 `ZoneInfo`。

| 需求 | 正确写法 |
| --- | --- |
| 当前时间 | `datetime.now(timezone.utc)` |
| 北京时间 | `datetime.now(ZoneInfo("Asia/Shanghai"))` |
| 解析字符串 | `datetime.fromisoformat("2026-12-11T09:00:00+08:00")` |
| 格式化 | `dt.strftime("%Y-%m-%d %H:%M")` |
| 计时 | `time.perf_counter()` |

### 第 3 步：正则提取日志字段

```python
# p7_regex.py
import re

line = '192.168.1.10 - - [11/Dec/2026:23:10:01 +0800] "GET /api/v1/orders HTTP/1.1" 502 1234'

pat = re.compile(
    r'(?P<ip>\d+\.\d+\.\d+\.\d+).*?"(?P<method>[A-Z]+) (?P<path>\S+) .*?" (?P<status>\d{3}) (?P<size>\d+)'
)
m = pat.search(line)
print(m.groupdict() if m else "no match")

# 批量统计状态码
lines = [line, line.replace("502", "200"), line.replace("/api/v1/orders", "/health")]
from collections import Counter
c = Counter(pat.search(l)["status"] for l in lines if pat.search(l))
print(c)
```

```bash
python p7_regex.py
# 预期：{'ip': '192.168.1.10', 'method': 'GET', ...} 与 Counter({'502': 2, '200': 1})
```

**命名分组 `(?P<name>...)`** 让取值靠名字而不是下标，日志格式改字段顺序也不容易错。

## 四、动手 C：做成一个能用的命令行工具

### 第 1 步：需求

写 `apache-status`：读一个日志文件，统计状态码分布、TOP N 路径，支持 `--top` 与 `--json`。

### 第 2 步：实现

```python
# apache_status.py
import argparse
import json
import logging
import re
import sys
from collections import Counter
from pathlib import Path

PAT = re.compile(r'"(?P<method>[A-Z]+) (?P<path>\S+) [^"]*" (?P<status>\d{3})')

log = logging.getLogger("apache-status")


def parse(path: Path) -> tuple[Counter, Counter, int]:
    codes, paths, total = Counter(), Counter(), 0
    with path.open(encoding="utf-8", errors="replace") as f:
        for line in f:
            m = PAT.search(line)
            if not m:
                continue
            total += 1
            codes[m["status"]] += 1
            paths[m["path"]] += 1
    return codes, paths, total


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="统计 Apache/Nginx 访问日志")
    ap.add_argument("logfile", type=Path, help="日志文件路径")
    ap.add_argument("--top", type=int, default=5, help="输出 TOP N 路径，默认 5")
    ap.add_argument("--json", action="store_true", help="以 JSON 输出")
    ap.add_argument("-v", "--verbose", action="store_true", help="打印调试信息")
    args = ap.parse_args(argv)

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.WARNING,
        format="%(levelname)s %(name)s: %(message)s",
    )

    if not args.logfile.is_file():
        log.error("文件不存在: %s", args.logfile)
        return 2

    codes, paths, total = parse(args.logfile)
    top = paths.most_common(args.top)

    if args.json:
        print(json.dumps({"total": total, "codes": dict(codes), "top_paths": top},
                         ensure_ascii=False, indent=2))
    else:
        print(f"总请求: {total}")
        for c, n in codes.most_common():
            print(f"  {c}: {n}")
        print(f"TOP {args.top} 路径:")
        for p, n in top:
            print(f"  {p}: {n}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
```

### 第 3 步：造测试数据并运行

```bash
cat > access.log <<'EOF'
192.168.1.10 - - [11/Dec/2026:23:10:01 +0800] "GET /api/orders HTTP/1.1" 200 1234
192.168.1.11 - - [11/Dec/2026:23:10:02 +0800] "GET /api/orders HTTP/1.1" 502 12
192.168.1.12 - - [11/Dec/2026:23:10:03 +0800] "POST /api/login HTTP/1.1" 401 8
192.168.1.13 - - [11/Dec/2026:23:10:04 +0800] "GET /health HTTP/1.1" 200 3
EOF

python apache_status.py access.log
# 预期：
# 总请求: 4
#   200: 2
#   502: 1
#   401: 1
# TOP 5 路径:
#   /api/orders: 2
#   /api/login: 1
#   /health: 1
```

```bash
python apache_status.py access.log --top 2 --json
# 预期：JSON，top_paths 只有 2 项

python apache_status.py nope.log; echo "exit=$?"
# 预期：ERROR apache-status: 文件不存在: nope.log 与 exit=2
```

**`return 2` + `sys.exit()`** 让脚本能被 shell 判断成功失败，这是"工具"和"玩具"的区别。

### 第 4 步：并发批量处理（`concurrent.futures`）

```python
# p8_concurrent.py
from concurrent.futures import ThreadPoolExecutor, as_completed
import time

def probe(name: str) -> str:
    time.sleep(0.5)          # 模拟网络耗时
    return f"{name} ok"

names = [f"srv-{i}" for i in range(1, 6)]

t0 = time.perf_counter()
with ThreadPoolExecutor(max_workers=5) as ex:
    for fut in as_completed([ex.submit(probe, n) for n in names]):
        print(fut.result())
print(f"耗时 {time.perf_counter()-t0:.2f}s")
# 预期：5 行 ok，耗时约 0.5s（串行会是 2.5s）
```

**IO 密集用 `ThreadPoolExecutor`，CPU 密集用 `ProcessPoolExecutor`**。GIL 让线程无法真正并行跑 CPU 计算。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `FileNotFoundError` | 相对路径按 CWD 解析 | 打印 `Path.cwd()`，用绝对路径 |
| 中文变 `\uXXXX` | `ensure_ascii` 默认 True | 加 `ensure_ascii=False` |
| `JSONDecodeError` | 文件空/截断/非 JSON | 先打印前 200 字符 |
| 时间差 8 小时 | 一方无时区 | 全程带 `tzinfo` |
| `ZoneInfoNotFoundError` | 系统缺 tzdata | `pip install tzdata`（Windows） |
| `IndexError` on group | 正则没匹配上 | 先 `if m:` 再取值 |
| `CalledProcessError` | 命令返回非 0 且 `check=True` | 看 `e.stderr` |
| 脚本无法被 shell 判断 | 没 `sys.exit(码)` | 显式返回退出码 |

## 六、五个坑

1. **用字符串拼路径**
   现象：Windows 上反斜杠转义出错。
   怎么避免：全程 `Path` + `/` 运算符。

2. **`datetime.now()` 裸用**
   现象：两台机器日志时间对比差 8 小时。
   怎么避免：UTC 或显式 `ZoneInfo`。

3. **`subprocess` 拼 shell 字符串**
   现象：路径带空格就崩，且有注入风险。
   怎么避免：列表参数，`shell=False`。

4. **正则不加 `re.compile` 复用**
   现象：循环里重复编译，慢几倍。
   怎么避免：模块级 `PAT = re.compile(...)`。

5. **IO 密集用多进程**
   现象：进程数一多，内存爆、启动慢。
   怎么避免：IO 用线程，CPU 才用进程。

## 七、本章要点与练习

**要点**

- `pathlib` 取代 `os.path`，`/` 拼路径跨平台；
- `json.dumps(..., ensure_ascii=False)` 才保留中文；
- 时间必须带时区，跨机器比较统一 UTC；
- 正则用命名分组 + 预编译；
- 工具脚本三件套：`argparse`、`logging`、`sys.exit(码)`；
- IO 密集线程、CPU 密集进程。

**练习**

1. 用 `pathlib` 递归找出某目录下大于 100MB 的文件并按大小排序。
2. 写一个把 CSV 转成 JSON 的脚本，支持 `--indent` 参数。
3. 给 `apache_status.py` 加 `--since` 参数，只统计某时间之后的请求。
4. 用 `ThreadPoolExecutor` 并发检查 20 个主机的 22 端口，输出在线列表。
5. 用 `logging` 把日志同时写到文件和终端，并区分 INFO/WARNING 级别。
