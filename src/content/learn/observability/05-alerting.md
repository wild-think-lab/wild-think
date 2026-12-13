---
title: 告警设计：怎么让人愿意半夜起来（手把手）
module: 熟练篇
summary: 从"一晚上 200 条告警，真故障被埋了"讲起，先讲清"什么值得叫人起床"的三条判定，再动手把阈值告警改成"错误率 + 持续时间 + 影响面"三条件的规则，并实现分组、抑制与升级路径。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：全章用 Python 处理指标 CSV + 手写规则引擎，**不需要 Alertmanager**；D 节给 Prometheus 规则与 Alertmanager 配置示例。

| 系统 | Python | 说明 |
| --- | --- | --- |
| Rocky 9/8 | 3.9+ | 推荐 |
| CentOS 7 | `yum install -y python3` | 可用 |
| Ubuntu/Debian | 3.10+ | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 规则引擎 |
| 一份指标数据 | 脚本生成 |
| 端口 | 不需要 |

```bash
python3 -V; mkdir -p ~/cn-lab/obs5 && cd ~/cn-lab/obs5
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

## 一、先弄懂：什么才值得叫醒人

### 三条判定

| 判定 | 问题 | 不满足就 |
| --- | --- | --- |
| 有用户影响 | 用户能感知吗 | 降级为工单 |
| 需立即动作 | 等白天处理会更糟吗 | 降级为日报 |
| 有明确动作 | 值班知道做什么吗 | 先补文档 |

### 告警质量四指标

| 指标 | 含义 | 目标 |
| --- | --- | --- |
| 准确率 | 真故障 / 全部告警 | > 80% |
| 召回率 | 被发现故障 / 全部故障 | > 95% |
| 平均响应 | 发出到有人接手 | < 5min |
| 噪音比 | 无效告警 / 总告警 | < 20% |

### 为什么阈值告警会失效

```text
CPU > 80% 告警 → 夜间批处理也 80% → 每晚 30 条 → 没人看 → 真故障漏掉
改成：CPU > 80% 且 持续 10 分钟 且 业务错误率上升 → 才叫
```

### 分级

| 级别 | 响应 | 通道 |
| --- | --- | --- |
| P0 | 立即 | 电话 + 群 |
| P1 | 15 分钟 | 群 + 值班 |
| P2 | 当天 | 工单 |
| P3 | 本周 | 日报 |

## 二、动手 A：先造一份"坏数据"

### 第 1 步：生成一天的指标

```bash
cat > gen.py <<'PY'
import csv, random, datetime

start = datetime.datetime(2026, 12, 13, 0, 0)
rows = []
# 00:00-06:00 夜间批处理 CPU 高（噪音源）
# 14:00-14:30 真实故障：错误率抬升 + 延迟翻倍
for i in range(24 * 60):
    t = start + datetime.timedelta(minutes=i)
    hour = t.hour
    cpu = 85 + random.uniform(-3, 3) if hour < 6 else 35 + random.uniform(-8, 8)
    err = 0.003 + random.uniform(0, 0.002)
    lat = 80 + random.uniform(-10, 10)
    if hour == 14 and 5 <= t.minute <= 25:
        err += 0.06 + random.uniform(0, 0.03)
        lat += 400 + random.uniform(0, 150)
    rows.append([t.isoformat(), round(cpu, 1), round(err, 4), round(lat, 1)])

with open('metrics.csv', 'w', newline='') as f:
    w = csv.writer(f); w.writerow(['ts', 'cpu', 'err_rate', 'latency_ms']); w.writerows(rows)
print('生成', len(rows), '行')
PY
python3 gen.py
head -3 metrics.csv
# 预期：1440 行；夜间 cpu 约 85，故障时段 err_rate 抬高
```

### 第 2 步：用最朴素的阈值告警

```bash
cat > naive.py <<'PY'
import csv

alerts = []
for r in csv.DictReader(open('metrics.csv')):
    if float(r['cpu']) > 80:
        alerts.append((r['ts'], 'CPU_HIGH'))
print('告警条数:', len(alerts))
print('其中夜间批处理:', sum(1 for a in alerts if a[0][11:13] < '06'))
print('真实故障是否被抓到:', any(a[1] == 'CPU_HIGH' and a[0][11:13] == '14' for a in alerts))
PY
python3 naive.py
# 预期：约 360 条，绝大多数是夜间噪音；14 点故障根本没被告警
```

| 问题 | 后果 |
| --- | --- |
| 单一静态阈值 | 夜间噪音 |
| 不看业务指标 | 真故障漏报 |

## 三、动手 B：三条件告警

### 第 1 步：写规则引擎

```bash
cat > rules.py <<'PY'
import csv, json
from collections import deque

ROWS = list(csv.DictReader(open('metrics.csv')))

def sliding(rows, key, minutes):
    """滑动窗口：返回每分钟窗口内的值列表（此处简化为单值序列）"""
    return [(r['ts'], float(r[key])) for r in rows]

def sustained(series, pred, minutes):
    """连续 N 分钟满足条件才触发"""
    hits, out = 0, []
    for ts, v in series:
        if pred(v):
            hits += 1
        else:
            hits = 0
        if hits == minutes:
            out.append(ts)
            hits = 0
    return out

def evaluate():
    fired = []
    for key, pred, mins, name in [
        ('cpu', lambda v: v > 80, 10, 'CPU_SATURATED'),
        ('err_rate', lambda v: v > 0.02, 3, 'ERROR_RATE_HIGH'),
        ('latency_ms', lambda v: v > 300, 3, 'LATENCY_HIGH'),
    ]:
        for ts in sustained(sliding(ROWS, key, mins), pred, mins):
            fired.append({'ts': ts, 'alert': name})
    return fired

if __name__ == '__main__':
    fired = evaluate()
    print('规则触发次数:', len(fired))
    for f in fired[:12]:
        print(f['ts'], f['alert'])
    json.dump(fired, open('fired.json', 'w'), ensure_ascii=False, indent=1)
PY
python3 rules.py
# 预期：CPU 只在长时间高负载时触发；错误率/延迟在 14:05 左右触发
```

### 第 2 步：加"影响面"作为第三条件

```bash
cat > impact.py <<'PY'
import json

fired = json.load(open('fired.json'))
# 只有业务指标（错误率/延迟）同时命中，CPU 类才算 P0
ts_err = {f['ts'] for f in fired if f['alert'] in ('ERROR_RATE_HIGH', 'LATENCY_HIGH')}
p0, p2 = [], []
for f in fired:
    (p0 if f['ts'] in ts_err else p2).append(f)
print('P0（有业务影响）:', len(p0))
for f in p0[:6]: print(' ', f['ts'], f['alert'])
print('P2（仅资源高，白天处理）:', len(p2))
PY
python3 impact.py
# 预期：P0 集中在 14:0x；夜间 CPU 归为 P2
```

| 条件组合 | 级别 |
| --- | --- |
| 资源高 + 业务坏 | P0 |
| 仅资源高 | P2 |
| 仅业务坏 | P0/P1 |
| 单次抖动 | 不告警 |

### 第 3 步：分组、抑制、静默

```bash
cat > grouping.py <<'PY'
import json
from collections import defaultdict

fired = json.load(open('fired.json'))

# 1) 分组：同一分钟内同类只发一条
groups = defaultdict(list)
for f in fired:
    minute = f['ts'][:16]
    groups[(minute, f['alert'])].append(f)
print('原始', len(fired), '→ 分组后', len(groups))

# 2) 抑制：有 P0 时抑制同源的资源告警
p0_minutes = {f['ts'][:16] for f in fired if f['alert'].startswith(('ERROR', 'LATENCY'))}
suppressed = [f for f in fired if f['alert'].startswith('CPU') and f['ts'][:16] in p0_minutes]
print('被抑制的 CPU 告警:', len(suppressed))

# 3) 静默：维护窗口
SILENCE = ('2026-12-13T03:00', '2026-12-13T04:00')
kept = [f for f in fired if not (SILENCE[0] <= f['ts'][:16] <= SILENCE[1])]
print('维护窗口内静默:', len(fired) - len(kept))
PY
python3 grouping.py
# 预期：条数下降；同类合并；维护窗口不打扰
```

## 四、动手 C：升级路径与值班

### 第 1 步：定义升级链

```bash
cat > escalate.yml <<'YAML'
routes:
  - match: severity="P0"
    steps:
      - wait: 0m
        notify: [phone, oncall-primary]
      - wait: 5m
        notify: [phone, oncall-secondary]
      - wait: 15m
        notify: [phone, team-lead, incident-channel]
  - match: severity="P1"
    steps:
      - wait: 0m
        notify: [im, oncall-primary]
      - wait: 15m
        notify: [im, oncall-secondary]
YAML
cat escalate.yml
# 预期：P0 三级升级，P1 两级
```

### 第 2 步：值班与交接

| 项 | 做法 |
| --- | --- |
| 轮转 | 一周一换，主备双岗 |
| 交接 | 未闭环告警 + 已知风险 + 变更计划 |
| 补偿 | 夜班次日调休 |
| 复盘 | 每次 P0 必写 |

```bash
cat > handover.md <<'MD'
# 值班交接模板
- 在办告警：<编号/状态/下一步>
- 已知风险：<例如 某节点磁盘 85%>
- 近期变更：<发布/扩容/证书>
- 需关注：<阈值临时调整/静默到期时间>
MD
cat handover.md
# 预期：四段式，接班 5 分钟能看懂
```

### 第 3 步：Prometheus 规则对照

```bash
cat > alert.rules.yml <<'YAML'
groups:
  - name: slo
    rules:
      - alert: ErrorRateHigh
        expr: |
          sum(rate(http_requests_total{code=~"5.."}[5m]))
          / sum(rate(http_requests_total[5m])) > 0.02
        for: 5m
        labels: {severity: P1}
        annotations:
          summary: "错误率 {{ $value | humanizePercentage }} 超过 2%"
      - alert: LatencyP99High
        expr: histogram_quantile(0.99, sum(rate(http_request_duration_seconds_bucket[5m])) by (le)) > 1
        for: 5m
        labels: {severity: P1}
YAML
cat alert.rules.yml
# 预期：`for` 就是"持续时间"条件；severity 决定升级链
```

### 第 4 步：告警评审表

| 检查项 | 通过标准 |
| --- | --- |
| 能否叫醒人 | 是 P0/P1 吗 |
| 有没有动作 | 文档里第一步是什么 |
| 会不会重复 | 是否与已有告警同源 |
| 会不会误报 | 近 7 天触发过几次、几次真 |
| 谁负责 | 有 owner 吗 |

```bash
echo "上线前用这张表过一遍：5 项里有一项不过，就先别开。"
# 预期：打印评审要求
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 夜间被吵醒 | 静态阈值无时长 | 加 `for` |
| 真故障没人管 | 只监控资源 | 加业务指标 |
| 一次故障 50 条告警 | 无分组 | group_by |
| 同类重复告警 | 无抑制 | inhibit_rules |
| 升级没人接 | 无升级链 | 主备 + lead |

## 六、五个坑

1. **阈值拍脑袋**
   现象：噪音与漏报并存。
   怎么避免：两周基线 + 分位数。

2. **没有 `for`**
   现象：一次抖动就响。
   怎么避免：至少 3–5 分钟。

3. **告警不带动作**
   现象：接了也不知道干啥。
   怎么避免：annotations 写第一步。

4. **所有告警都 P0**
   现象：等级失去意义。
   怎么避免：按影响面分级。

5. **静默忘记取消**
   现象：真故障被静默。
   怎么避免：静默必须带到期时间。

## 七、本章要点与练习

**要点**

- 只叫醒"有影响、需立即、有动作"的人；
- 阈值 + 持续时长 + 影响面 = 可用告警；
- 分组降噪、抑制去重、静默限时；
- 升级链要主备 + lead；
- 每条告警必须有 owner 和第一步动作。

**练习**

1. 把 `rules.py` 的错误率阈值改成 1%，看误报增加多少。
2. 给 CPU 规则加"仅工作时间"条件。
3. 用 `grouping.py` 实现"同 trace 只发一条"。
4. 写一条 SLO 燃烧率告警表达式。
5. 为你的系统列 5 条 P0 告警与对应第一步动作。
