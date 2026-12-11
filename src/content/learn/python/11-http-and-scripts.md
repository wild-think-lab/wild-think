---
title: 第 11 章 · 用 Python 调接口：requests 的正确姿势（手把手）
module: 进阶篇
summary: 从"脚本卡住不回、报错看不出原因"讲起，装 requests、设超时与重试、复用 Session、分页拉全量、按状态码分类处理，最后写成能上生产的采集脚本。
minutes: 95
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| Python | 3.10+，venv 已激活 | 第 8 章成果 |
| 库 | `requests`、`urllib3` | `pip install requests` |
| 网络 | 能访问外网或用本地 mock | 无网可用本章自带的本地服务 |
| 目录 | `mkdir -p ~/py-lab/http && cd ~/py-lab/http` | |

```bash
cd ~/py-lab/http
source ~/py-lab/.venv/bin/activate
pip install requests
python -c "import requests; print(requests.__version__)"
# 预期：2.31.x 或更高
```

**没有外网**：用 Python 自带的 `http.server` 起一个本地服务做实验（第 2 步给命令）。

## 一、先弄懂：脚本卡死的三个根源

| 根源 | 现象 | 对策 |
| --- | --- | --- |
| 没设超时 | 无限等，脚本永不返回 | `timeout=(connect, read)` |
| 网络抖动无重试 | 偶发失败直接崩 | `HTTPAdapter` + `Retry` |
| 每次都新建连接 | 慢，且易被限流 | `Session` 复用 |

**`requests` 默认没有超时**，这是新手脚本最大的坑：对方不响应，你的脚本就永远挂着。

### 分层理解 requests 的错误类型

```
requests.exceptions.RequestException
├── Timeout（超时）
│   ├── ConnectTimeout（连不上）
│   └── ReadTimeout（连上了但不返回）
├── ConnectionError（DNS/拒绝连接/网络不可达）
├── HTTPError（raise_for_status 抛出，4xx/5xx）
├── TooManyRedirects
└── SSLError
```

**这四类要分开处理**：超时该重试，404 不该重试，500 可能该重试，认证失败要报错退出。

## 二、动手 A：第一个请求 + 超时

### 第 1 步：起一个本地测试服务（可选）

```python
# mock_server.py
from http.server import BaseHTTPRequestHandler, HTTPServer
import json, time

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith("/slow"):
            time.sleep(5)
        if self.path.startswith("/500"):
            self.send_response(500); self.end_headers(); self.wfile.write(b"boom"); return
        if self.path.startswith("/404"):
            self.send_response(404); self.end_headers(); self.wfile.write(b"nope"); return
        body = json.dumps({"path": self.path, "ok": True}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass

HTTPServer(("127.0.0.1", 8765), H).serve_forever()
```

```bash
python mock_server.py &
sleep 1
curl -s http://127.0.0.1:8765/hello
# 预期：{"path": "/hello", "ok": true}
```

### 第 2 步：带超时的请求

```python
# r1_basic.py
import requests

r = requests.get("http://127.0.0.1:8765/hello", timeout=(3, 5))
print(r.status_code, r.headers["Content-Type"])
print(r.json())
```

```bash
python r1_basic.py
# 预期：200 application/json 与 {'path': '/hello', 'ok': True}
```

**`timeout=(3, 5)` 是（连接超时, 读取超时）**，两个都要设。只写 `timeout=5` 会同时作为两者的上限，也够用但不够精细。

### 第 3 步：看到超时的样子

```python
# r2_timeout.py
import requests
from requests.exceptions import ReadTimeout, ConnectTimeout

try:
    requests.get("http://127.0.0.1:8765/slow", timeout=(2, 1))
except ReadTimeout as e:
    print("读取超时：", type(e).__name__)
except ConnectTimeout as e:
    print("连接超时：", type(e).__name__)
```

```bash
time python r2_timeout.py
# 预期：读取超时： ReadTimeout，耗时约 1 秒（不是 5 秒）
```

**这里的关键认知**：`ReadTimeout` 让脚本在 1 秒就返回，而不是干等 5 秒——这才是能上生产的脚本。

## 三、动手 B：重试、Session、错误分类

### 第 1 步：索引退避重试

```python
# r3_retry.py
import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

def make_session() -> requests.Session:
    s = requests.Session()
    retry = Retry(
        total=3,
        connect=3,
        read=2,
        backoff_factor=0.5,
        status_forcelist=(429, 500, 502, 503, 504),
        allowed_methods=frozenset(["GET", "HEAD", "OPTIONS"]),
        raise_on_status=False,
    )
    s.mount("http://", HTTPAdapter(max_retries=retry))
    s.mount("https://", HTTPAdapter(max_retries=retry))
    return s

s = make_session()
r = s.get("http://127.0.0.1:8765/500", timeout=(2, 3))
print("最终状态码:", r.status_code)
print("尝试次数:", len(r.raw.retries.history) + 1 if hasattr(r.raw, "retries") else "n/a")
```

```bash
python r3_retry.py
# 预期：最终状态码: 500，且日志/耗时体现重试了 3 次（约 0.5+1+2 秒退避）
```

**`status_forcelist` 只放幂等方法**：POST 放进去会造成重复下单/重复创建，绝不能盲目重试。

| 场景 | 能重试吗 |
| --- | --- |
| GET 查询 | 能 |
| PUT（幂等） | 能 |
| POST 创建 | **不能**（除非有幂等键） |
| 429 限流 | 能，配合 `Retry-After` |

### 第 2 步：Session 复用连接

```python
# r4_session.py
import time
import requests

URL = "http://127.0.0.1:8765/hello"

t0 = time.perf_counter()
for _ in range(20):
    requests.get(URL, timeout=2)
t1 = time.perf_counter()

s = requests.Session()
t2 = time.perf_counter()
for _ in range(20):
    s.get(URL, timeout=2)
t3 = time.perf_counter()

print(f"无 Session: {(t1-t0)*1000:.0f} ms")
print(f"有 Session: {(t3-t2)*1000:.0f} ms")
```

```bash
python r4_session.py
# 预期：有 Session 明显更快（本地差异小，真实 HTTPS 差距几倍）
```

**HTTPS 场景差距更大**：每次新建连接都要 TLS 握手，Session 复用省掉这一步。

### 第 3 步：按状态码分类处理

```python
# r5_errors.py
import requests
from requests.exceptions import RequestException, Timeout

def fetch(url: str) -> dict | None:
    try:
        r = requests.get(url, timeout=(2, 3))
    except Timeout:
        print(f"[超时] {url}")
        return None
    except RequestException as e:
        print(f"[网络错误] {url}: {type(e).__name__}")
        return None

    if r.status_code == 200:
        return r.json()
    if r.status_code == 401:
        print(f"[认证失败] {url} 检查 token")
        return None
    if r.status_code == 404:
        print(f"[不存在] {url}")
        return None
    if 500 <= r.status_code < 600:
        print(f"[服务端错误] {url} {r.status_code}")
        return None
    print(f"[其他] {url} {r.status_code}")
    return None

for path in ["/hello", "/404", "/500"]:
    print(path, "->", fetch(f"http://127.0.0.1:8765{path}"))
```

```bash
python r5_errors.py
# 预期：/hello 返回 dict，/404 打印[不存在]，/500 打印[服务端错误]
```

**不要用 `try: r.json()` 猜测成功**，`status_code` 是第一判据，`raise_for_status()` 是给"失败就该抛"的场景用的。

## 四、动手 C：写一个能上生产的采集脚本

### 第 1 步：需求

从分页接口拉全量数据，写入 JSONL 文件，支持断点续传、失败重试、限速。

### 第 2 步：实现

```python
# collect.py
import argparse
import json
import logging
import sys
import time
from pathlib import Path

import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

log = logging.getLogger("collect")


def session() -> requests.Session:
    s = requests.Session()
    s.headers.update({"User-Agent": "py-lab-collector/1.0", "Accept": "application/json"})
    retry = Retry(total=3, backoff_factor=0.5, status_forcelist=(429, 500, 502, 503, 504),
                  allowed_methods=frozenset(["GET"]), raise_on_status=False)
    s.mount("http://", HTTPAdapter(max_retries=retry))
    s.mount("https://", HTTPAdapter(max_retries=retry))
    return s


def fetch_page(s: requests.Session, base: str, page: int, size: int) -> dict:
    r = s.get(f"{base}/items", params={"page": page, "size": size}, timeout=(3, 10))
    r.raise_for_status()
    return r.json()


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:8765")
    ap.add_argument("--out", type=Path, default=Path("items.jsonl"))
    ap.add_argument("--size", type=int, default=2)
    ap.add_argument("--rate", type=float, default=0.2, help="每页之间等待秒数")
    ap.add_argument("-v", "--verbose", action="store_true")
    args = ap.parse_args(argv)

    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO,
                        format="%(asctime)s %(levelname)s %(message)s")

    done = 0
    if args.out.exists():
        with args.out.open(encoding="utf-8") as f:
            done = sum(1 for _ in f)
        log.info("断点续传：已有 %d 条", done)

    s = session()
    page, total = 1, None
    with args.out.open("a", encoding="utf-8") as out:
        while True:
            try:
                data = fetch_page(s, args.base, page, args.size)
            except requests.RequestException as e:
                log.error("第 %d 页失败：%s", page, e)
                return 2

            items = data.get("items") or []
            total = data.get("total", total)
            for it in items:
                out.write(json.dumps(it, ensure_ascii=False) + "\n")
            out.flush()
            done += len(items)
            log.info("page=%d 拿到 %d 条，累计 %d/%s", page, len(items), done, total)

            if not items or (total is not None and done >= total):
                break
            page += 1
            time.sleep(args.rate)

    log.info("完成，输出 %s", args.out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
```

### 第 3 步：给 mock 服务加分页接口

```python
# mock_paged.py（替换 mock_server.py 的 do_GET）
# 简化做法：直接返回固定页，验证脚本逻辑
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from urllib.parse import urlparse, parse_qs

TOTAL = 5

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        page = int(q.get("page", ["1"])[0])
        size = int(q.get("size", ["2"])[0])
        start = (page - 1) * size
        items = [{"id": i} for i in range(start, min(start + size, TOTAL))]
        body = json.dumps({"items": items, "total": TOTAL}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass

HTTPServer(("127.0.0.1", 8766), H).serve_forever()
```

```bash
python mock_paged.py &
sleep 1
python collect.py --base http://127.0.0.1:8766 --out items.jsonl
# 预期：4 行 INFO 日志（page=1..3，累计到 5），最后"完成"
cat items.jsonl
# 预期：5 行，id 从 0 到 4
```

### 第 4 步：验证断点续传

```bash
python collect.py --base http://127.0.0.1:8766 --out items.jsonl
# 预期：日志显示"断点续传：已有 5 条"，随后仍然翻页拉到重复数据 —— 说明要去重
```

**这就是真实场景的问题**：追加写 + 断点续传容易重复。处置：按唯一键去重，或记录已完成页码而不是行数。生产建议按 `id` 去重：

```python
seen: set[str] = set()
if args.out.exists():
    with args.out.open(encoding="utf-8") as f:
        for line in f:
            seen.add(json.loads(line)["id"])
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 脚本永远不返回 | 没设 timeout | 加 `timeout=(3, 10)` |
| `SSLError` | 证书/时间不对 | 系统时间、`verify` 路径 |
| `ConnectionError` | DNS 或端口不通 | `curl -v`、`ping` |
| 偶发 429 | 请求过快 | 加 `sleep` 或读 `Retry-After` |
| 重试后重复创建 | POST 也重试了 | `allowed_methods` 只留 GET |
| 内存持续增长 | 全量 list 后处理 | 流式写文件 |
| 中文乱码 | 没设 `ensure_ascii=False` 或编码 | `r.encoding`、`encoding="utf-8"` |
| 数据重复 | 断点续传没去重 | 按唯一键 set 去重 |

## 六、五个坑

1. **不设超时**
   现象：脚本在 CI 里挂 6 小时被强杀。
   怎么避免：所有请求都带 `timeout`。

2. **对 POST 做自动重试**
   现象：一次下单变三单。
   怎么避免：`allowed_methods` 只放幂等方法，或加幂等键。

3. **不关 `verify` 就 `verify=False` 到处写**
   现象：中间人可劫持，且报警告刷屏。
   怎么避免：修好证书链，别图省事关校验。

4. **循环里 `requests.get` 新建 Session**
   现象：慢、连接数暴涨。
   怎么避免：一个 Session 用到底。

5. **一把梭拉全量到内存**
   现象：百万条数据 OOM。
   怎么避免：分页 + 流式写文件 + 去重集合用 id。

## 七、本章要点与练习

**要点**

- `requests` 默认无超时，必须显式设（连接, 读取）；
- 重试只对幂等方法，退避用 `backoff_factor`；
- `Session` 复用连接，HTTPS 收益最大；
- 状态码是第一判据，`raise_for_status()` 用于"失败即抛"；
- 采集脚本三件套：分页、断点续传（去重）、限速。

**练习**

1. 用 `mock_server.py` 复现读超时，把超时从 1 秒改到 6 秒观察行为变化。
2. 配 `Retry` 访问 `/500`，记录总耗时并验证退避间隔。
3. 对比 Session 与非 Session 访问 HTTPS 站点 20 次的耗时。
4. 给 `collect.py` 加按 `id` 去重，验证第二次运行不产生重复行。
5. 加 `--rate 1` 观察对 mock 服务的请求间隔，解释为什么生产需要限速。
