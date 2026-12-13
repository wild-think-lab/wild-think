---
title: 大流量与容量类故障：从排队看起（手把手）
module: 进阶篇
summary: 从"大促开始 3 分钟全线超时"讲起，先讲清利用率/排队/丢弃三者的关系与利特尔法则，再动手用一个可控的小服务压出"拐点"，算出容量上限，并按限流→排队→扩容→降级的顺序做一次完整处置演练。
minutes: 180
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 不需要压测工具**：全章用 Python 标准库（线程 + HTTP），**不需要 wrk/ab/jmeter**；D 节给 ab/wrk 对照。

| 系统 | Python | 说明 |
| --- | --- | --- |
| Rocky 9/8 | 3.9+ | 推荐 |
| CentOS 7 | `yum install -y python3` | 可用 |
| Ubuntu/Debian | 3.10+ | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 服务 + 压测 |
| 端口 | 9001 |
| 2 核以上 | 更有意义 |

```bash
nproc; python3 -V; mkdir -p ~/cn-lab/ts12 && cd ~/cn-lab/ts12
# 预期：核数与 Python 版本
```

### 装法与发行版差异（排查工具集）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 系统指标 | `yum install -y sysstat`（`sar`/`iostat`） | `dnf install -y sysstat` | `apt install -y sysstat` | 同 Ubuntu |
| IO/进程 | `yum install -y iotop` | `dnf install -y iotop` | `apt install -y iotop` | 同 Ubuntu |
| 系统调用 | `yum install -y strace` | `dnf install -y strace` | `apt install -y strace` | 同 Ubuntu |
| 性能分析 | `yum install -y perf` | `dnf install -y perf` | `apt install -y linux-tools-common linux-tools-generic` | `apt install -y linux-perf` |

> **EOL 坑**：Ubuntu/Debian 的 `perf` 包名与内核版本绑定，装不上时用 `linux-tools-$(uname -r)`；CentOS 7 的 `sar` 默认只保留 7 天数据，要改 `/etc/sysconfig/sysstat` 里的 `HISTORY`。

## 一、先弄懂：排队三定律

### 三个量

| 量 | 含义 |
| --- | --- |
| 到达率 λ | 每秒来多少请求 |
| 服务时间 S | 单请求处理多久 |
| 并发 c | 能同时处理多少 |

### 利特尔法则

```text
队列长度 L = 到达率 λ × 停留时间 W
系统能承受的 λ ≈ c / S
例：c=8 并发，S=100ms → 上限约 80 req/s
超过上限：排队变长 → 延迟上升 → 超时 → 重试 → 更拥塞
```

### 三个危险区

| 区 | 利用率 | 表现 |
| --- | --- | --- |
| 舒适 | < 70% | 延迟平稳 |
| 临界 | 70%–90% | 延迟抖动，长尾出现 |
| 过载 | > 90% | 排队爆炸，吞吐下降 |

### 处置顺序

```text
1 限流（立刻，保护系统）
2 排队/超时收紧（减少无效占用）
3 扩容（有时间才做）
4 降级（牺牲非核心）
```

## 二、动手 A：压出拐点

### 第 1 步：写一个可控并发的服务

```bash
cat > svc.py <<'PY'
import time, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

CONC = 8
SEM = threading.Semaphore(CONC)
STAT = {'ok': 0, 'reject': 0, 'inflight': 0}
WORK_MS = 100

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        global WORK_MS
        if self.path.startswith('/work'):
            WORK_MS = int(self.path.split('=')[1])
            body = f'work={WORK_MS}ms'.encode()
            self.send_response(200); self.send_header('Content-Length', str(len(body)))
            self.end_headers(); self.wfile.write(body); return
        if self.path == '/stats':
            body = f"ok={STAT['ok']} reject={STAT['reject']} inflight={STAT['inflight']} conc={CONC} work={WORK_MS}\n".encode()
            self.send_response(200); self.send_header('Content-Length', str(len(body)))
            self.end_headers(); self.wfile.write(body); return
        STAT['inflight'] += 1
        got = SEM.acquire(timeout=0.2)          # 排队超过 200ms 即拒绝（模拟限流）
        if not got:
            STAT['reject'] += 1; STAT['inflight'] -= 1
            self.send_response(503); self.send_header('Content-Length','0'); self.end_headers(); return
        try:
            time.sleep(WORK_MS / 1000)
            STAT['ok'] += 1
            self.send_response(200); self.send_header('Content-Length','0'); self.end_headers()
        finally:
            SEM.release(); STAT['inflight'] -= 1
    def log_message(self, *a): pass

ThreadingHTTPServer(('127.0.0.1', 9001), H).serve_forever()
PY
python3 svc.py & sleep 1
curl -s http://127.0.0.1:9001/stats
# 预期：conc=8 work=100
```

### 第 2 步：阶梯加压找吞吐拐点

```bash
cat > loadtest.py <<'PY'
import concurrent.futures, urllib.request, time, statistics

def one(_):
    t0 = time.time()
    try:
        with urllib.request.urlopen('http://127.0.0.1:9001/', timeout=3) as r:
            return r.status, (time.time()-t0)*1000
    except urllib.error.HTTPError as e:
        return e.code, (time.time()-t0)*1000
    except Exception:
        return 'ERR', (time.time()-t0)*1000

for conc in (1, 4, 8, 16, 32, 64):
    n = 200
    t0 = time.time()
    with concurrent.futures.ThreadPoolExecutor(max_workers=conc) as ex:
        res = list(ex.map(one, range(n)))
    dt = time.time() - t0
    ok = sum(1 for c, _ in res if c == 200)
    rej = sum(1 for c, _ in res if c == 503)
    lat = sorted(l for _, l in res)
    print(f'并发 {conc:>2}: 吞吐 {n/dt:6.1f} req/s  ok={ok:>3} 503={rej:>3} '
          f'P50 {lat[len(lat)//2]:.0f}ms P99 {lat[int(len(lat)*0.99)]:.0f}ms')
PY
python3 loadtest.py
# 预期：并发超 8 后 503 增多、P99 上升；吞吐在某个并发后不再增长
```

| 现象 | 结论 |
| --- | --- |
| 吞吐随并发线性涨 | 未饱和 |
| 吞吐平、延迟涨 | 到拐点 |
| 吞吐降、503 多 | 过载 |
| P99 远高于 P50 | 排队严重 |

### 第 3 步：算出理论上限并对照

```bash
python3 - <<'PY'
CONC, WORK_MS = 8, 100
print(f'理论上限 ≈ {CONC} / {WORK_MS/1000}s = {CONC/(WORK_MS/1000):.0f} req/s')
print('实测吞吐若明显低于此值：说明有额外开销（GIL、锁、上下文切换）')
PY
# 预期：理论上限 80 req/s，与实测对照
```

## 三、动手 B：按顺序处置

### 第 1 步：限流（第一优先）

| 限流位置 | 优点 | 缺点 |
| --- | --- | --- |
| 入口网关 | 保护全局 | 粒度粗 |
| 服务内信号量 | 精确 | 占用线程 |
| 客户端自适应 | 平滑 | 实现复杂 |

```bash
# 把允许排队时间从 200ms 收紧到 50ms（更早拒绝，更快失败）
sed -i 's/timeout=0.2/timeout=0.05/' svc.py
pkill -f 'python3 svc.py'; sleep 0.5; python3 svc.py & sleep 1
python3 loadtest.py
# 预期：503 更早出现，但 P99 明显下降（快速失败优于拖死）
```

### 第 2 步：收紧超时与重试

| 项 | 错误 | 正确 |
| --- | --- | --- |
| 服务端排队 | 无限等 | 有上限即拒绝 |
| 客户端超时 | 30s | 按 P99 设 |
| 重试 | 立即重试 3 次 | 退避 + 上限 + 熔断 |

```bash
cat > retry.py <<'PY'
import random, time

def retry_with_backoff(fn, tries=3, base=0.05):
    for i in range(tries):
        try:
            return fn()
        except Exception:
            if i == tries - 1:
                raise
            sleep = base * (2 ** i) + random.uniform(0, base)
            time.sleep(sleep)
    return None

calls = {'n': 0}
def flaky():
    calls['n'] += 1
    if calls['n'] < 3:
        raise RuntimeError('downstream busy')
    return 'ok'

print('结果:', retry_with_backoff(flaky), '尝试次数:', calls['n'])
PY
python3 retry.py
# 预期：第 3 次成功，间隔递增
```

### 第 3 步：扩容（要算清楚）

```bash
python3 - <<'PY'
PEAK_QPS, WORK_MS, TARGET = 500, 100, 0.7
per_instance = 1 / (WORK_MS / 1000)          # 单实例理论 QPS（单并发）
need = PEAK_QPS * (WORK_MS / 1000) / TARGET   # 需要的并发数
print(f'峰值 {PEAK_QPS} QPS、单请求 {WORK_MS}ms、目标利用率 {TARGET:.0%}')
print(f'需要并发 ≈ {need:.0f}；若单实例 {8} 并发 → 约 {-(-need//8):.0f} 个实例')
PY
# 预期：给出实例数估算
```

### 第 4 步：降级（保留核心）

| 降级对象 | 做法 |
| --- | --- |
| 非核心接口 | 直接返回缓存/空 |
| 推荐/评论 | 关闭 |
| 图片 | 降分辨率 |
| 写操作 | 排队异步 |

```bash
cat > degrade.py <<'PY'
LEVELS = {
    'L0': '全部功能',
    'L1': '关闭非核心读（推荐/榜单）',
    'L2': '关闭非核心写（评论/收藏）+ 限流',
    'L3': '仅保留下单/支付，其余只读缓存',
}
for k, v in LEVELS.items():
    print(f'{k}: {v}')
print('触发条件：利用率 > 85% 持续 2 分钟 或 错误率 > 5%')
PY
python3 degrade.py
# 预期：四级降级与触发条件
```

## 四、动手 C：容量规划与压测基线

### 第 1 步：算容量三件事

| 项 | 公式 |
| --- | --- |
| 峰值 QPS | 日均 × 峰值系数（3–5） |
| 需要并发 | 峰值 QPS × 单请求耗时 |
| 实例数 | 并发 / 单实例并发 / 目标利用率 |

```bash
python3 - <<'PY'
daily_req = 8_000_000
peak_factor = 4
work_ms = 80
conc_per_instance = 16
target_util = 0.7

peak_qps = daily_req / 86400 * peak_factor
need_conc = peak_qps * work_ms / 1000
instances = need_conc / conc_per_instance / target_util
print(f'日均 {daily_req:,} → 峰值 {peak_qps:.0f} QPS')
print(f'需要并发 {need_conc:.0f} → 实例 {instances:.1f}（向上取整 {-(-instances//1):.0f}）')
print('再加 30% 冗余应对突发与故障域')
PY
# 预期：给出峰值、并发、实例数与冗余
```

### 第 2 步：压测基线与回归

| 项 | 要求 |
| --- | --- |
| 场景 | 与生产同比例读写 |
| 数据量 | 接近生产（至少 10%） |
| 指标 | 吞吐、P50/P99、错误率、资源 |
| 记录 | 每次发版跑一次，形成曲线 |

```bash
cat > baseline.py <<'PY'
import statistics

runs = [
    {'ver': 'v1.0', 'qps': 78, 'p99': 320, 'err': 0.002},
    {'ver': 'v1.1', 'qps': 75, 'p99': 410, 'err': 0.004},
    {'ver': 'v1.2', 'qps': 80, 'p99': 300, 'err': 0.001},
]
base = runs[0]
for r in runs:
    dq = (r['qps'] - base['qps']) / base['qps'] * 100
    dp = (r['p99'] - base['p99']) / base['p99'] * 100
    flag = '⚠️ 退化' if dp > 15 or dq < -10 else '正常'
    print(f"{r['ver']}: QPS {r['qps']} ({dq:+.0f}%) P99 {r['p99']}ms ({dp:+.0f}%) {flag}")
PY
python3 baseline.py
# 预期：v1.1 被标记退化
```

### 第 3 步：常见工具对照

| 工具 | 特点 | 命令示例 |
| --- | --- | --- |
| ab | 简单，单 URL | `ab -n 5000 -c 50 URL` |
| wrk | 高并发，Lua 脚本 | `wrk -t4 -c100 -d30s URL` |
| vegeta | 恒定速率 | `vegeta attack -rate=100 -duration=30s` |
| k6 | JS 脚本，场景化 | `k6 run script.js` |

```bash
which ab wrk 2>/dev/null || echo "未安装压测工具；本章 Python 压测已够用"
# 预期：提示或路径
```

> 注意：压测机与被测机分离，否则你在测"自己压自己"。

### 第 4 步：过载时的五个立即动作

| 顺序 | 动作 |
| --- | --- |
| 1 | 入口限流到安全水位 |
| 2 | 关闭非核心功能（降级） |
| 3 | 缩短超时，快速失败 |
| 4 | 扩容（若资源允许） |
| 5 | 排查是否有异常流量（爬虫/重试风暴） |

```bash
echo "禁止动作：无脑重启（会丢连接、放大重试）、无脑扩容（可能加重下游）。"
# 预期：打印禁止清单
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 延迟涨但 CPU 不高 | 排队（并发限制） | inflight、队列长度 |
| 吞吐到顶不再涨 | 容量上限 | 拐点压测 |
| 过载后吞吐下降 | 重试风暴 | 重试率 |
| 重启后更糟 | 连接重建+重试 | 是否限流 |
| 只有大促出问题 | 峰值系数低估 | 容量公式 |

## 六、五个坑

1. **无限排队**
   现象：请求全超时，系统假活。
   怎么避免：有界队列 + 快速失败。

2. **超时设太长**
   现象：资源被慢请求占死。
   怎么避免：按 P99 设。

3. **重试无退避**
   现象：故障放大 3 倍。
   怎么避免：退避 + 熔断。

4. **扩容不看下游**
   现象：把自己下游打挂。
   怎么避免：全链路容量评估。

5. **压测机与被测机同机**
   现象：数据失真。
   怎么避免：分离部署。

## 七、本章要点与练习

**要点**

- 容量上限 ≈ 并发 / 单请求耗时；
- 利用率 > 90% 就进入排队爆炸区；
- 处置顺序：限流 → 收紧超时 → 扩容 → 降级；
- 有界队列 + 快速失败优于拖死；
- 压测要找拐点并形成基线曲线。

**练习**

1. 把 `svc.py` 的并发调到 2，重跑 `loadtest.py` 看拐点左移。
2. 把 WORK_MS 改成 300，算理论上限并与实测对比。
3. 用 `retry.py` 把重试改成 5 次，观察总耗时。
4. 用容量公式算你服务的实例数（含 30% 冗余）。
5. 写一份"大促前容量检查"五项清单。
