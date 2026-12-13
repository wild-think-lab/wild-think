---
title: 第 6 章 · 性能与容量规划（手把手）
module: 熟练篇
summary: 压测场景、数据量、预热与分位延迟怎么定，按索引、缓存、异步、扩容顺序定位瓶颈，避免上来就加机器。本章用 Python 压一个真实的小接口，测出 P50/P95/P99，再逐项优化，量化每一步的收益。
minutes: 200
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 ab/wrk**：用 Python 标准库 `threading` + `http.client` 自己写一个压测器，**不用 Docker**，单机就能跑出分位延迟。

| 系统 | Python 3 | sqlite3 | 说明 |
| --- | --- | --- | --- |
| Rocky 9/8 | 自带 | `dnf install -y sqlite` | 推荐 |
| CentOS 7 | `yum install -y python3` | `yum install -y sqlite` | 已 EOL |
| Ubuntu/Debian | 自带 | `apt install -y sqlite3` | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 服务 + 压测 |
| 两个终端 | 起服务 + 压测 |

```bash
python3 -V; mkdir -p ~/cn-lab/ar06 && cd ~/cn-lab/ar06
```

## 一、先弄懂：性能看分位，不看平均

### 为什么平均会骗人

```text
100 个请求：99 个 10ms，1 个 1000ms
平均 = 19.9ms（看起来很好）
P99 = 1000ms（1% 用户等了 1 秒）
用户体验由尾部决定 —— 所以看 P95/P99
```

### 四步定位顺序

| 顺序 | 手段 | 典型收益 |
| --- | --- | --- |
| 1 | 加索引/改 SQL | 10–100 倍 |
| 2 | 加缓存 | 5–50 倍 |
| 3 | 异步化/削峰 | 提升吞吐 |
| 4 | 扩机器/分片 | 线性但贵 |

> 上来就加机器，等于用钱掩盖第 1、2 步的问题。

## 二、动手 A：造一个"慢"的接口

### 第 1 步：造 10 万行数据

```bash
cat > seed.py <<'PY'
import sqlite3, random, string

c = sqlite3.connect('app.db')
c.execute('DROP TABLE IF EXISTS items')
c.execute('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, price INT, category TEXT)')
rows = [(i, ''.join(random.choices(string.ascii_lowercase, k=12)),
         random.randint(1, 1000), random.choice(['A', 'B', 'C', 'D']))
        for i in range(1, 100001)]
c.executemany('INSERT INTO items VALUES (?,?,?,?)', rows)
c.commit(); c.close()
print('插入 100000 行')
PY
python3 seed.py
ls -lh app.db
# 预期：约 3–5MB
```

### 第 2 步：起一个"没索引"的查询服务

```bash
cat > server.py <<'PY'
import sqlite3, http.server, socketserver, urllib.parse, json

def q(sql, args=()):
    c = sqlite3.connect('app.db', timeout=5)
    r = c.execute(sql, args).fetchall(); c.close(); return r

class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        p = urllib.parse.urlparse(self.path); qs = urllib.parse.parse_qs(p.query)
        if p.path == '/search':
            kw = qs.get('kw', ['abc'])[0]
            # ❌ 无索引 + LIKE 前缀通配，全表扫描
            rows = q('SELECT id,name,price FROM items WHERE name LIKE ? LIMIT 20', (f'%{kw}%',))
            b = json.dumps(rows, ensure_ascii=False).encode()
            self.send_response(200); self.send_header('Content-Length', str(len(b)))
            self.end_headers(); self.wfile.write(b); return
        self.send_response(404); self.end_headers()
    def log_message(self, *a): pass

socketserver.ThreadingTCPServer.allow_reuse_address = True
with socketserver.ThreadingTCPServer(('127.0.0.1', 18700), H) as s:
    print('server on 18700'); s.serve_forever()
PY
python3 server.py
# 预期：server on 18700（保持运行）
```

### 第 3 步：写压测器

```bash
cat > bench.py <<'PY'
import http.client, threading, time, statistics, sys

URL = '/search?kw=abc'
CONC = int(sys.argv[1]) if len(sys.argv) > 1 else 10
DUR = float(sys.argv[2]) if len(sys.argv) > 2 else 5

lat, errs = [], 0
lock = threading.Lock()
stop = time.time() + DUR

def worker():
    global errs
    while time.time() < stop:
        t0 = time.perf_counter()
        try:
            c = http.client.HTTPConnection('127.0.0.1', 18700, timeout=10)
            c.request('GET', URL); r = c.getresponse(); r.read(); c.close()
            dt = (time.perf_counter() - t0) * 1000
            with lock: lat.append(dt)
        except Exception:
            with lock: errs += 1

ts = [threading.Thread(target=worker) for _ in range(CONC)]
[t.start() for t in ts]; [t.join() for t in ts]

lat.sort()
def p(q): return lat[min(len(lat)-1, int(len(lat)*q))] if lat else 0
qps = len(lat) / DUR
print(f'并发 {CONC}  时长 {DUR}s  请求 {len(lat)}  错误 {errs}')
print(f'QPS {qps:.1f}  P50 {p(.5):.0f}ms  P95 {p(.95):.0f}ms  P99 {p(.99):.0f}ms  max {lat[-1] if lat else 0:.0f}ms')
PY
python3 bench.py 10 5
# 预期：QPS 低、P95 高（几十到几百毫秒）
```

## 三、动手 B：按顺序优化并量收益

### 第 1 步：加索引

```bash
python3 - <<'PY'
import sqlite3
c = sqlite3.connect('app.db')
c.execute('CREATE INDEX IF NOT EXISTS idx_name ON items(name)')
c.commit(); c.close()
print('索引已建')
PY
python3 bench.py 10 5
# 预期：LIKE '%abc%' 用不上普通索引，提升有限 —— 这是关键认知
```

| 优化 | 对 `LIKE '%x%'` 有效吗 |
| --- | --- |
| 普通 B-Tree 索引 | ❌（左模糊用不上） |
| 前缀匹配 `LIKE 'x%'` | ✅ |
| 全文索引 FTS | ✅ |

### 第 2 步：改成前缀匹配（能用上索引）

```bash
python3 - <<'PY'
import re
src = open('server.py').read()
src = src.replace("f'%{kw}%'", "f'{kw}%'")
src = src.replace("('127.0.0.1', 18700)", "('127.0.0.1', 18701)")
open('server2.py', 'w').write(src)
PY
python3 server2.py &
sleep 1
sed -i 's/18700/18701/' bench.py
python3 bench.py 10 5
# 预期：P95 明显下降
```

### 第 3 步：加缓存（进程内）

```bash
cat > server3.py <<'PY'
import sqlite3, http.server, socketserver, urllib.parse, json
from functools import lru_cache

def q(sql, args=()):
    c = sqlite3.connect('app.db', timeout=5)
    r = c.execute(sql, args).fetchall(); c.close(); return r

@lru_cache(maxsize=512)
def search(kw):
    return q('SELECT id,name,price FROM items WHERE name LIKE ? LIMIT 20', (f'{kw}%',))

class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        p = urllib.parse.urlparse(self.path); qs = urllib.parse.parse_qs(p.query)
        rows = search(qs.get('kw', ['abc'])[0])
        b = json.dumps(rows, ensure_ascii=False).encode()
        self.send_response(200); self.send_header('Content-Length', str(len(b)))
        self.end_headers(); self.wfile.write(b)
    def log_message(self, *a): pass

socketserver.ThreadingTCPServer.allow_reuse_address = True
with socketserver.ThreadingTCPServer(('127.0.0.1', 18702), H) as s:
    print('server3 on 18702'); s.serve_forever()
PY
python3 server3.py &
sleep 1
sed -i 's/18701/18702/' bench.py
python3 bench.py 10 5
# 预期：QPS 大幅提升，P99 接近 P50
```

| 优化 | 收益 | 代价 |
| --- | --- | --- |
| 索引 | 高（需匹配查询模式） | 写入变慢、占空间 |
| 缓存 | 极高（命中时） | 一致性、内存 |
| 异步 | 吞吐提升 | 最终一致、复杂度 |
| 扩容 | 线性 | 成本 |

### 第 4 步：找瓶颈（不看代码看数据）

```bash
cat > profile.py <<'PY'
import time, sqlite3

def timeit(fn, n=50):
    t0 = time.perf_counter()
    for _ in range(n): fn()
    return (time.perf_counter() - t0) / n * 1000

def no_index():
    c = sqlite3.connect('app.db')
    c.execute('SELECT id FROM items WHERE name LIKE ? LIMIT 20', ('%zz%',)).fetchall(); c.close()

def with_index():
    c = sqlite3.connect('app.db')
    c.execute('SELECT id FROM items WHERE name LIKE ? LIMIT 20', ('ab%',)).fetchall(); c.close()

print(f'全表扫描（左模糊） {timeit(no_index):.2f} ms/次')
print(f'前缀匹配（走索引） {timeit(with_index):.2f} ms/次')
PY
python3 profile.py
# 预期：差 10 倍以上
```

## 四、动手 C：容量规划与压测纪律

### 第 1 步：从单机到集群

```bash
cat > plan.py <<'PY'
single_qps = 120          # 实测单机 QPS
target_peak = 3000        # 目标峰值
headroom = 1.5            # 余量 50%
redundancy = 1            # N+1

need = -(-int(target_peak * headroom) // single_qps)
print(f'单机 {single_qps} QPS，峰值 {target_peak}，余量 {headroom}x')
print(f'需要 {need} 台（向上取整）')
print(f'加 N+1 冗余 → {need + redundancy} 台')
print('\n但先确认：单机能优化到多少？扩机器前先做索引/缓存')
PY
python3 plan.py
# 预期：给出台数
```

### 第 2 步：压测纪律（避免自欺）

| 纪律 | 说明 |
| --- | --- |
| 固定数据量 | 空库压测没有意义 |
| 数据分布真实 | 热 key 与长尾都要有 |
| 预热 | JIT/缓存/连接池先热 |
| 测分位 | P95/P99 而不是平均 |
| 记录环境 | CPU/内存/网络/并发数 |

```bash
cat > bench_rules.md <<'MD'
1 压测数据量 ≥ 生产 1/10
2 并发从低到高，找拐点（QPS 不再涨而延迟暴涨）
3 每次只改一个变量
4 记录：优化前/后的 QPS/P95/P99 对照表
5 结论写"在 X 并发下 P95=Y"，不写"性能很好"
MD
cat bench_rules.md
# 预期：五条
```

### 第 3 步：拐点识别

```bash
for c in 5 10 20 40 80; do
  echo "--- 并发 $c ---"
  python3 bench.py $c 3 | tail -1
done
# 预期：并发升到某点后 QPS 不涨但 P99 暴涨 —— 这就是容量拐点
```

| 现象 | 含义 |
| --- | --- |
| QPS 随并发线性涨 | 还没到瓶颈 |
| QPS 平但延迟涨 | 已到拐点，再压只会排队 |
| 错误率上升 | 已过载 |

### 第 4 步：清理

```bash
pkill -f "server.py" 2>/dev/null; pkill -f "server2.py" 2>/dev/null; pkill -f "server3.py" 2>/dev/null
echo cleaned
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 平均快但用户喊慢 | 只看平均 | P95/P99 |
| 加索引没用 | 查询是左模糊 | `LIKE` 写法 |
| 加机器无改善 | 瓶颈在库/锁 | `profile.py` |
| 压测很好线上很差 | 数据量/分布不同 | 压测纪律 |
| 并发一高就崩 | 连接池/线程池不足 | 拐点测试 |

## 六、五个坑

1. **只看平均延迟**
   现象：尾部用户流失。
   怎么避免：看 P95/P99。

2. **空库压测**
   现象：线上数据一多就崩。
   怎么避免：≥1/10 生产数据量。

3. **上来就扩容**
   现象：花钱掩盖慢 SQL。
   怎么避免：索引→缓存→异步→扩容。

4. **左模糊还以为加了索引**
   现象：索引白建。
   怎么避免：改成前缀或全文索引。

5. **压测改多个变量**
   现象：不知道哪个生效。
   怎么避免：一次一个。

## 七、本章要点与练习

**要点**

- 性能看分位，不看平均；
- 优化顺序：索引 → 缓存 → 异步 → 扩容；
- 左模糊用不上普通索引；
- 压测要真实数据量、固定变量、找拐点；
- 容量 = 峰值×余量 ÷ 单机能力 + 冗余。

**练习**

1. 跑 `seed.py` 与 `server.py`，用 `bench.py` 记录基线 P95。
2. 加索引后再压，解释为什么提升有限。
3. 改成前缀匹配，再压一次对比。
4. 加 `lru_cache`，对比 QPS 变化。
5. 用 `plan.py` 算你系统的机器数，并说明先优化还是先扩容。
