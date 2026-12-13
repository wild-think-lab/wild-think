---
title: 指标采集：Prometheus 的四个基本概念（手把手）
module: 入门篇
summary: 从"一条 node_cpu_seconds_total 到底在说什么"讲起，先把指标名/标签/样本/抓取目标四个概念拆开，再动手写一个能被抓取的 exporter、手算 rate() 的含义，最后用 Prometheus 拉起来验证抓取与查询。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：A/B 节只用 Python 标准库；C 节的 Prometheus 给「二进制包」与「Docker」两条路线，**任选其一**。

| 系统 | 装 Prometheus（二进制） | 装 Docker |
| --- | --- | --- |
| Rocky 9 / Rocky 8 | 下载 tar.gz + systemd | `dnf install -y docker-ce` |
| CentOS 7 | 下载 tar.gz + systemd | `yum install -y docker-ce` |
| Ubuntu / Debian | 下载 tar.gz + systemd | `apt install -y docker.io` |
| 无外网 | 跳过 C 节 | — |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 写 exporter |
| curl | 验证 |
| 端口 | 8093（exporter）、9090（Prometheus） |

```bash
python3 -V; mkdir -p ~/cn-lab/obs2 && cd ~/cn-lab/obs2
# 预期：Python 3.9+
```

## 一、先弄懂：四个概念

### 一条样本长什么样

```text
node_cpu_seconds_total{cpu="0",mode="idle"} 12345.67 1718000000000
└──── 指标名 ────┘ └─── 标签 ───┘└── 值 ──┘ └─ 时间戳 ─┘
```

| 概念 | 含义 | 例子 |
| --- | --- | --- |
| 指标名 | 什么量 | `http_requests_total` |
| 标签 | 维度 | `{path="/api",code="200"}` |
| 样本 | 某时刻的值 | `12345` |
| 抓取目标 | 从哪拉 | `127.0.0.1:9093` |

### 四种指标类型

| 类型 | 特点 | 例子 | 常用函数 |
| --- | --- | --- | --- |
| Counter | 只增不减 | `*_total` | `rate()` |
| Gauge | 可增可减 | 内存、连接数 | 直接看/`avg_over_time` |
| Histogram | 分桶 | 请求延迟 | `histogram_quantile()` |
| Summary | 客户端分位 | 延迟 | `_sum/_count` 或直接分位 |

### 拉取模型

```text
Prometheus ── GET /metrics ──> exporter（每 15s 一次）
           <── 文本格式 ──
推送模型的问题：应用要感知后端；拉取模型：Prometheus 主动、目标无状态。
```

### 标签的两条铁律

| 铁律 | 原因 |
| --- | --- |
| 不要放高基数（用户 ID、请求 ID） | 时序爆炸，内存崩 |
| 只放"要按它查询/聚合"的维度 | 维度越多，越难用 |

## 二、动手 A：手写一个 exporter

### 第 1 步：输出合法文本格式

```bash
cat > exp.py <<'PY'
import random, time
from http.server import BaseHTTPRequestHandler, HTTPServer

START = time.time()
REQ = {'200': 0, '500': 0}
BUCKETS = [0.05, 0.1, 0.25, 0.5, 1.0]   # 秒
HIST = {b: 0 for b in BUCKETS}
HIST_SUM = 0.0
HIST_CNT = 0

def render():
    out = []
    out.append('# HELP demo_uptime_seconds 进程运行时长')
    out.append('# TYPE demo_uptime_seconds gauge')
    out.append(f'demo_uptime_seconds {time.time()-START:.1f}')
    out.append('# HELP demo_requests_total 请求数')
    out.append('# TYPE demo_requests_total counter')
    for code, v in REQ.items():
        out.append(f'demo_requests_total{{code="{code}"}} {v}')
    out.append('# HELP demo_latency_seconds 延迟直方图')
    out.append('# TYPE demo_latency_seconds histogram')
    for b in BUCKETS:
        out.append(f'demo_latency_seconds_bucket{{le="{b}"}} {HIST[b]}')
    out.append(f'demo_latency_seconds_bucket{{le="+Inf"}} {HIST_CNT}')
    out.append(f'demo_latency_seconds_sum {HIST_SUM:.4f}')
    out.append(f'demo_latency_seconds_count {HIST_CNT}')
    return '\n'.join(out) + '\n'

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        global HIST_SUM, HIST_CNT
        if self.path == '/metrics':
            body = render().encode()
            self.send_response(200)
            self.send_header('Content-Type', 'text/plain; version=0.0.4')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body); return
        # 模拟一次请求
        lat = random.choice([0.01, 0.02, 0.05, 0.08, 0.12, 0.3, 0.9])
        code = '500' if random.random() < 0.05 else '200'
        REQ[code] += 1
        HIST_SUM += lat; HIST_CNT += 1
        for b in BUCKETS:
            if lat <= b: HIST[b] += 1
        body = b'ok'
        self.send_response(200)
        self.send_header('Content-Length', '2')
        self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass

HTTPServer(('127.0.0.1', 8093), H).serve_forever()
PY
python3 exp.py &
sleep 1
for i in $(seq 1 50); do curl -s -o /dev/null http://127.0.0.1:8093/; done
curl -s http://127.0.0.1:8093/metrics | head -20
# 预期：counter 递增；histogram 的 bucket 累加、+Inf 等于 count
```

### 第 2 步：检查"直方图必须单调"

```bash
curl -s http://127.0.0.1:8093/metrics | python3 -c "
import sys, re
buckets = []
for l in sys.stdin:
    m = re.match(r'demo_latency_seconds_bucket\{le=\"([^\"]+)\"\} (\d+)', l)
    if m: buckets.append((m.group(1), int(m.group(2))))
print(buckets)
vals = [v for _, v in buckets]
print('单调不减:', all(vals[i] <= vals[i+1] for i in range(len(vals)-1)))
"
# 预期：单调不减: True
```

### 第 3 步：算 P95

```bash
curl -s http://127.0.0.1:8093/metrics | python3 -c "
import sys, re
bs = []
for l in sys.stdin:
    m = re.match(r'demo_latency_seconds_bucket\{le=\"([^\"]+)\"\} (\d+)', l)
    if m and m.group(1) != '+Inf':
        bs.append((float(m.group(1)), int(m.group(2))))
    m2 = re.match(r'demo_latency_seconds_count (\d+)', l)
    if m2: total = int(m2.group(1))
target = 0.95 * total
for b, c in bs:
    if c >= target:
        print(f'P95 ≈ {b}s（{c}/{total}）'); break
"
# 预期：P95 落在 0.25 或 0.5 桶
```

| 概念 | 说明 |
| --- | --- |
| 桶是"小于等于" | 累加计数 |
| P95 只能落在桶边界 | 桶越细越准 |
| 生产桶要按业务定 | 别用默认 |

## 三、动手 B：Prometheus 把它抓起来

### 第 1 步：装 Prometheus（二选一）

```bash
# 路线 1：二进制（不需要 Docker）
V=2.53.0
curl -sSLO "https://github.com/prometheus/prometheus/releases/download/v${V}/prometheus-${V}.linux-amd64.tar.gz" 2>/dev/null \
  && tar xzf "prometheus-${V}.linux-amd64.tar.gz" && ln -sfn "$PWD/prometheus-${V}.linux-amd64" prom && echo "二进制就绪" \
  || echo "下载失败（无外网），改用路线 2 或跳过"
ls prom/prometheus 2>/dev/null
# 预期：出现 prometheus 可执行文件
```

```bash
# 路线 2：Docker（没有 Docker 就只用路线 1）
docker --version 2>/dev/null || echo "无 Docker"
# 预期：Docker version ... 或提示无 Docker
```

> CentOS 7 注意：二进制要求 glibc 2.17+，CentOS 7 可用但建议用 `2.45` 及更早版本，避免新特性依赖。

### 第 2 步：最小配置

```bash
cat > prom.yml <<'YAML'
global:
  scrape_interval: 5s
  evaluation_interval: 5s
scrape_configs:
  - job_name: demo
    static_configs:
      - targets: ['127.0.0.1:8093']
YAML
cat prom.yml
# 预期：targets 指向 8093
```

### 第 3 步：启动并验证 target 是 UP

```bash
./prom/prometheus --config.file=prom.yml --storage.tsdb.path=./data --web.listen-address=:9090 > prom.log 2>&1 &
sleep 10
curl -s http://127.0.0.1:9090/-/healthy; echo
curl -s 'http://127.0.0.1:9090/api/v1/targets' | python3 -c "
import sys, json
d = json.load(sys.stdin)
for t in d['data']['activeTargets']:
    print(t['labels'].get('job'), t['scrapeUrl'], t['health'])
"
# 预期：Healthy；demo http://127.0.0.1:8093/metrics up
```

### 第 4 步：跑三条查询

```bash
q(){ curl -s "http://127.0.0.1:9090/api/v1/query" --data-urlencode "query=$1" | python3 -c "
import sys, json
d=json.load(sys.stdin)
for r in d['data']['result'][:3]:
    print(r['metric'], r['value'][1])
"; }
q 'rate(demo_requests_total[1m])'
q 'sum(rate(demo_requests_total{code="500"}[1m])) / sum(rate(demo_requests_total[1m]))'
q 'histogram_quantile(0.95, sum(rate(demo_latency_seconds_bucket[1m])) by (le))'
# 预期：QPS 约 0.8；错误率约 5%；P95 在 0.25~0.5
```

| 查询 | 含义 |
| --- | --- |
| `rate(counter[1m])` | 每秒增量 |
| 分子/分母 | 比例 |
| `histogram_quantile` | 分位数 |

## 四、动手 C：抓取失败的四种原因

### 第 1 步：造一个 DOWN

```bash
# 把 exporter 停掉
pkill -f 'python3 exp.py' 2>/dev/null; sleep 7
curl -s 'http://127.0.0.1:9090/api/v1/targets' | python3 -c "
import sys, json
d = json.load(sys.stdin)
for t in d['data']['activeTargets']:
    print(t['health'], t.get('lastError',''))
"
# 预期：down ... connection refused
```

### 第 2 步：对照原因

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| connection refused | 进程没起/端口错 | 起服务、改 targets |
| context deadline exceeded | 网络/防火墙 | 查安全组、`curl` |
| 400/500 | /metrics 报错 | 看 exporter 日志 |
| UP 但没数据 | 指标名/标签不匹配 | 核对名称 |

### 第 3 步：恢复并确认

```bash
python3 exp.py & sleep 8
curl -s 'http://127.0.0.1:9090/api/v1/targets' | grep -o '"health":"[a-z]*"' | head -3
# 预期：重新 up
```

### 第 4 步：标签基数的代价

| 写法 | 时序数 | 评价 |
| --- | --- | --- |
| `http_requests_total{code}` | 2 | 好 |
| `{code,path}`（10 路径） | 20 | 可接受 |
| `{user_id}`（10 万用户） | 10 万 | 禁用 |

```bash
echo "估算：时序数 = 指标数 × 每个标签值组合数；单机 Prometheus 千万级就开始吃内存。"
# 预期：打印估算方法
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Target DOWN | 目标不可达 | `lastError` |
| 查询没数据 | 时间窗太短/名称错 | `up{job=...}` |
| 直方图分位失真 | 桶太粗 | 桶边界 |
| Prometheus 内存暴涨 | 高基数标签 | `/api/v1/status/tsdb` |
| rate 结果 0 | 窗口内样本不足 | 拉长窗口 |

## 六、五个坑

1. **把用户 ID 当标签**
   现象：内存爆、查询超时。
   怎么避免：高基数指标拆到日志。

2. **Counter 用 `delta` 直接看**
   现象：重启后归零，出现负值。
   怎么避免：一律 `rate/increase`。

3. **直方图桶用默认值**
   现象：P99 永远等于最大桶。
   怎么避免：按 SLO 定桶。

4. **抓取间隔 1s**
   现象：自己把自己压垮。
   怎么避免：15s 起，特殊需求再降。

5. **只抓应用不抓主机**
   现象：应用正常但节点磁盘满。
   怎么避免：node_exporter 一起。

## 七、本章要点与练习

**要点**

- 一条样本 = 指标名 + 标签 + 值 + 时间；
- Counter 只能 `rate/increase`；
- 直方图桶必须单调、边界按业务定；
- 拉取模型：Prometheus 主动抓，目标无状态；
- 标签基数是最常见的成本爆炸源。

**练习**

1. 给 `exp.py` 加一个 `demo_queue_depth` gauge 并随机波动。
2. 把延迟桶改成 `[0.01,0.05,0.1,0.2]`，比较 P95 精度。
3. 用 `increase(demo_requests_total[5m])` 算 5 分钟请求数。
4. 故意写一个非法文本格式，看 Prometheus 报什么错。
5. 列出你负责系统里最该被采集的 5 个指标与标签。
