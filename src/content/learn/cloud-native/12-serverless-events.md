---
title: Serverless 与事件驱动：什么时候值得（手把手）
module: 进阶篇
summary: 从"半夜没人访问，机器还开着烧钱"讲起，先讲清函数计算与常驻服务的模型差异、并发单位与冷启动从哪来，再动手用一个最小事件驱动系统验证至少一次投递、幂等消费、重试与死信，并实测"冷启动"到底花多少毫秒。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：主路线只用 Python 标准库 + 文件队列，**不需要任何云服务**；Knative/FaaS 平台放第 C 节选做。

| 系统 | Python | 说明 |
| --- | --- | --- |
| Rocky 9 / Rocky 8 | 自带 3.9+ | 推荐 |
| CentOS 7 | `yum install -y python3` | 可用 |
| Ubuntu / Debian | 自带 3.10+ | 推荐 |
| 云函数（选做） | 任意云厂商 | 需账号 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 标准库即可 |
| 2GB 内存 | 全部本地跑 |
| 一个"函数" | 下面会给 |

```bash
python3 -V
mkdir -p ~/cn-lab/serverless && cd ~/cn-lab/serverless
# 预期：Python 3.9 及以上
```

### 装法与发行版差异（kubectl / helm / kind / kustomize）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 kubectl | 官方二进制 | 官方二进制或 `dnf install -y kubectl` | `apt install -y kubectl` 或二进制 | 同 Ubuntu |
| 装 helm | `curl -fsSL https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3 \| bash` | 同左 | 同左 | 同左 |
| 装 kind | `curl -Lo kind https://kind.sigs.k8s.io/dl/v0.23.0/kind-linux-amd64 && chmod +x kind && sudo mv kind /usr/local/bin/` | 同左 | 同左 | 同左 |
| 装 kustomize | `go install sigs.k8s.io/kustomize/kustomize/v5@latest` 或下载二进制 | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 glibc 是 2.17，新版 `kind` / `istioctl` 需要 glibc ≥2.28，会报 `GLIBC_2.28 not found`；做云原生实验优先用 Rocky 9 或 Ubuntu 22.04。不想装集群就用 `kind create cluster`，一条命令起一个本地集群。

## 一、先弄懂：模型、并发与冷启动

### 两种模型

| 维度 | 常驻服务 | 函数计算 |
| --- | --- | --- |
| 计费 | 按机器时长 | 按调用次数 × 时长 |
| 空闲成本 | 一直付费 | 接近 0（缩零） |
| 并发单位 | 进程/线程 | 实例（一实例一并发） |
| 状态 | 可常驻内存 | 无状态，靠外部存储 |
| 启动 | 一次 | 每次冷启动可能重建 |

### 冷启动从哪来

```text
调度 → 拉镜像/解压 → 启动运行时 → 加载依赖 → 初始化连接 → 处理第一个请求
```

| 阶段 | 典型耗时 | 优化 |
| --- | --- | --- |
| 调度 | 50–500ms | 预热池 |
| 拉镜像 | 0.5–5s | 更小镜像、本地缓存 |
| 运行时启动 | 100ms–1s | 轻运行时（Go/Python） |
| 依赖加载 | 100ms–3s | 精简依赖、懒加载 |
| 建连 | 50–500ms | 连接复用（放全局） |

### 事件驱动的三条铁律

| 铁律 | 含义 |
| --- | --- |
| 至少一次 | 队列可能重复投递 |
| 必须幂等 | 用业务主键去重 |
| 有死信 | 重试 N 次后进 DLQ，人工处理 |

### 什么时候值得

| 场景 | 适合 |
| --- | --- |
| 突发、稀疏（每天几百次） | 适合 |
| 长连接/WebSocket | 不适合 |
| 重计算、长任务（> 15 分钟） | 不适合 |
| 事件处理（上传图片、消息） | 适合 |

## 二、动手 A：写一个最小事件驱动系统

### 第 1 步：定义"函数"与队列

```bash
mkdir -p queue done dlq
cat > fn.py <<'PY'
import json, os, sys, time
from datetime import datetime

# 模拟"函数"：输入一个事件，输出处理结果
def handle(event: dict) -> dict:
    # 故意做点耗时的事，便于观察
    time.sleep(0.05)
    return {'order_id': event['order_id'], 'amount': event['amount'] * 2,
            'handled_at': datetime.now().isoformat(timespec='seconds')}

if __name__ == '__main__':
    path = sys.argv[1]
    event = json.load(open(path, encoding='utf-8'))
    out = handle(event)
    print(json.dumps(out, ensure_ascii=False))
PY
cat > queue/e1.json <<'JSON'
{"order_id": "o1", "amount": 100}
JSON
python3 fn.py queue/e1.json
# 预期：输出 order_id=o1、amount=200
```

### 第 2 步：写"至少一次"的消费者（带幂等）

```bash
cat > worker.py <<'PY'
import json, os, shutil, sys, time, hashlib
from pathlib import Path

QUEUE, DONE, DLQ = Path('queue'), Path('done'), Path('dlq')
for d in (QUEUE, DONE, DLQ):
    d.mkdir(exist_ok=True)

def key_of(event):
    return hashlib.sha256(event['order_id'].encode()).hexdigest()[:16]

def process(path: Path, max_retry=2):
    event = json.loads(path.read_text(encoding='utf-8'))
    k = key_of(event)
    if (DONE / f'{k}.json').exists():
        print(f'[skip] {event["order_id"]} 已处理过（幂等）')
        path.unlink()
        return 'skipped'
    for attempt in range(1, max_retry + 2):
        try:
            if event.get('amount', 0) < 0:
                raise ValueError('金额为负，业务拒绝')
            out = {'order_id': event['order_id'], 'amount': event['amount'] * 2}
            (DONE / f'{k}.json').write_text(json.dumps(out, ensure_ascii=False), encoding='utf-8')
            path.unlink()
            print(f'[ok] {event["order_id"]} 第{attempt}次成功')
            return 'ok'
        except Exception as e:
            print(f'[retry {attempt}] {event["order_id"]} {e}')
            time.sleep(0.2 * attempt)
    shutil.move(str(path), DLQ / path.name)
    print(f'[dlq] {event["order_id"]} 进死信')
    return 'dlq'

if __name__ == '__main__':
    files = sorted(QUEUE.glob('*.json'))
    print(f'待处理 {len(files)} 条')
    stats = {}
    for f in files:
        r = process(f)
        stats[r] = stats.get(r, 0) + 1
    print('汇总:', stats)
PY
python3 worker.py
ls done | head -3
# 预期：ok=1，done 下出现一个结果文件
```

### 第 3 步：制造重复投递（验证幂等）

```bash
cp done/*.json /dev/null 2>/dev/null
cat > queue/e1-again.json <<'JSON'
{"order_id": "o1", "amount": 100}
JSON
python3 worker.py
# 预期：[skip] o1 已处理过（幂等）—— 重复投递不会重复计算结果
```

| 机制 | 你刚验证了 |
| --- | --- |
| 至少一次 | 同一事件投两次 |
| 幂等 | 第二次被 skip |
| 去重键 | 业务主键（order_id）的哈希 |

### 第 4 步：造失败与死信

```bash
cat > queue/bad.json <<'JSON'
{"order_id": "o-bad", "amount": -5}
JSON
python3 worker.py
ls dlq
# 预期：重试 3 次后进 dlq；queue 里不再有 bad.json
```

## 三、动手 B：实测冷启动

### 第 1 步：写一个"冷启动"测量

```bash
cat > coldstart.py <<'PY'
import subprocess, sys, time, json
from pathlib import Path

Path('bench').mkdir(exist_ok=True)
Path('bench/in.json').write_text(json.dumps({'order_id': 'bench', 'amount': 1}), encoding='utf-8')

t0 = time.perf_counter()
subprocess.run([sys.executable, 'fn.py', 'bench/in.json'], capture_output=True)
print(f'冷启动+处理 总耗时: {(time.perf_counter()-t0)*1000:.0f}ms')

t0 = time.perf_counter()
subprocess.run([sys.executable, 'fn.py', 'bench/in.json'], capture_output=True)
print(f'第二次（OS 缓存已热）: {(time.perf_counter()-t0)*1000:.0f}ms')
PY
for i in 1 2 3; do python3 coldstart.py; done
# 预期：首次通常比第二次慢（Python 解释器启动 + 依赖导入）
```

### 第 2 步：用"常驻进程"对比（省掉启动成本）

```bash
cat > server.py <<'PY'
import json, time
from http.server import BaseHTTPRequestHandler, HTTPServer

class H(BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get('Content-Length', 0))
        ev = json.loads(self.rfile.read(n) or b'{}')
        out = {'order_id': ev.get('order_id'), 'amount': ev.get('amount', 0) * 2}
        body = json.dumps(out).encode()
        self.send_response(200); self.send_header('Content-Length', str(len(body))); self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a): pass

HTTPServer(('127.0.0.1', 8089), H).serve_forever()
PY
python3 server.py &
sleep 1
python3 - <<'PY'
import json, time, urllib.request
payload = json.dumps({'order_id': 'x', 'amount': 2}).encode()
t = time.perf_counter()
for _ in range(20):
    req = urllib.request.Request('http://127.0.0.1:8089', data=payload, headers={'Content-Type': 'application/json'})
    urllib.request.urlopen(req).read()
print(f'常驻服务 20 次平均: {(time.perf_counter()-t)/20*1000:.1f}ms')
PY
kill %1 2>/dev/null
# 预期：常驻每次约 1–3ms，远低于冷启动
```

| 测法 | 结果含义 |
| --- | --- |
| 每次起新进程 | 含解释器/依赖启动（真实冷启动） |
| 常驻进程 | 只有业务耗时 |
| 差值 | 冷启动的代价 |

### 第 3 步：降低冷启动的四个手段

| 手段 | 效果 | 代价 |
| --- | --- | --- |
| 更小镜像/更少依赖 | 大 | 无 |
| 全局初始化（连接复用） | 中 | 需注意并发安全 |
| 预热/最小实例数 | 大 | 一直付费 |
| 换轻运行时（Go） | 大 | 重写 |

```bash
echo "经验：交互型接口冷启动 > 500ms 就该考虑最小实例数；批处理型可以容忍数秒。"
# 预期：打印经验值
```

## 四、动手 C：平台化（选做）

### 第 1 步：Knative 的思路（不强求装）

| 组件 | 作用 |
| --- | --- |
| Serving | 缩零 + 按请求自动扩 |
| Eventing | 事件源 → Broker → Trigger |

```bash
kubectl get ns 2>/dev/null | head -3 && echo "有集群时可装 Knative，约需 2GB 内存；资源不足就跳过"
# 预期：打印提示（本章不依赖）
```

### 第 2 步：云函数的工程约束

| 约束 | 应对 |
| --- | --- |
| 无状态 | 状态放 Redis/DB/对象存储 |
| 执行时长上限 | 长任务拆成步骤/编排 |
| 并发模型 | 一实例一并发，注意连接数 |
| 本地盘临时 | 只当缓存，别当存储 |
| 日志 | 结构化输出到 stdout |

```bash
cat > contract.md <<'MD'
# 函数契约
- 入参：{order_id, amount}
- 出参：{order_id, amount, handled_at}
- 幂等键：order_id
- 失败：重试 2 次后进 DLQ
- 超时：1s（超过由平台杀进程）
- 副作用：只写 done/，不直接改业务库
MD
head -6 contract.md
# 预期：契约可读
```

### 第 3 步：成本护栏

| 风险 | 护栏 |
| --- | --- |
| 死循环调用 | 最大调用次数 + 预算告警 |
| 事件风暴 | 队列限流 + 消费并发上限 |
| 长时间运行 | 超时强制 + 长任务转批 |
| 闲置实例 | 最小实例数按 SLA 设，不盲目预热 |

```bash
echo "成本公式：月成本 ≈ 调用次数 × 平均时长 × 单价 + 最小实例数 × 常驻单价。"
# 预期：打印公式
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 同一订单算两次 | 无幂等键 | done 目录/去重表 |
| 事件消失 | 消费失败未重试 | dlq 与日志 |
| 冷启动 3 秒+ | 依赖太重/镜像大 | 启动耗时分解 |
| 缩零后首请求超时 | 冷启动超过客户端超时 | 最小实例数 |
| 并发上不去 | 一实例一并发 + 限流 | 平台并发配置 |
| 账单暴涨 | 事件风暴/重试放大 | 调用量与重试次数 |

## 六、五个坑

1. **把状态放进程内存**
   现象：扩容/缩零后数据丢。
   怎么避免：外部存储。

2. **不做幂等**
   现象：重试导致重复扣款。
   怎么避免：业务主键去重。

3. **重试无上限**
   现象：坏消息把队列堵死。
   怎么避免：重试 N 次进 DLQ。

4. **给交互接口缩零**
   现象：首个用户总是慢。
   怎么避免：最小实例数 ≥ 1。

5. **在函数里做长任务**
   现象：超时被杀，任务半途而废。
   怎么避免：拆步骤/编排引擎。

## 七、本章要点与练习

**要点**

- 函数的优势是"按用付费 + 缩零"，代价是冷启动与无状态约束；
- 事件驱动必须假设"至少一次"，所以必须幂等；
- 重试要有上限，失败进死信；
- 冷启动可用更小依赖、全局初始化、预热来压；
- 成本要算"调用量 × 时长 + 常驻实例"。

**练习**

1. 把 `worker.py` 的 `max_retry` 改成 0，观察坏消息直接进 DLQ。
2. 给 `fn.py` 加一个 0.3 秒的初始化（模拟建连放全局），比较冷启动变化。
3. 用 `time` 统计 100 次冷启动的 P50/P95。
4. 给 `server.py` 加一个并发压测，观察连接复用效果。
5. 写一条成本告警规则：日调用量超过基线 3 倍时告警。
