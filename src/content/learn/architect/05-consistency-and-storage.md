---
title: 第 5 章 · 数据一致性与存储选型（手把手）
module: 熟练篇
summary: 划清本地事务与分布式事务的边界，掌握最终一致的消息表、对账、补偿做法，按访问模式在五类存储中选型。本章用两个本地服务 + 一个"消息表"复现"扣钱成功但订单没建"的经典事故，并把最终一致补上，最后按访问模式做一次存储选型。
minutes: 200
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Kafka/MQ**：用 sqlite 表当"消息表"，用 Python 起两个本地 HTTP 服务模拟两个库，**全部离线可跑**。

| 系统 | Python 3 | sqlite3（可选 CLI） | 说明 |
| --- | --- | --- | --- |
| Rocky 9/8 | 自带 | `dnf install -y sqlite` | 推荐 |
| CentOS 7 | `yum install -y python3` | `yum install -y sqlite` | 已 EOL |
| Ubuntu/Debian | 自带 | `apt install -y sqlite3` | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 全流程 |
| 两个终端 | 起两个服务 |

```bash
python3 -V; mkdir -p ~/cn-lab/ar05 && cd ~/cn-lab/ar05
```

## 一、先弄懂：一致性四问

### 四问

| 问 | 决定 |
| --- | --- |
| 是否必须强一致？ | 强 → 同库同事务；弱 → 最终一致 |
| 出错能接受多久不一致？ | 决定对账频率 |
| 谁负责补偿？ | 必须有明确 owner |
| 用户看到什么？ | 中间态要不要展示 |

### 五类存储对照

| 存储 | 适合 | 不适合 |
| --- | --- | --- |
| 关系库（MySQL/PG） | 事务、复杂查询 | 超大规模写入 |
| KV（Redis） | 缓存、计数、会话 | 复杂查询、强持久 |
| 文档（MongoDB） | 半结构化、快速迭代 | 多文档事务重 |
| 搜索（ES） | 全文检索、聚合 | 作为唯一数据源 |
| 列式/分析（ClickHouse） | 大宽表统计 | 高频点更新 |

## 二、动手 A：复现"扣钱成功、订单没建"

### 第 1 步：两个"库"

```bash
cat > mock_services.py <<'PY'
import sqlite3, http.server, socketserver, threading, urllib.parse

def init():
    c = sqlite3.connect('pay.db')
    c.execute('CREATE TABLE IF NOT EXISTS account (uid TEXT PRIMARY KEY, balance INT)')
    c.execute('INSERT OR IGNORE INTO account VALUES ("u1", 1000)')
    c.commit(); c.close()

    c = sqlite3.connect('order.db')
    c.execute('CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, uid TEXT, amount INT)')
    c.commit(); c.close()

def hand(method):
    class H(http.server.BaseHTTPRequestHandler):
        def _send(self, code, body):
            b = body.encode(); self.send_response(code)
            self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)

        def do_GET(self):
            p = urllib.parse.urlparse(self.path); q = urllib.parse.parse_qs(p.query)
            uid = q.get('uid', ['u1'])[0]; amt = int(q.get('amt', ['0'])[0])
            oid = q.get('oid', ['o1'])[0]

            if p.path == '/debit':
                c = sqlite3.connect('pay.db')
                cur = c.execute('SELECT balance FROM account WHERE uid=?', (uid,))
                row = cur.fetchone()
                if not row or row[0] < amt:
                    return self._send(400, 'insufficient')
                c.execute('UPDATE account SET balance=balance-? WHERE uid=?', (amt, uid))
                c.commit(); c.close()
                return self._send(200, 'debited')

            if p.path == '/create':
                if q.get('fail', ['0'])[0] == '1':
                    return self._send(500, 'order service error')
                c = sqlite3.connect('order.db')
                c.execute('INSERT OR REPLACE INTO orders VALUES (?,?,?)', (oid, uid, amt))
                c.commit(); c.close()
                return self._send(200, 'created')

            if p.path == '/balance':
                c = sqlite3.connect('pay.db'); r = c.execute('SELECT balance FROM account').fetchone(); c.close()
                return self._send(200, str(r[0]))

            if p.path == '/orders':
                c = sqlite3.connect('order.db'); r = c.execute('SELECT * FROM orders').fetchall(); c.close()
                return self._send(200, str(r))

            self._send(404, 'no')
        def log_message(self, *a): pass
    return H

init()
import sys
port = int(sys.argv[1])
socketserver.TCPServer.allow_reuse_address = True
socketserver.TCPServer(('127.0.0.1', port), hand('GET')).serve_forever()
PY
python3 mock_services.py 18600 &
sleep 1
curl -sS "http://127.0.0.1:18600/balance"; echo
# 预期：1000
```

### 第 2 步：模拟"先扣钱后建单，建单失败"

```bash
curl -sS "http://127.0.0.1:18600/debit?amt=100&oid=o1"; echo
curl -sS "http://127.0.0.1:18600/create?amt=100&oid=o1&fail=1"; echo
curl -sS "http://127.0.0.1:18600/balance"; echo
curl -sS "http://127.0.0.1:18600/orders"; echo
# 预期：余额 900，订单为空 —— 钱扣了单没建，用户投诉
```

| 现象 | 后果 |
| --- | --- |
| 余额少 100 | 用户资产出错 |
| 无对应订单 | 无法对账、无法退款 |

## 三、动手 B：用"消息表"实现最终一致

### 第 1 步：本地事务内写"待发消息"

```bash
cat > reliable.py <<'PY'
import sqlite3, json, time, urllib.request, os

def init():
    c = sqlite3.connect('pay.db')
    c.execute('CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, '
              'payload TEXT, status TEXT DEFAULT "pending", created REAL)')
    c.commit(); c.close()

def debit_with_outbox(uid, amt, oid):
    """扣款与写消息在同一个本地事务里"""
    c = sqlite3.connect('pay.db')
    try:
        cur = c.execute('SELECT balance FROM account WHERE uid=?', (uid,))
        row = cur.fetchone()
        if not row or row[0] < amt:
            raise ValueError('insufficient')
        c.execute('UPDATE account SET balance=balance-? WHERE uid=?', (amt, uid))
        c.execute('INSERT INTO outbox (payload, created) VALUES (?,?)',
                  (json.dumps({'oid': oid, 'uid': uid, 'amt': amt}), time.time()))
        c.commit()          # 扣款与消息一起提交，要么都成功要么都失败
    finally:
        c.close()

def pump(fail_times=0):
    """后台投递：把 pending 消息发出去，成功则标记 sent"""
    c = sqlite3.connect('pay.db')
    rows = c.execute('SELECT id, payload FROM outbox WHERE status="pending"').fetchall()
    c.close()
    for rid, payload in rows:
        d = json.loads(payload)
        url = f"http://127.0.0.1:18600/create?amt={d['amt']}&oid={d['oid']}&uid={d['uid']}"
        if fail_times > 0:
            url += '&fail=1'; fail_times -= 1
        try:
            urllib.request.urlopen(url, timeout=2).read()
            c = sqlite3.connect('pay.db')
            c.execute('UPDATE outbox SET status="sent" WHERE id=?', (rid,))
            c.commit(); c.close()
            print(f'消息 {rid} 投递成功')
        except Exception as e:
            print(f'消息 {rid} 投递失败，保持 pending：{e}')

init()
debit_with_outbox('u1', 100, 'o2')
print('扣款与消息已同事务提交')
pump()
print('订单表:', urllib.request.urlopen('http://127.0.0.1:18600/orders').read().decode())
print('余额:', urllib.request.urlopen('http://127.0.0.1:18600/balance').read().decode())
PY
python3 reliable.py
# 预期：订单出现 o2，余额继续减少，状态一致
```

| 关键点 | 说明 |
| --- | --- |
| 同库同事务 | 扣款与消息原子 |
| 后台投递 | 失败不影响主流程 |
| 状态机 | pending → sent |

### 第 2 步：投递失败后重试

```bash
echo "== 第二次（模拟首次投递失败）=="
python3 - <<'PY'
import reliable as R
R.init()
R.debit_with_outbox('u1', 50, 'o3')
R.pump(fail_times=1)     # 第一次失败
import time; time.sleep(0.2)
R.pump()                 # 重试成功
print('余额:', __import__('urllib.request').request.urlopen('http://127.0.0.1:18600/balance').read().decode())
PY
# 预期：第一次失败保持 pending，第二次成功
```

### 第 3 步：幂等（重复投递不能重复建单）

```bash
cat > idem.py <<'PY'
import sqlite3, urllib.request

# 业务侧幂等：orders.id 是主键，重复插入用 INSERT OR REPLACE（或先查再插）
for _ in range(3):
    try:
        urllib.request.urlopen('http://127.0.0.1:18600/create?amt=10&oid=o9&uid=u1', timeout=2).read()
    except Exception as e:
        print('err', e)
c = sqlite3.connect('order.db')
print('o9 的行数:', c.execute('SELECT COUNT(*) FROM orders WHERE id="o9"').fetchone()[0])
c.close()
PY
python3 idem.py
# 预期：行数为 1（幂等），不会重复建单
```

## 四、动手 C：对账与存储选型

### 第 1 步：核对账

```bash
cat > reconcile.py <<'PY'
import sqlite3

pay = sqlite3.connect('pay.db')
orders = sqlite3.connect('order.db')

# 规则：每笔已发送消息都必须有对应订单
sent = pay.execute('SELECT payload FROM outbox WHERE status="sent"').fetchall()
missing = []
for (p,) in sent:
    import json
    d = json.loads(p)
    n = orders.execute('SELECT COUNT(*) FROM orders WHERE id=?', (d['oid'],)).fetchone()[0]
    if n == 0:
        missing.append(d['oid'])
print(f'已发送消息 {len(sent)} 条，缺订单 {len(missing)} 条: {missing}')

# 再核对：余额变化 = 成功订单金额之和
delta = 1000 - pay.execute('SELECT balance FROM account WHERE uid="u1"').fetchone()[0]
paid = orders.execute('SELECT COALESCE(SUM(amount),0) FROM orders WHERE uid="u1"').fetchone()[0]
print(f'余额减少 {delta}，订单合计 {paid}，{"✅ 一致" if delta == paid else "❌ 不一致"}')
PY
python3 reconcile.py
# 预期：显示差异（因为前面有失败的单），并给出缺单清单
```

| 对账频率 | 场景 |
| --- | --- |
| 准实时（分钟） | 资金类 |
| 每小时 | 订单类 |
| 每日 | 统计类 |

### 第 2 步：补偿动作清单

```bash
cat > compensate.md <<'MD'
# 补偿清单（每类不一致对应动作）
| 不一致 | 补偿 |
| 已扣款无订单 | 自动退款 + 通知用户 |
| 有订单未扣款 | 补扣（需风控确认）或标记待处理 |
| 重复建单 | 幂等键去重 + 人工核 |
| 金额不符 | 冻结并人工核，不做自动修正 |
MD
cat compensate.md
# 预期：四行
```

### 第 3 步：按访问模式选存储

```bash
cat > choose_store.py <<'PY'
scenarios = [
    ('用户余额与扣款', '强一致、点查', '关系库（事务）'),
    ('商品详情页', '高并发读、可缓存', '关系库 + Redis 缓存'),
    ('日志检索', '写入大、全文查', 'ES / Loki（非唯一源）'),
    ('订单统计报表', '大宽表聚合', 'ClickHouse / 数仓'),
    ('会话与验证码', '短生命周期、高频', 'Redis（设 TTL）'),
    ('商品图片元数据', '半结构化、字段常变', '文档库 或 JSON 列'),
]
for name, pattern, choice in scenarios:
    print(f'{name:<14}{pattern:<20}{choice}')
print('\n原则：事务性数据只有一个主库；缓存和搜索都不能当唯一数据源')
PY
python3 choose_store.py
# 预期：六行
```

### 第 4 步：一致性设计自检

```bash
cat > check.md <<'MD'
- [ ] 跨库操作是否都用了 outbox/消息表或事务消息
- [ ] 每条消息有幂等键
- [ ] 有对账任务且有 owner
- [ ] 每个不一致类型都有补偿动作
- [ ] 用户可见的中间态有明确文案
- [ ] 缓存不作为唯一数据源
MD
cat check.md
# 预期：六项
```

### 第 5 步：清理

```bash
pkill -f mock_services.py 2>/dev/null
rm -f pay.db order.db
echo cleaned
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 扣款了没订单 | 跨库无事务/无 outbox | `reliable.py` |
| 重复建单 | 无幂等键 | `idem.py` |
| 每天都有对账差异 | 无对账或规则错 | `reconcile.py` |
| 修数据越修越乱 | 无补偿清单 | `compensate.md` |
| 报表查不动 | 用错存储 | `choose_store.py` |

## 六、五个坑

1. **跨库直接开事务**
   现象：以为能回滚，其实不行。
   怎么避免：outbox / 事务消息。

2. **消息不幂等**
   现象：重试导致重复。
   怎么避免：业务主键/幂等键。

3. **对账缺失**
   现象：差异越积越多。
   怎么避免：定时对账 + 告警。

4. **用缓存当数据库**
   现象：缓存一清数据没了。
   怎么避免：主库唯一。

5. **自动"修正"资金差异**
   现象：越修越错。
   怎么避免：资金差异只冻结不自动改。

## 七、本章要点与练习

**要点**

- 先问四件事：强一致？容忍多久？谁补偿？用户看到什么；
- 跨库靠 outbox 实现"业务与消息原子"；
- 消息必须幂等；
- 对账是最终一致的兜底；
- 事务数据只有一个主库。

**练习**

1. 跑 `mock_services.py` 复现"扣钱成功单没建"。
2. 用 `reliable.py` 改成 outbox 方案并验证一致。
3. 用 `idem.py` 验证重复投递只建一单。
4. 用 `reconcile.py` 找出缺单并写补偿动作。
5. 用 `choose_store.py` 给你的 6 个场景选存储并写理由。
