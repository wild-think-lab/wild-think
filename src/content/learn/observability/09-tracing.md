---
title: 链路追踪落地：OpenTelemetry 接入、采样与上下文传播（手把手）
module: 进阶篇
summary: 从"三套追踪 SDK 各说各话"讲起，先讲清 OTel 的 API/SDK/Collector 三层与 OTLP 协议，再动手用纯 Python 实现 traceparent 透传、跑一遍 W3C 格式校验、做头部与尾部采样对比，最后给出接入清单与踩坑点。
minutes: 170
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：A/B 节纯 Python；C 节的 OTel SDK 与 Collector 给 pip 与二进制两条路，装不上不影响本章结论。

| 系统 | pip | 说明 |
| --- | --- | --- |
| Rocky 9/8 | `dnf install -y python3-pip` | 推荐 |
| CentOS 7 | `yum install -y python3-pip`；pip 版本旧需 `python3 -m pip install -U pip` | 可用 |
| Ubuntu/Debian | `apt install -y python3-pip` | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 实验 |
| pip（可选） | 装 OTel SDK |
| 端口 | 8301/8302 |

```bash
python3 -V; python3 -m pip --version 2>/dev/null || echo "无 pip（可选，不影响 A/B 节）"
mkdir -p ~/cn-lab/obs9 && cd ~/cn-lab/obs9
# 预期：Python 3.9+
```

## 一、先弄懂：三层与一条协议

### 三层

| 层 | 作用 | 换它意味着 |
| --- | --- | --- |
| API | 埋点接口 | 业务代码 |
| SDK | 采样、导出、资源 | 换实现不改代码 |
| Collector | 接收、批处理、路由 | 后端可换 |

### 一条协议

```text
OTLP（OpenTelemetry Protocol）：gRPC 4317 / HTTP 4318，protobuf 或 JSON
好处：应用只对接 OTLP，后端换 Jaeger/Tempo/商业 APM 都不用改代码
```

### traceparent 格式（W3C）

```text
00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
│  │                                │                │
│  └ trace-id（32 hex）              └ parent-id（16） └ flags（01=采样）
└ version
```

### 采样两派

| 派别 | 时机 | 优点 | 缺点 |
| --- | --- | --- | --- |
| 头部采样 | 请求开始时决定 | 开销低 | 可能丢关键 trace |
| 尾部采样 | 全部 span 收齐后决定 | 保留慢/错 | 需要 Collector 缓冲 |

## 二、动手 A：手写 traceparent 透传

### 第 1 步：生成与解析

```bash
cat > tp.py <<'PY'
import os, re, random

PAT = re.compile(r'^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$')

def new_traceparent(sampled=True):
    tid = os.urandom(16).hex()
    pid = os.urandom(8).hex()
    return f'00-{tid}-{pid}-{"01" if sampled else "00"}'

def parse(tp):
    m = PAT.match(tp or '')
    if not m:
        return None
    ver, tid, pid, flags = m.groups()
    if tid == '0' * 32 or pid == '0' * 16:
        return None                      # 全零非法
    return {'version': ver, 'trace_id': tid, 'parent_id': pid,
            'sampled': bool(int(flags, 16) & 1)}

tp = new_traceparent()
print('生成:', tp)
print('解析:', parse(tp))
print('非法全零:', parse('00-' + '0'*32 + '-' + '0'*16 + '-01'))
print('格式错误:', parse('00-abc-def-01'))
PY
python3 tp.py
# 预期：能生成与解析；全零/短 ID 被判非法
```

### 第 2 步：两个服务透传

```bash
cat > svca.py <<'PY'
import json, urllib.request, tp
from http.server import BaseHTTPRequestHandler, HTTPServer

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        incoming = self.headers.get('traceparent')
        ctx = tp.parse(incoming) or tp.parse(tp.new_traceparent())
        print('[A] 收到 trace', ctx['trace_id'][:8], 'parent', ctx['parent_id'][:8])
        # A 生成自己的 span id 作为下游的 parent
        child = f"00-{ctx['trace_id']}-{__import__('os').urandom(8).hex()}-{'01' if ctx['sampled'] else '00'}"
        req = urllib.request.Request('http://127.0.0.1:8302/', headers={'traceparent': child})
        with urllib.request.urlopen(req) as r:
            body = r.read()
        self.send_response(200); self.send_header('Content-Length', str(len(body)))
        self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass

HTTPServer(('127.0.0.1', 8301), H).serve_forever()
PY
cat > svcb.py <<'PY'
import json, tp
from http.server import BaseHTTPRequestHandler, HTTPServer

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        ctx = tp.parse(self.headers.get('traceparent'))
        print('[B] 收到 trace', ctx['trace_id'][:8] if ctx else 'NONE', 'parent', ctx['parent_id'][:8] if ctx else '-')
        body = json.dumps({'ok': True}).encode()
        self.send_response(200); self.send_header('Content-Length', str(len(body)))
        self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass

HTTPServer(('127.0.0.1', 8302), H).serve_forever()
PY
python3 svcb.py & python3 svca.py & sleep 1
curl -s -H "traceparent: $(python3 -c 'import tp;print(tp.new_traceparent())')" http://127.0.0.1:8301/
echo
# 预期：A/B 打印同一个 trace_id，parent 依次传递
```

| 检查 | 通过标准 |
| --- | --- |
| trace_id 一致 | A 与 B 相同 |
| parent 逐跳变 | B 的 parent = A 的新 span |
| 无 header 时 | 新建 trace，不报错 |

### 第 3 步：常见传播错误

| 错误 | 现象 |
| --- | --- |
| 直接转发原 header | 两条 span 同 parent，树变平 |
| 不传 header | 下游新建 trace，断链 |
| 传了但大小写错 | 部分框架读不到（HTTP/2 全小写） |
| 采样标志丢失 | 上游采了，下游不采 |

```bash
cat > badcase.py <<'PY'
import os
tid = os.urandom(16).hex()
same = f'00-{tid}-{os.urandom(8).hex()}-01'
print('错误做法：A 和 B 都用', same[:20], '... → 两 span 同 parent，层级丢失')
print('正确做法：B 的 parent 应为 A 自己新生成的 span_id')
PY
python3 badcase.py
# 预期：能说清"转发原 header"的问题
```

## 三、动手 B：头部采样 vs 尾部采样

### 第 1 步：头部采样（一致性哈希）

```bash
cat > headsample.py <<'PY'
import os

def keep(trace_id, ratio):
    # 取前 8 hex 转整数，按比例决定，保证同 trace 一致
    return (int(trace_id[:8], 16) / 0xFFFFFFFF) < ratio

ids = [os.urandom(16).hex() for _ in range(10000)]
for ratio in (0.01, 0.1, 0.5):
    kept = sum(keep(i, ratio) for i in ids)
    print(f'比例 {ratio:.0%}: 实际 {kept/len(ids):.2%}')
PY
python3 headsample.py
# 预期：实际比例接近设定值
```

### 第 2 步：尾部采样（保留慢与错）

```bash
cat > tailsample.py <<'PY'
import json, random

# 模拟 200 条 trace，每条带 duration 与 error
traces = []
for i in range(200):
    traces.append({'trace_id': f'{i:032x}',
                    'duration_ms': random.choice([20, 40, 80, 150, 900, 2500]),
                    'error': random.random() < 0.05})

def tail_keep(t, slow_ms=1000, err_rate=0.02):
    if t['error']: return True                 # 错误全留
    if t['duration_ms'] > slow_ms: return True  # 慢全留
    return random.random() < err_rate           # 其余抽样

kept = [t for t in traces if tail_keep(t)]
print(f'输入 {len(traces)} → 保留 {len(kept)}（{len(kept)/len(traces):.0%}）')
print('保留中的慢 trace:', sum(1 for t in kept if t['duration_ms'] > 1000))
print('保留中的错误 trace:', sum(1 for t in kept if t['error']))
print('被丢弃的慢 trace:', sum(1 for t in traces if t['duration_ms'] > 1000 and t not in kept))
PY
python3 tailsample.py
# 预期：慢与错 100% 保留，总量可控
```

| 方案 | 适合 |
| --- | --- |
| 头部 1%–10% | 高 QPS、成本敏感 |
| 尾部（慢+错全留） | 排障导向 |
| 混合 | 头部粗筛 + 尾部精筛 |

### 第 3 步：Collector 配置（尾部采样）

```bash
cat > otel-collector.yml <<'YAML'
receivers:
  otlp:
    protocols:
      grpc: {endpoint: 0.0.0.0:4317}
      http: {endpoint: 0.0.0.0:4318}
processors:
  batch: {timeout: 5s, send_batch_size: 1024}
  memory_limiter: {check_interval: 1s, limit_percentage: 75}
  tail_sampling:
    decision_wait: 10s
    policies:
      - name: errors
        type: status_code
        status_code: {status_codes: [ERROR]}
      - name: slow
        type: latency
        latency: {threshold_ms: 1000}
      - name: baseline
        type: probabilistic
        probabilistic: {sampling_percentage: 2}
exporters:
  otlphttp:
    endpoint: http://tempo:4318
service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [memory_limiter, tail_sampling, batch]
      exporters: [otlphttp]
YAML
cat otel-collector.yml
# 预期：先限流、再尾采样、再批处理
```

## 四、动手 C：接入清单与排错

### 第 1 步：接入六件事

| 步骤 | 内容 | 常见遗漏 |
| --- | --- | --- |
| 1 资源属性 | service.name/env/version | 没 version 无法对比发布 |
| 2 自动埋点 | HTTP/DB/Redis | 只埋入口 |
| 3 手动埋点 | 业务关键步骤 | 全部自动，业务黑盒 |
| 4 传播 | W3C traceparent | MQ 断链 |
| 5 采样 | 头部或尾部 | 采样不一致 |
| 6 导出 | OTLP + 重试 | 同步阻塞主流程 |

```bash
cat > checklist.md <<'MD'
- [ ] service.name / service.version / deployment.environment 已设置
- [ ] HTTP 客户端与服务端都注入 traceparent
- [ ] 数据库调用有 span（含语句模板，不含参数值）
- [ ] 异步消息带 trace 上下文
- [ ] 采样策略文档化（比例/规则）
- [ ] 导出异步 + 失败不阻塞业务
- [ ] 与日志打通：日志里打印 trace_id
MD
cat checklist.md
# 预期：七项可直接对号
```

### 第 2 步：OTel SDK 最小示例（可选）

```bash
python3 -m pip install -q opentelemetry-sdk opentelemetry-exporter-otlp 2>/dev/null \
  && echo "SDK 就绪" || echo "装不上就跳过（不影响本章结论）"
python3 - <<'PY' 2>/dev/null || echo "跳过 SDK 示例"
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import ConsoleSpanExporter, SimpleSpanProcessor
from opentelemetry.sdk.resources import Resource

provider = TracerProvider(resource=Resource.create({'service.name': 'demo'}))
provider.add_span_processor(SimpleSpanProcessor(ConsoleSpanExporter()))
trace.set_tracer_provider(provider)
t = trace.get_tracer('demo')
with t.start_as_current_span('handle') as s:
    with t.start_as_current_span('db.query'):
        pass
print('已导出两个 span（父子关系）')
PY
# 预期：打印 span JSON，parent_span_id 指向 handle
```

### 第 3 步：排错四问

| 现象 | 先问 |
| --- | --- |
| 只有入口 span | 客户端是否注入 header |
| trace 断在 MQ | 消息是否带 header |
| 采样后 trace 不全 | 是否按 span 随机 |
| 后端收不到 | Collector 是否 4317 通、exporter 报错 |

```bash
echo "排错顺序：应用 → Collector（/metrics 看 refused）→ 后端 → 存储/保留"
# 预期：打印排错链路
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 树变平 | 转发原 header | parent_id |
| 断链 | 缺传播 | 中间件配置 |
| 采样率不对 | 两处采样叠加 | 头部 + 尾部比例 |
| Collector 内存涨 | 缺 memory_limiter | 处理器顺序 |
| 追踪拖慢请求 | 同步导出 | 批处理 + 队列 |

## 六、五个坑

1. **只做自动埋点**
   现象：业务步骤是黑盒。
   怎么避免：关键业务手动 span。

2. **采样在两处各做一次**
   现象：实际 0.1% 而不是 10%。
   怎么避免：只在一处采样。

3. **span 里放 SQL 参数**
   现象：泄露数据 + 存储爆。
   怎么避免：只放语句模板。

4. **Collector 无限缓冲**
   现象：OOM。
   怎么避免：memory_limiter 前置。

5. **不打通日志**
   现象：有 trace 但看不到日志。
   怎么避免：日志打 trace_id。

## 七、本章要点与练习

**要点**

- OTel 三层：API/SDK/Collector，换后端不改代码；
- traceparent 四位：version-trace-parent-flags；
- 转发原 header 会让树变平；
- 头部采样省成本，尾部采样保关键；
- 接入看七项清单。

**练习**

1. 给 `svca.py` 加一个"下游超时"的分支，观察 trace 是否仍完整。
2. 把 `headsample.py` 比例改成 0.001，看实际精度。
3. 给 `tailsample.py` 加"慢且带特定属性"的规则。
4. 用 OTel SDK 加一个业务 span 并标注 order_id。
5. 写出你系统里 trace 断链最可能的三处位置。
