---
title: 链路追踪：一次请求到底慢在哪（手把手）
module: 入门篇
summary: 从"一次下单 2 秒，四个服务都说不慢"讲起，先讲清 trace/span/context 传播，再动手写一个带父子 span 的三服务调用链，把耗时拆到每一跳，最后从链路图反推瓶颈。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：全章用 Python 标准库（`http.server` + `urllib`），**不需要 Jaeger/OTel Collector**；D 节给 OTel 与 Jaeger 的对照。

| 系统 | Python | 说明 |
| --- | --- | --- |
| Rocky 9 / 8 | 自带 3.9+ | 推荐 |
| CentOS 7 | `yum install -y python3` | 可用 |
| Ubuntu / Debian | 自带 3.10+ | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 三个小服务 |
| curl | 触发请求 |
| 端口 | 8101/8102/8103 |

```bash
python3 -V; mkdir -p ~/cn-lab/obs4 && cd ~/cn-lab/obs4
# 预期：Python 3.9+
```

### 装法与发行版差异（Prometheus / Grafana / exporter）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Prometheus | 官方 tarball 解压到 `/usr/local/bin` | 同左（或 `dnf install -y golang-github-prometheus-prometheus`） | `apt install -y prometheus`（版本偏旧）或 tarball | 同 Ubuntu |
| 装 Grafana | 加官方源后 `yum install -y grafana` | `dnf install -y grafana` | `apt install -y grafana` | 同 Ubuntu |
| 装 node_exporter | 官方 tarball，四家同一份二进制 | 同左 | 同左 | 同左 |
| 系统指标工具 | `yum install -y sysstat` | `dnf install -y sysstat` | `apt install -y sysstat` | 同 Ubuntu |

> **EOL 坑**：CentOS 7 仓库里没有 Prometheus 包，必须用 tarball 或二进制；Grafana 官方源要求 systemd，CentOS 7 需 `systemctl daemon-reload` 后再 `enable --now grafana-server`。

## 一、先弄懂：trace、span 与传播

### 三个词

| 词 | 含义 | 例子 |
| --- | --- | --- |
| Trace | 一次完整请求 | 从网关到 DB |
| Span | 一个操作（有起止） | 查订单、调支付 |
| Context | 把 trace_id 传下去 | 请求头 |

### 一次请求的 span 树

```text
gateway (120ms)
├── order-api (110ms)
│   ├── mysql query (85ms)   ← 慢在这
│   └── cache get (2ms)
└── auth-api (8ms)
```

### 传播方式

| 方式 | 场景 |
| --- | --- |
| HTTP Header（traceparent） | 服务间 |
| MQ 消息属性 | 异步 |
| 线程/协程本地变量 | 进程内 |

### 要记录什么

| 字段 | 用途 |
| --- | --- |
| trace_id | 全局唯一 |
| span_id / parent_id | 还原树 |
| start / duration | 找慢 |
| status | 找错 |
| attributes | 定位（db.statement、http.route） |

## 二、动手 A：三个服务，一条链路

### 第 1 步：写一个可复用的追踪库

```bash
cat > tracer.py <<'PY'
import json, os, time, uuid, contextvars

TRACE = contextvars.ContextVar('trace_id', default=None)
SPAN = contextvars.ContextVar('span_id', default=None)
OUT = 'spans.jsonl'

def new_id():
    return uuid.uuid4().hex[:16]

def start(name, **attrs):
    tid = TRACE.get() or new_id()
    TRACE.set(tid)
    parent = SPAN.get()
    sid = new_id()
    SPAN.set(sid)
    return {'trace_id': tid, 'span_id': sid, 'parent_id': parent,
            'name': name, 'start': time.time(), 'attrs': attrs}

def end(span, status='OK'):
    span['duration_ms'] = round((time.time() - span['start']) * 1000, 1)
    span.pop('start')
    span['status'] = status
    with open(OUT, 'a', encoding='utf-8') as f:
        f.write(json.dumps(span, ensure_ascii=False) + '\n')
    SPAN.set(span['parent_id'])
    return span

def child_from_header(headers):
    """从上游请求头恢复 trace_id / parent span"""
    tid = headers.get('x-trace-id')
    pid = headers.get('x-span-id')
    if tid: TRACE.set(tid)
    if pid: SPAN.set(pid)
PY
python3 -c "import tracer; print('ok')"
# 预期：ok
```

### 第 2 步：写三个服务

```bash
cat > svc.py <<'PY'
import json, sys, time, urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
import tracer

NAME = sys.argv[1]; PORT = int(sys.argv[2])
NEXT = sys.argv[3] if len(sys.argv) > 3 else None
SLEEP = float(sys.argv[4]) if len(sys.argv) > 4 else 0.0

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        tracer.child_from_header(self.headers)
        sp = tracer.start(f'{NAME}.handle', path=self.path)
        time.sleep(SLEEP)                    # 模拟本服务耗时
        body = {'svc': NAME}
        if NEXT:
            sp2 = tracer.start(f'{NAME}.call_next')
            req = urllib.request.Request(NEXT, headers={
                'x-trace-id': tracer.TRACE.get(), 'x-span-id': tracer.SPAN.get()})
            try:
                with urllib.request.urlopen(req, timeout=5) as r:
                    body['next'] = json.loads(r.read())
                tracer.end(sp2)
            except Exception as e:
                tracer.end(sp2, status='ERROR')
                body['err'] = str(e)
                self.send_response(502); self.end_headers(); self.wfile.write(b'upstream error')
                tracer.end(sp, status='ERROR'); return
        tracer.end(sp)
        out = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(out)))
        self.end_headers(); self.wfile.write(out)
    def log_message(self, *a): pass

HTTPServer(('127.0.0.1', PORT), H).serve_forever()
PY
: > spans.jsonl
python3 svc.py auth 8103 "" 0.01 &
python3 svc.py order 8102 http://127.0.0.1:8103/ 0.30 &
python3 svc.py gateway 8101 http://127.0.0.1:8102/ 0.02 &
sleep 1
curl -s http://127.0.0.1:8101/ ; echo
# 预期：返回嵌套 JSON；spans.jsonl 出现 5 条左右 span
```

### 第 3 步：看 span 树

```bash
cat > tree.py <<'PY'
import json, collections

spans = [json.loads(l) for l in open('spans.jsonl', encoding='utf-8')]
by_parent = collections.defaultdict(list)
for s in spans:
    by_parent[s['parent_id']].append(s)
roots = by_parent.get(None, [])

def walk(pid, depth=0):
    for s in sorted(by_parent[pid], key=lambda x: x['duration_ms'], reverse=True):
        bar = '█' * max(1, int(s['duration_ms'] / 20))
        print(f"{'  '*depth}├─ {s['name']:<24} {s['duration_ms']:>7.1f}ms {s['status']} {bar}")
        walk(s['span_id'], depth + 1)

total = sum(r['duration_ms'] for r in roots)
print(f'trace 根耗时合计 {total:.0f}ms，span 数 {len(spans)}')
for r in roots:
    walk(r['span_id'], 1)
PY
python3 tree.py
# 预期：网关 → 订单 → 认证 三层树，order.handle 的 300ms 最显眼
```

| 看什么 | 结论 |
| --- | --- |
| 最长 span | 瓶颈所在 |
| 并列子 span 之和 vs 父 | 差值是"自身开销" |
| status=ERROR | 失败位置 |

## 三、动手 B：定位"慢在哪一跳"

### 第 1 步：算自身耗时（self time）

```bash
cat > selftime.py <<'PY'
import json, collections

spans = [json.loads(l) for l in open('spans.jsonl', encoding='utf-8')]
by_id = {s['span_id']: s for s in spans}
children = collections.defaultdict(list)
for s in spans:
    children[s['parent_id']].append(s)

rows = []
for s in spans:
    child_sum = sum(c['duration_ms'] for c in children[s['span_id']])
    rows.append((s['name'], s['duration_ms'], round(s['duration_ms'] - child_sum, 1)))

rows.sort(key=lambda r: r[2], reverse=True)
print(f"{'span':<26}{'总耗时':>8}{'自身':>8}")
for n, d, self_t in rows:
    print(f'{n:<26}{d:>8.1f}{self_t:>8.1f}')
PY
python3 selftime.py
# 预期：order.handle 自身约 300ms、auth.handle 自身约 10ms —— 慢在 order 自己
```

### 第 2 步：把 300ms 拆成"等待"和"计算"

```bash
cat > split.py <<'PY'
import json
spans = [json.loads(l) for l in open('spans.jsonl', encoding='utf-8')]
o = [s for s in spans if s['name'] == 'order.handle'][0]
c = [s for s in spans if s['name'] == 'order.call_next'][0]
print(f"order 总 {o['duration_ms']}ms = 自身 sleep {round(o['duration_ms']-c['duration_ms'],1)}ms + 下游 {c['duration_ms']}ms")
PY
python3 split.py
# 预期：自身约 300ms，下游（含 auth 的 10ms）约 10–20ms
```

### 第 3 步：模拟"下游变慢"再看结论

```bash
pkill -f 'svc.py auth' 2>/dev/null; sleep 0.3
python3 svc.py auth 8103 "" 0.80 &      # 把认证拖到 800ms
sleep 1
: > spans.jsonl
curl -s http://127.0.0.1:8101/ > /dev/null
python3 tree.py
python3 split.py
# 预期：瓶颈变为 order.call_next → auth.handle 800ms
```

| 变化 | 结论 |
| --- | --- |
| 自身大 | 优化本服务（CPU/锁/序列化） |
| 子 span 大 | 追下游 |
| 子 span 之和 < 父 | 本服务有隐藏开销（排队/GC） |

## 四、动手 C：采样、异步与工具对照

### 第 1 步：头部采样

```bash
cat > sample_trace.py <<'PY'
import json, random
# 生产常用：按 trace_id 哈希固定采样，保证同一 trace 全留或全丢
def keep(trace_id, ratio=0.2):
    return (int(trace_id[:8], 16) % 100) < ratio * 100

spans = [json.loads(l) for l in open('spans.jsonl', encoding='utf-8')]
kept = [s for s in spans if keep(s['trace_id'])]
print(f'{len(kept)}/{len(spans)} span 保留；trace 级一致：{len({s["trace_id"] for s in kept}) == 1}')
PY
python3 sample_trace.py
# 预期：按比例保留，且同 trace 的 span 全部保留或全部丢弃
```

### 第 2 步：异步链路（MQ）

| 场景 | 传播方式 |
| --- | --- |
| Kafka | message headers 带 traceparent |
| RabbitMQ | headers 属性 |
| 定时任务 | 新建 root trace + 业务 ID 关联 |

```bash
cat > async_demo.py <<'PY'
import json
# 模拟：生产消息时写入 trace 上下文，消费时恢复
msg = {'trace_id': 'aabbccdd11223344', 'span_id': '00112233', 'payload': {'order': 1024}}
headers = {'traceparent': f"00-{msg['trace_id']}-{msg['span_id']}-01"}
print('produce headers:', headers)
restored = headers['traceparent'].split('-')
print('consume -> trace', restored[1], 'parent', restored[2])
PY
python3 async_demo.py
# 预期：消费端恢复出同一 trace 与父 span
```

### 第 3 步：工具对照

| 工具 | 特点 | 适合 |
| --- | --- | --- |
| Jaeger | 老牌，UI 好 | 自建 |
| Tempo | 对象存储，便宜 | 大规模 |
| Zipkin | 轻 | 小团队 |
| OTel Collector | 标准协议汇聚 | 混合 |

```bash
echo "自建最小组合：应用 OTel SDK → Collector → Tempo/Jaeger；采样率 5%~20%，错误全采。"
# 预期：打印组合建议
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 只有一段 span | 未传播 context | 请求头 |
| span 树断在 MQ | 消息未带 header | 生产端 |
| 总耗时对不上 | 缺 span/采样不一致 | 采样策略 |
| 找不到慢点 | 粒度太粗 | 拆 DB/缓存 span |
| 追踪自身拖慢 | 同步上报 | 批量异步导出 |

## 六、五个坑

1. **只在网关打 trace**
   现象：下游全是散点。
   怎么避免：每跳都传 header。

2. **span 粒度太粗**
   现象："order 慢 500ms"，不知道为什么。
   怎么避免：DB、缓存、外部调用各一段。

3. **采样按 span 随机**
   现象：trace 缺胳膊少腿。
   怎么避免：按 trace_id 决定。

4. **把大对象塞 attributes**
   现象：存储爆炸。
   怎么避免：只放关键字段。

5. **忽略自身开销**
   现象：子 span 加起来 50ms，父 500ms 没人管。
   怎么避免：算 self time。

## 七、本章要点与练习

**要点**

- trace 是树，span 是节点，context 是线；
- 先看最长 span，再算 self time；
- 父子耗时差 = 本服务隐藏开销；
- 采样必须 trace 级一致；
- 异步链路要显式把上下文塞进消息。

**练习**

1. 把 `svc.py` 的 SLEEP 改成随机 0–500ms，跑 20 次找 P95 最慢的 span。
2. 给 `tracer.py` 加 `error` 属性记录异常类型。
3. 用 `tree.py` 输出改成按 self time 排序。
4. 设计一套采样规则：错误 100%、正常 10%。
5. 画出你系统里一条真实请求应有哪些 span。
