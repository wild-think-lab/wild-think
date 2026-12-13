---
title: 应用与依赖层排错：日志、线程、数据库（手把手）
module: 入门篇
summary: 从"接口 P99 突然 3 秒，服务自己说没毛病"讲起，先讲清"应用自己慢还是下游拖慢"的切分方法，再动手复现四类应用侧问题：线程卡死、连接池耗尽、慢 SQL、下游超时，每类都给一条定位命令与判据。
minutes: 180
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：全章 Python 标准库 + `sqlite3`，**不需要真实 MySQL**；D 节给 MySQL 侧的对照命令。

| 系统 | python3 | 说明 |
| --- | --- | --- |
| Rocky 9/8 | 自带 | 推荐 |
| CentOS 7 | `yum install -y python3` | 可用 |
| Ubuntu/Debian | 自带 | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 实验 |
| sqlite3 | Python 内置 |
| 端口 | 8601 |

```bash
python3 -V; python3 -c "import sqlite3; print(sqlite3.sqlite_version)"
mkdir -p ~/cn-lab/ts4 && cd ~/cn-lab/ts4
# 预期：Python 3.9+；sqlite 版本可见
```

### 装法与发行版差异（排查工具集）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 系统指标 | `yum install -y sysstat`（`sar`/`iostat`） | `dnf install -y sysstat` | `apt install -y sysstat` | 同 Ubuntu |
| IO/进程 | `yum install -y iotop` | `dnf install -y iotop` | `apt install -y iotop` | 同 Ubuntu |
| 系统调用 | `yum install -y strace` | `dnf install -y strace` | `apt install -y strace` | 同 Ubuntu |
| 性能分析 | `yum install -y perf` | `dnf install -y perf` | `apt install -y linux-tools-common linux-tools-generic` | `apt install -y linux-perf` |

> **EOL 坑**：Ubuntu/Debian 的 `perf` 包名与内核版本绑定，装不上时用 `linux-tools-$(uname -r)`；CentOS 7 的 `sar` 默认只保留 7 天数据，要改 `/etc/sysconfig/sysstat` 里的 `HISTORY`。

## 一、先弄懂：先切分"谁的锅"

### 三步切分

| 步 | 问题 | 手段 |
| --- | --- | --- |
| 1 | 是本服务慢还是调用慢 | 埋点分段计时 |
| 2 | 是等下游还是自己算 | 线程栈 / 火焰图 |
| 3 | 下游哪一类慢 | 连接池 / 慢查询 / 网络 |

### 四类症状对照

| 症状 | 典型原因 | 证据 |
| --- | --- | --- |
| 线程数涨满、CPU 低 | 全部阻塞在 IO/锁 | 线程栈同一位置 |
| 连接池等待时间长 | 池太小/连接泄漏 | 池指标 + 未归还栈 |
| 单条 SQL 慢 | 缺索引/数据量大 | 慢查询日志 + EXPLAIN |
| 下游超时 | 依赖抖动/超时设置不合理 | 依赖侧 P99 |

### 分段计时模板

```text
总耗时 = 排队 + 自身计算 + 下游调用 + 序列化
只要四段都测了，就不用猜
```

## 二、动手 A：分段计时，先定位到"哪一段"

### 第 1 步：写一个带分段的接口

```bash
cat > app.py <<'PY'
import json, time, threading, sqlite3, random
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DB = 'shop.db'
MODE = {'slow_sql': False, 'slow_downstream': False, 'leak': False}
LOCK = threading.Lock()

def init_db():
    con = sqlite3.connect(DB)
    con.execute('CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY, user TEXT, amount INT)')
    if con.execute('SELECT COUNT(*) FROM orders').fetchone()[0] == 0:
        con.executemany('INSERT INTO orders(user, amount) VALUES(?,?)',
                        [(f'user{i}', random.randint(1, 999)) for i in range(5000)])
    con.commit(); con.close()

def query():
    con = sqlite3.connect(DB, timeout=2)
    try:
        if MODE['slow_sql']:
            # 故意全表扫描 + 排序，制造慢查询
            return con.execute('SELECT * FROM orders ORDER BY amount DESC LIMIT 10').fetchall()
        return con.execute('SELECT * FROM orders WHERE id = ?', (random.randint(1, 5000),)).fetchall()
    finally:
        if not MODE['leak']:
            con.close()

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith('/mode'):
            for k in MODE:
                if k in self.path:
                    MODE[k] = 'on' in self.path
            body = json.dumps(MODE).encode()
            self.send_response(200); self.send_header('Content-Length', str(len(body)))
            self.end_headers(); self.wfile.write(body); return

        t0 = time.time()
        t_queue = 0.0
        rows = query()
        t_db = time.time() - t0
        t_down = 0.0
        if MODE['slow_downstream']:
            t1 = time.time(); time.sleep(1.2); t_down = time.time() - t1
        total = time.time() - t0
        body = json.dumps({'db_ms': round(t_db*1000), 'down_ms': round(t_down*1000),
                           'total_ms': round(total*1000), 'rows': len(rows)}).encode()
        self.send_response(200); self.send_header('Content-Length', str(len(body)))
        self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass

init_db()
ThreadingHTTPServer(('127.0.0.1', 8601), H).serve_forever()
PY
python3 app.py &
sleep 1
curl -s http://127.0.0.1:8601/ ; echo
# 预期：返回 db_ms 很小、total_ms 很小
```

### 第 2 步：分别打开三种"慢"

```bash
echo "--- 慢 SQL ---"; curl -s 'http://127.0.0.1:8601/mode?slow_sql=on' >/dev/null; curl -s http://127.0.0.1:8601/; echo
curl -s 'http://127.0.0.1:8601/mode?slow_sql=off' >/dev/null
echo "--- 慢下游 ---"; curl -s 'http://127.0.0.1:8601/mode?slow_downstream=on' >/dev/null; curl -s http://127.0.0.1:8601/; echo
curl -s 'http://127.0.0.1:8601/mode?slow_downstream=off' >/dev/null
# 预期：慢 SQL 时 db_ms 大；慢下游时 down_ms≈1200，db_ms 正常
```

| 分段结果 | 结论 |
| --- | --- |
| db_ms 大 | 数据库/查询 |
| down_ms 大 | 下游服务 |
| 两者都小但 total 大 | 排队/序列化/GC |
| 只有高并发时才慢 | 池/线程/锁 |

### 第 3 步：看"线程都在哪"

```bash
cat > threads.py <<'PY'
import threading, time, sys

def io_wait():
    time.sleep(30)

def lock_wait(lock):
    with lock:
        time.sleep(30)

lock = threading.Lock()
ts = [threading.Thread(target=io_wait, daemon=True) for _ in range(3)]
ts += [threading.Thread(target=lock_wait, args=(lock,), daemon=True) for _ in range(2)]
for t in ts: t.start()
time.sleep(0.5)

print(f'线程数 {threading.active_count()}')
frames = sys._current_frames()
for t in ts:
    f = frames.get(t.ident)
    if f:
        # 取最内层调用
        while f.f_back:
            f = f.f_back
        print(f'{t.name:<16} 卡在 {f.f_code.co_filename.split("/")[-1]}:{f.f_lineno} {f.f_code.co_name}')
PY
python3 threads.py
# 预期：多数卡在 time.sleep（io_wait/lock_wait），说明是阻塞型
```

| 栈特征 | 结论 |
| --- | --- |
| 大量卡在 socket read | 等下游 |
| 大量卡在 lock acquire | 锁竞争 |
| 大量卡在 CPU 函数 | 计算密集 |
| 线程数持续涨 | 泄漏/无池化 |

## 三、动手 B：连接池耗尽与泄漏

### 第 1 步：用信号量模拟池

```bash
cat > pool.py <<'PY'
import threading, time, random
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

POOL = threading.Semaphore(4)
STATS = {'wait_ms': [], 'timeout': 0, 'inflight': 0}
LEAK = {'on': False}

def get_conn():
    t0 = time.time()
    ok = POOL.acquire(timeout=0.5)
    STATS['wait_ms'].append((time.time() - t0) * 1000)
    return ok

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/stats':
            waits = STATS['wait_ms'][-50:]
            body = (f"inflight={STATS['inflight']} timeout={STATS['timeout']} "
                    f"avg_wait={sum(waits)/len(waits) if waits else 0:.1f}ms\n").encode()
            self.send_response(200); self.send_header('Content-Length', str(len(body)))
            self.end_headers(); self.wfile.write(body); return
        if self.path == '/leak?on':
            LEAK['on'] = True
        STATS['inflight'] += 1
        if not get_conn():
            STATS['timeout'] += 1; STATS['inflight'] -= 1
            self.send_response(503); self.end_headers(); return
        try:
            time.sleep(0.3)                    # 模拟查询
            if not LEAK['on']:
                POOL.release()                 # 正常归还
        finally:
            STATS['inflight'] -= 1
        body = b'ok'
        self.send_response(200); self.send_header('Content-Length', '2')
        self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass

ThreadingHTTPServer(('127.0.0.1', 8602), H).serve_forever()
PY
python3 pool.py &
sleep 1
curl -s http://127.0.0.1:8602/stats
# 预期：inflight=0
```

### 第 2 步：打满池并观察等待

```bash
cat > pressure.py <<'PY'
import concurrent.futures, urllib.request, collections, sys

def one(_):
    try:
        with urllib.request.urlopen('http://127.0.0.1:8602/', timeout=3) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code
    except Exception:
        return 'ERR'

with concurrent.futures.ThreadPoolExecutor(max_workers=20) as ex:
    print(collections.Counter(ex.map(one, range(100))))
PY
python3 pressure.py
curl -s http://127.0.0.1:8602/stats
# 预期：大量 503；avg_wait 接近 500ms（等池超时）
```

| 指标 | 判读 |
| --- | --- |
| avg_wait 高 | 池太小或占用久 |
| timeout 多 | 等不到连接 |
| inflight 长期满 | 泄漏或慢查询 |

### 第 3 步：造泄漏，看"永不归还"

```bash
python3 pool.py >/dev/null 2>&1 &   # 确保在跑
curl -s 'http://127.0.0.1:8602/leak?on' >/dev/null
python3 pressure.py
curl -s http://127.0.0.1:8602/stats
# 预期：第一轮后池被占死不还；后续全 503，inflight 回落但无可用连接
```

> 真实环境查泄漏：连接数持续增长且不随流量下降；看 `SHOW PROCESSLIST` 里 Sleep 很久的连接。

### 第 4 步：修复方式（三选一或组合）

| 手段 | 说明 |
| --- | --- |
| 用上下文管理器保证归还 | 根治 |
| 设连接最大存活时间 | 兜底 |
| 池大小按并发公式 | 防打满 |

```bash
cat > fix_pool.py <<'PY'
import contextlib

class Pool:
    def __init__(self, n):
        import threading
        self.sem = threading.Semaphore(n)
    @contextlib.contextmanager
    def conn(self):
        ok = self.sem.acquire(timeout=0.5)
        if not ok:
            raise TimeoutError('pool exhausted')
        try:
            yield object()
        finally:
            self.sem.release()          # 无论异常都归还

p = Pool(2)
with p.conn() as c:
    print('拿到连接', c)
print('已归还，信号量可用数正常')
PY
python3 fix_pool.py
# 预期：异常路径也能归还
```

## 四、动手 C：慢 SQL 与下游超时

### 第 1 步：用 EXPLAIN 看执行计划（sqlite 版）

```bash
python3 - <<'PY'
import sqlite3, time
con = sqlite3.connect('shop.db')

def timed(sql, params=()):
    t0 = time.time()
    rows = con.execute(sql, params).fetchall()
    return (time.time()-t0)*1000, len(rows)

ms1, n1 = timed('SELECT * FROM orders WHERE id = ?', (2500,))
ms2, n2 = timed('SELECT * FROM orders ORDER BY amount DESC LIMIT 10')
print(f'主键查 {ms1:.2f}ms {n1} 行；全表排序 {ms2:.2f}ms {n2} 行')

for sql in ('SELECT * FROM orders WHERE id = 2500',
            'SELECT * FROM orders ORDER BY amount DESC LIMIT 10'):
    print('\nEXPLAIN:', sql)
    for r in con.execute('EXPLAIN QUERY PLAN ' + sql):
        print('  ', r)
PY
# 预期：主键查走 INTEGER PRIMARY KEY；排序查询出现 SCAN + USE TEMP B-TREE
```

| 执行计划关键词 | 含义 |
| --- | --- |
| SEARCH ... USING INDEX | 走索引，好 |
| SCAN table | 全表扫 |
| USE TEMP B-TREE | 额外排序 |
| 预估行数巨大 | 需要限制范围 |

### 第 2 步：加索引看差异

```bash
python3 - <<'PY'
import sqlite3, time
con = sqlite3.connect('shop.db')
def t(sql):
    t0=time.time(); con.execute(sql).fetchall(); return (time.time()-t0)*1000
before = t('SELECT * FROM orders ORDER BY amount DESC LIMIT 10')
con.execute('CREATE INDEX IF NOT EXISTS idx_amount ON orders(amount)'); con.commit()
after = t('SELECT * FROM orders ORDER BY amount DESC LIMIT 10')
print(f'加索引前 {before:.2f}ms → 后 {after:.2f}ms')
for r in con.execute('EXPLAIN QUERY PLAN SELECT * FROM orders ORDER BY amount DESC LIMIT 10'):
    print(' ', r)
PY
# 预期：耗时下降，计划改为走索引
```

> MySQL 对照：`EXPLAIN SELECT ...`、`SHOW INDEX FROM t`、`SHOW PROCESSLIST` 看长事务；慢查询日志 `slow_query_log=ON, long_query_time=1`。

### 第 3 步：下游超时的正确姿势

| 设置 | 错误做法 | 正确做法 |
| --- | --- | --- |
| 超时 | 不设/设 30s | 按 P99 设（如 800ms） |
| 重试 | 无限重试 | 1–2 次 + 退避 |
| 熔断 | 无 | 连续失败即断开 |
| 降级 | 无 | 返回缓存/默认值 |

```bash
cat > timeout_demo.py <<'PY'
import time, urllib.request, socket

def call(url, timeout):
    t0 = time.time()
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return 'OK', (time.time()-t0)*1000
    except (socket.timeout, urllib.error.URLError) as e:
        return f'FAIL({type(e).__name__})', (time.time()-t0)*1000

# 下游故意慢 1.2s，客户端超时 0.8s
print(call('http://127.0.0.1:8601/', 0.5))
print('结论：超时必须小于上游给你的时间预算，并留重试余量')
PY
python3 timeout_demo.py
# 预期：超时在 500ms 左右返回 FAIL，而不是等 1.2s
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| CPU 低但响应慢 | 阻塞在 IO/锁 | 线程栈 |
| 线程数持续增长 | 无池化/泄漏 | 线程数与栈 |
| 长尾延迟 | 连接池等待 | avg_wait |
| 单接口慢其余正常 | 慢 SQL/缺索引 | EXPLAIN |
| 下游抖动放大 | 无超时/重试风暴 | 超时与重试配置 |
| 内存涨但无 OOM | 缓存无上限 | 缓存大小 |

## 六、五个坑

1. **只看总耗时**
   现象：永远定位不到段。
   怎么避免：分段计时。

2. **连接不归还**
   现象：跑一段时间后全 503。
   怎么避免：上下文管理器。

3. **超时设得比上游还长**
   现象：上游已放弃，下游还在跑。
   怎么避免：逐层递减。

4. **重试不带退避**
   现象：故障时流量翻倍。
   怎么避免：指数退避 + 熔断。

5. **加索引不看写放大**
   现象：读快了写慢了。
   怎么避免：评估写入量。

## 七、本章要点与练习

**要点**

- 先切分：排队 / 自身 / 下游 / 序列化；
- 线程栈是判断阻塞类型最快的证据；
- 池问题看 avg_wait 与 inflight；
- 慢 SQL 先看执行计划再加索引；
- 超时与重试必须逐层设计。

**练习**

1. 给 `app.py` 加"排队耗时"（用信号量模拟并发限制）并复现。
2. 把连接池改成泄漏模式，写出三条排查命令。
3. 用 EXPLAIN 对比"有索引/无索引"的计划差异。
4. 给 `timeout_demo.py` 加指数退避重试。
5. 写出你服务里最可能慢的三条 SQL 及优化方向。
