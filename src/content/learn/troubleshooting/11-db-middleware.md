---
title: 数据库与中间件慢在哪：连接、语句、存储三层拆（手把手）
module: 进阶篇
summary: 从"DB 监控说 CPU 只有 20%，应用却超时"讲起，先讲清连接层/语句层/存储层三层的不同症状，再动手用 sqlite 复现三类慢：连接等待、缺索引全表扫、写放大与锁等待，各给一条定位命令与优化前后对比。
minutes: 180
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 不需要真 MySQL**：全章用 Python 内置 `sqlite3` 与线程；D 节给 MySQL/Redis 的对照命令。

| 系统 | sqlite3 CLI（可选） | Python |
| --- | --- | --- |
| Rocky 9/8 | `dnf install -y sqlite` | 自带 3.9+ |
| CentOS 7 | `yum install -y sqlite` | 需 `python3` |
| Ubuntu/Debian | `apt install -y sqlite3` | 自带 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 实验 |
| 磁盘 200MB | 造数据 |

```bash
python3 -V; python3 -c "import sqlite3;print('sqlite', sqlite3.sqlite_version)"
mkdir -p ~/cn-lab/ts11 && cd ~/cn-lab/ts11
# 预期：Python 3.9+；sqlite 版本
```

## 一、先弄懂：三层不同症状

### 三层

| 层 | 慢在哪 | 症状 |
| --- | --- | --- |
| 连接层 | 拿不到连接/握手 | 应用等连接、DB CPU 不高 |
| 语句层 | 单条 SQL 慢 | DB CPU 高、慢日志有记录 |
| 存储层 | 写放大/锁/刷盘 | IO 高、锁等待、提交慢 |

### 判断顺序

```text
应用侧超时 + DB CPU 低 → 先看连接层（池/网络/认证）
DB CPU 高 → 语句层（缺索引/坏 SQL）
IO 高 + 锁等待 → 存储层（写放大、大事务、刷盘）
```

### 三层的典型指标

| 层 | 指标 |
| --- | --- |
| 连接 | 活跃连接数、等待时长、拒绝数 |
| 语句 | QPS、慢查询数、P99 |
| 存储 | IOPS、await、锁等待时间、redo 大小 |

## 二、动手 A：连接层——池小与等待

### 第 1 步：造数据

```bash
cat > initdb.py <<'PY'
import sqlite3, random

con = sqlite3.connect('shop.db')
con.execute('CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY, user TEXT, amount INT, created TEXT)')
con.execute('CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, order_id INT, note TEXT)')
if con.execute('SELECT COUNT(*) FROM orders').fetchone()[0] == 0:
    con.executemany('INSERT INTO orders(user,amount,created) VALUES(?,?,?)',
                    [(f'user{i%500}', random.randint(1,999), '2026-12-13') for i in range(200000)])
    con.executemany('INSERT INTO events(order_id,note) VALUES(?,?)',
                    [(random.randint(1,200000), 'n'*20) for _ in range(200000)])
con.commit(); con.close()
print('数据就绪：orders 20 万，events 20 万')
PY
python3 initdb.py
ls -lh shop.db
# 预期：db 文件几十 MB
```

### 第 2 步：连接池等待

```bash
cat > pooltest.py <<'PY'
import sqlite3, threading, time, statistics

POOL = threading.Semaphore(2)
WAIT = []

def worker(i):
    t0 = time.time()
    ok = POOL.acquire(timeout=1.0)
    WAIT.append((time.time() - t0) * 1000)
    if not ok:
        return 'timeout'
    try:
        con = sqlite3.connect('shop.db', timeout=2)
        con.execute('SELECT * FROM orders WHERE id = ?', (i % 1000 + 1,)).fetchall()
        con.close()
        time.sleep(0.02)          # 模拟业务处理占用连接
    finally:
        POOL.release()
    return 'ok'

res = []
with __import__('concurrent').futures.ThreadPoolExecutor(max_workers=20) as ex:
    res = list(ex.map(worker, range(200)))

from collections import Counter
print(Counter(res))
print(f'平均等待 {statistics.mean(WAIT):.0f}ms  P95 {sorted(WAIT)[int(len(WAIT)*0.95)]:.0f}ms')
PY
python3 pooltest.py
# 预期：大量 timeout；等待接近 1000ms
```

| 判据 | 结论 |
| --- | --- |
| 等待时间 ≈ 超时值 | 池太小 |
| 池不释放 | 泄漏 |
| 池够但仍等 | 网络/认证慢 |

### 第 3 步：调池大小

```bash
cat > poolsize.py <<'PY'
def need(concurrency, hold_ms, budget_ms=1000):
    # 所需连接 ≈ 并发 × 占用时长 / 允许等待预算
    return max(1, round(concurrency * hold_ms / budget_ms))

for c, h in ((20, 20), (50, 20), (200, 50)):
    print(f'并发 {c}、占用 {h}ms → 需要约 {need(c, h)} 个连接')
PY
python3 poolsize.py
# 预期：给出按公式算的池大小
```

## 三、动手 B：语句层——缺索引

### 第 1 步：看执行计划

```bash
python3 - <<'PY'
import sqlite3, time
con = sqlite3.connect('shop.db')

def timed(sql, params=()):
    t0 = time.time(); rows = con.execute(sql, params).fetchall()
    return (time.time()-t0)*1000, len(rows)

cases = [
    ('按 user 查', 'SELECT * FROM orders WHERE user = ?', ('user42',)),
    ('按金额排序取前 10', 'SELECT * FROM orders ORDER BY amount DESC LIMIT 10', ()),
    ('范围查 + 排序', 'SELECT id,amount FROM orders WHERE amount > 900 ORDER BY amount LIMIT 100', ()),
]
for name, sql, p in cases:
    ms, n = timed(sql, p)
    print(f'{name}: {ms:.1f}ms {n} 行')
    for r in con.execute('EXPLAIN QUERY PLAN ' + sql, p):
        print('   ', r[3])
PY
# 预期：出现 SCAN orders（全表扫）与 USE TEMP B-TREE
```

| 计划 | 含义 |
| --- | --- |
| `SEARCH ... USING INDEX` | 走索引 |
| `SCAN orders` | 全表 20 万行 |
| `USE TEMP B-TREE` | 额外排序开销 |

### 第 2 步：加索引并复测

```bash
python3 - <<'PY'
import sqlite3, time
con = sqlite3.connect('shop.db')

def timed(sql, p=()):
    t0=time.time(); con.execute(sql, p).fetchall(); return (time.time()-t0)*1000

before = timed('SELECT * FROM orders WHERE user = ?', ('user42',))
con.execute('CREATE INDEX IF NOT EXISTS idx_user ON orders(user)')
con.execute('CREATE INDEX IF NOT EXISTS idx_amount ON orders(amount)')
con.commit()
after = timed('SELECT * FROM orders WHERE user = ?', ('user42',))
print(f'索引前 {before:.1f}ms → 后 {after:.1f}ms（{before/max(after,0.01):.0f}x）')
for r in con.execute('EXPLAIN QUERY PLAN SELECT * FROM orders WHERE user = ?', ('user42',)):
    print(' ', r[3])
PY
# 预期：耗时下降一个数量级，计划改为走索引
```

### 第 3 步：索引不是越多越好

| 代价 | 说明 |
| --- | --- |
| 写放大 | 每次写入维护索引 |
| 空间 | 索引占磁盘 |
| 选择器误判 | 统计信息过期 |

```bash
python3 - <<'PY'
import sqlite3, time
con = sqlite3.connect('shop.db')

# orders 上有 idx_user / idx_amount，events 上没有索引
t0 = time.time()
con.executemany('INSERT INTO orders(user,amount,created) VALUES(?,?,?)',
                [(f'u{i}', i, '2026-12-13') for i in range(2000)])
con.commit()
with_idx = time.time() - t0

t0 = time.time()
con.executemany('INSERT INTO events(order_id,note) VALUES(?,?)',
                [(i, 'x') for i in range(2000)])
con.commit()
no_idx = time.time() - t0

print(f'orders（3 个索引）插入 2000 行 {with_idx*1000:.0f}ms')
print(f'events（无索引）插入 2000 行 {no_idx*1000:.0f}ms')
PY
# 预期：有索引的表插入更慢（写放大）
```

## 四、动手 C：存储层——写放大与锁

### 第 1 步：逐条提交 vs 批量提交

```bash
python3 - <<'PY'
import sqlite3, time
con = sqlite3.connect('shop.db')

t0 = time.time()
for i in range(500):
    con.execute('INSERT INTO events(order_id,note) VALUES(?,?)', (i, 'a'))
    con.commit()                      # 每次提交 = 一次刷盘
per_row = time.time() - t0

t0 = time.time()
con.executemany('INSERT INTO events(order_id,note) VALUES(?,?)',
                [(i, 'b') for i in range(500)])
con.commit()
batch = time.time() - t0

print(f'逐条提交 {per_row:.2f}s → 批量提交 {batch:.2f}s（快 {per_row/max(batch,0.001):.0f}x）')
PY
# 预期：批量提交快一个数量级以上
```

| 模式 | 代价 |
| --- | --- |
| 逐条 commit | 每次 fsync |
| 批量 commit | 一次 fsync |
| 大事务 | 锁持有久、undo 大 |

### 第 2 步：锁等待

```bash
cat > locktest.py <<'PY'
import sqlite3, threading, time

def writer(name, hold):
    con = sqlite3.connect('shop.db', timeout=0.5)
    try:
        con.execute('BEGIN IMMEDIATE')
        con.execute('INSERT INTO events(order_id,note) VALUES(1,?)', (name,))
        time.sleep(hold)
        con.commit()
        print(f'{name} 提交成功')
    except sqlite3.OperationalError as e:
        print(f'{name} 失败: {e}')
    finally:
        con.close()

t1 = threading.Thread(target=writer, args=('长事务', 1.5))
t2 = threading.Thread(target=writer, args=('短事务', 0))
t1.start(); time.sleep(0.1); t2.start(); t1.join(); t2.join()
PY
python3 locktest.py
# 预期：短事务因 database is locked 失败（等待超 0.5s）
```

| 现象 | 结论 |
| --- | --- |
| `database is locked` | 锁等待超时 |
| 长事务持有 | 大事务/未提交 |
| 锁升级 | 读转写冲突 |

> MySQL 对照：`SHOW ENGINE INNODB STATUS` 看 `LATEST DETECTED DEADLOCK`；`information_schema.innodb_trx` 看长事务；`SHOW PROCESSLIST` 看 Sleep 连接。

### 第 3 步：三层定位清单

```bash
cat > layers.md <<'MD'
## 连接层
- [ ] 活跃连接数 / 上限
- [ ] 等待连接时长（avg/P95）
- [ ] 是否有未归还连接（Sleep 很久）
- [ ] 认证/DNS 反解是否慢

## 语句层
- [ ] 慢查询 Top10（按总耗时，不只看单次）
- [ ] 执行计划是否走索引
- [ ] 是否有 SELECT *
- [ ] 是否 N+1 查询

## 存储层
- [ ] IOPS 与 await
- [ ] 提交频率（fsync 次数）
- [ ] 大事务/长事务
- [ ] 锁等待与死锁
MD
cat layers.md
# 预期：三层各四项
```

### 第 4 步：中间件（Redis/MQ）对照

| 症状 | 先看 |
| --- | --- |
| Redis 慢 | 大 key、慢命令（`keys *`）、热 key |
| 连接被打满 | `maxclients`、客户端未复用 |
| MQ 堆积 | 消费速率、单条处理时长、预取 |
| 消息重复 | 幂等与重试策略 |

```bash
cat > mw.py <<'PY'
cases = [
    ('Redis 偶发 100ms+', '大 key / 慢命令 / 主从复制抖动'),
    ('Redis 连接数满', 'maxclients 或客户端未复用'),
    ('MQ 堆积不降', '消费者处理慢或预取过多'),
    ('MQ 重复消费', 'ack 时机与重试'),
]
for s, c in cases:
    print(f'{s:<24}{c}')
PY
python3 mw.py
# 预期：四条速查
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 应用超时但 DB CPU 低 | 连接层 | 池大小/等待 |
| DB CPU 高 | 缺索引/坏 SQL | 慢日志 + 计划 |
| IO 高 | 写放大/逐条提交 | 提交频率 |
| 偶发 locked/deadlock | 长事务/锁顺序 | 事务清单 |
| 慢查询数少但总耗时高 | 高频小查询 | 按总耗时排序 |
| 只有夜间慢 | 批量任务 | 任务时间窗 |

## 六、五个坑

1. **只看单次慢查询**
   现象：漏掉高频小查询。
   怎么避免：按总耗时排序。

2. **索引越多越好**
   现象：写入变慢。
   怎么避免：按查询建。

3. **大事务显"效率高"**
   现象：锁与 undo 爆炸。
   怎么避免：分批提交。

4. **连接池按感觉设**
   现象：要么等待要么浪费。
   怎么避免：按公式算 + 压测。

5. **忽略 N+1**
   现象：一条接口 200 次查询。
   怎么避免：批量查 + 缓存。

## 七、本章要点与练习

**要点**

- 三层症状不同：连接层等、语句层算、存储层刷；
- 连接数按"并发×占用/预算"估算；
- 慢查询按总耗时排序，不只看单次；
- 索引有写放大，按查询建；
- 逐条提交是最常见的写放大来源。

**练习**

1. 把 `pooltest.py` 的池从 2 调到 8，观察 timeout 变化。
2. 用 `EXPLAIN QUERY PLAN` 找出三个全表扫并加索引。
3. 对比 500 行"逐条提交"与"批量提交"的耗时。
4. 用 `locktest.py` 把等待调到 2 秒，观察是否成功。
5. 写出你系统里最可能的 N+1 查询与修复方案。
