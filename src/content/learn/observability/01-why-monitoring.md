---
title: 监控到底要解决什么问题（手把手）
module: 入门篇
summary: 从"用户比你先知道系统挂了"讲起，先讲清监控要回答的发现/定位/判断三件事与四个黄金信号，再动手用 30 行 Python 起一个带指标的应用，亲手看到"没监控时只能猜、有监控时能定位"的差别。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：主路线用 Python 标准库（零依赖），**不需要 Prometheus**；第 C 节给 Prometheus 的选做安装。

| 系统 | Python | 说明 |
| --- | --- | --- |
| Rocky 9 / Rocky 8 | 自带 3.9+ | 推荐 |
| CentOS 7 | `yum install -y python3` | 可用 |
| Ubuntu / Debian | 自带 3.10+ | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 标准库够用 |
| curl | 拉指标 |
| 500MB 内存 | 全部本地 |

```bash
python3 -V && curl --version | head -1
mkdir -p ~/cn-lab/obs1 && cd ~/cn-lab/obs1
# 预期：Python 3.9+；curl 可用
```

### 装法与发行版差异（Prometheus / Grafana / exporter）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Prometheus | 官方 tarball 解压到 `/usr/local/bin` | 同左（或 `dnf install -y golang-github-prometheus-prometheus`） | `apt install -y prometheus`（版本偏旧）或 tarball | 同 Ubuntu |
| 装 Grafana | 加官方源后 `yum install -y grafana` | `dnf install -y grafana` | `apt install -y grafana` | 同 Ubuntu |
| 装 node_exporter | 官方 tarball，四家同一份二进制 | 同左 | 同左 | 同左 |
| 系统指标工具 | `yum install -y sysstat` | `dnf install -y sysstat` | `apt install -y sysstat` | 同 Ubuntu |

> **EOL 坑**：CentOS 7 仓库里没有 Prometheus 包，必须用 tarball 或二进制；Grafana 官方源要求 systemd，CentOS 7 需 `systemctl daemon-reload` 后再 `enable --now grafana-server`。

## 一、先弄懂：监控的三件事

### 三件事

| 问题 | 靠什么 | 没有会怎样 |
| --- | --- | --- |
| 发现（有故障吗） | 指标 + 告警 | 用户先知道 |
| 定位（哪里坏了） | 指标下钻 + 日志 + 追踪 | 逐个服务猜 |
| 判断（要不要动手） | 阈值 + 历史基线 | 误报疲劳 or 漏报 |

### 四个黄金信号

| 信号 | 含义 | 典型指标 |
| --- | --- | --- |
| 延迟 | 多快 | P50/P95/P99 |
| 流量 | 多少 | QPS |
| 错误 | 错多少 | 5xx 率 |
| 饱和度 | 多满 | CPU/内存/连接池 |

### 为谁监控

| 对象 | 关心什么 | 粒度 |
| --- | --- | --- |
| 用户 | 能不能用 | 分钟级 |
| 值班 | 哪里坏了 | 秒级 |
| 老板 | 稳定性趋势 | 周/月 |
| 容量 | 什么时候要扩 | 天 |

### 监控到什么程度

```text
不是"全都监控"，而是"每个关键路径上至少有一个能发现问题的信号"。
```

## 二、动手 A：先体验"没有监控"的痛

### 第 1 步：起一个会变慢的服务

```bash
cat > slow_app.py <<'PY'
import random, time
from http.server import BaseHTTPRequestHandler, HTTPServer

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        # 10% 概率慢 1 秒，5% 概率返回 500
        if random.random() < 0.10:
            time.sleep(1.0)
        code = 500 if random.random() < 0.05 else 200
        body = b'ok' if code == 200 else b'err'
        self.send_response(code)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a): pass

HTTPServer(('127.0.0.1', 8091), H).serve_forever()
PY
python3 slow_app.py &
sleep 1
curl -s -o /dev/null -w '%{http_code} %{time_total}\n' http://127.0.0.1:8091
# 预期：返回 200 与耗时；偶尔 500 或 1 秒
```

### 第 2 步：用"盲测"方式判断健康

```bash
cat > blind.sh <<'SH'
#!/usr/bin/env bash
# 没有指标时，人只能"打几次看看"
for i in $(seq 1 10); do
  curl -s -o /dev/null -w '%{http_code} ' http://127.0.0.1:8091
done
echo
SH
chmod +x blind.sh && ./blind.sh
# 预期：一串 200/500 混杂——你能看出"好像有问题"，但说不出错误率与延迟分布
```

| 盲测能回答 | 盲测回答不了 |
| --- | --- |
| 现在通不通 | 错误率是多少 |
| 大概快不快 | P99 是多少 |
| — | 什么时候开始坏的 |

## 三、动手 B：给应用加上指标

### 第 1 步：暴露 /metrics

```bash
cat > app_metrics.py <<'PY'
import random, time, threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from collections import Counter

REQ = Counter()          # 请求总数（按状态码）
DUR = []                 # 延迟样本（演示用，生产用直方图）
LOCK = threading.Lock()

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/metrics':
            with LOCK:
                total = sum(REQ.values())
                # 简化版 Prometheus 文本格式
                lines = [
                    '# HELP app_requests_total 请求总数',
                    '# TYPE app_requests_total counter',
                    f'app_requests_total{{code="200"}} {REQ.get(200,0)}',
                    f'app_requests_total{{code="500"}} {REQ.get(500,0)}',
                    '# TYPE app_request_duration_seconds summary',
                    f'app_request_duration_seconds_sum {sum(DUR):.3f}',
                    f'app_request_duration_seconds_count {len(DUR)}',
                    f'app_requests_inflight 1',
                ]
                body = ('\n'.join(lines) + '\n').encode()
            self.send_response(200)
            self.send_header('Content-Type', 'text/plain; version=0.0.4')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        t0 = time.time()
        if random.random() < 0.10:
            time.sleep(1.0)
        code = 500 if random.random() < 0.05 else 200
        with LOCK:
            REQ[code] += 1
            DUR.append(time.time() - t0)
        body = b'ok' if code == 200 else b'err'
        self.send_response(code)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a): pass

HTTPServer(('127.0.0.1', 8092), H).serve_forever()
PY
python3 app_metrics.py &
sleep 1
for i in $(seq 1 40); do curl -s -o /dev/null http://127.0.0.1:8092; done
curl -s http://127.0.0.1:8092/metrics
# 预期：能看到 app_requests_total{code="200"} 与 {code="500"} 的计数
```

### 第 2 步：算错误率与平均延迟

```bash
curl -s http://127.0.0.1:8092/metrics | python3 -c "
import sys, re
d = {}
for line in sys.stdin:
    m = re.match(r'app_requests_total\{code=\"(\d+)\"\} (\d+)', line)
    if m: d[m.group(1)] = int(m.group(2))
    m2 = re.match(r'app_request_duration_seconds_sum ([\d.]+)', line)
    if m2: s = float(m2.group(1))
    m3 = re.match(r'app_request_duration_seconds_count (\d+)', line)
    if m3: c = int(m3.group(1))
total = sum(d.values()) or 1
print('错误率: %.1f%%' % (d.get('500',0)/total*100))
print('平均延迟: %.0fms' % (s/c*1000 if c else 0))
"
# 预期：错误率约 5%，平均延迟约 100ms（被 10% 的 1 秒拖高）
```

| 指标 | 回答 |
| --- | --- |
| `_total{code}` | 错误率 |
| `_sum/_count` | 平均延迟 |
| 分位数 | 需要直方图（第 2 章） |

### 第 3 步：加一条最朴素的告警判断

```bash
cat > alert.py <<'PY'
import re, subprocess, sys
txt = subprocess.run(['curl','-s','http://127.0.0.1:8092/metrics'], capture_output=True, text=True).stdout
nums = {m.group(1): int(m.group(2)) for m in re.finditer(r'app_requests_total\{code="(\d+)"\} (\d+)', txt)}
total = sum(nums.values()) or 1
err_rate = nums.get('500', 0) / total
print(f'错误率 {err_rate:.1%}')
if err_rate > 0.02:
    print('ALERT: 错误率超过 2%'); sys.exit(1)
print('OK')
PY
python3 alert.py; echo "退出码=$?"
# 预期：错误率约 5% → ALERT，退出码 1
```

## 四、动手 C：Prometheus 与"监控成熟度"

### 第 1 步：起一个 Prometheus（选做，Docker）

```bash
cat > prom.yml <<'YAML'
global: {scrape_interval: 5s}
scrape_configs:
  - job_name: app
    static_configs: [{targets: ['host.docker.internal:8092']}]
YAML
docker run -d --name prom -p 9090:9090 -v "$PWD/prom.yml:/etc/prometheus/prometheus.yml" prom/prometheus:v2.53.0 2>/dev/null || echo "无 Docker 时跳过（不影响本章）"
sleep 8
curl -s http://127.0.0.1:9090/-/healthy 2>/dev/null || echo "Prometheus 未起"
# 预期：Healthy
```

### 第 2 步：三条 PromQL

| 目的 | 查询 |
| --- | --- |
| QPS | `rate(app_requests_total[1m])` |
| 错误率 | `sum(rate(app_requests_total{code="500"}[1m])) / sum(rate(app_requests_total[1m]))` |
| 平均延迟 | `rate(app_request_duration_seconds_sum[1m]) / rate(app_request_duration_seconds_count[1m])` |

```bash
curl -s 'http://127.0.0.1:9090/api/v1/query?query=sum(rate(app_requests_total%7Bcode%3D%22500%22%7D%5B1m%5D))%20%2F%20sum(rate(app_requests_total%5B1m%5D))' 2>/dev/null | head -c 300; echo
# 预期：返回 JSON（有 Prometheus 时）
```

### 第 3 步：监控成熟度四级

| 级别 | 特征 |
| --- | --- |
| L1 有日志 | 出事能查，但靠人发现 |
| L2 有指标 | 能告警，知道"坏了" |
| L3 有追踪 | 能定位到哪一跳 |
| L4 有 SLO | 用错误预算驱动决策 |

```bash
echo "结论：先做到 L2（指标 + 告警 + 基线），再谈 L3/L4；别一上来就上全家桶。"
# 预期：打印结论
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 用户先发现故障 | 没有告警 | 关键指标是否采集 |
| 知道坏了不知哪坏 | 只有总览指标 | 加下钻维度 |
| 告警天天响 | 阈值无基线 | 用 P95/历史对比 |
| 指标查不到 | 路径/格式错 | `curl /metrics` |
| 延迟平均值正常但用户慢 | 平均值掩盖长尾 | 看 P99 |

## 六、五个坑

1. **只监控机器不监控业务**
   现象：CPU 正常，错误率 20%。
   怎么避免：四个黄金信号。

2. **只看平均值**
   现象：P99 已经 3 秒，平均还是 80ms。
   怎么避免：直方图 + 分位数。

3. **告警阈值拍脑袋**
   现象：误报疲劳。
   怎么避免：先跑两周基线。

4. **指标没有标签**
   现象：无法按接口/实例下钻。
   怎么避免：有限的高价值标签。

5. **一开始就上全套**
   现象：维护成本高于收益。
   怎么避免：先 L2。

## 七、本章要点与练习

**要点**

- 监控回答：发现、定位、判断；
- 四个黄金信号：延迟、流量、错误、饱和度；
- 平均值会掩盖长尾，要看分位数；
- 告警阈值来自基线，不是感觉；
- 先做到"能发现"，再谈"能定位"。

**练习**

1. 把 `app_metrics.py` 的慢请求比例改成 30%，再算错误率与平均延迟。
2. 给 `/metrics` 加一个 `app_requests_inflight` 的真实计数。
3. 用 `alert.py` 把阈值改成 10%，观察是否还告警。
4. 用 PromQL 写"错误率 > 2% 持续 5 分钟"的表达式。
5. 用一句话说明：为什么平均值不能代表用户体验。
