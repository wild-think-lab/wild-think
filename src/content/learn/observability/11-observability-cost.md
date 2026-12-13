---
title: 可观测性的成本账：基数、采样与保留（手把手）
module: 进阶篇
summary: 从"指标账单一个月涨了三倍，没人知道为什么"讲起，先讲清时序基数怎么算、为什么一个标签就能炸掉内存，再动手用脚本量化基数爆炸、算清指标/日志/追踪三条账，最后给出可执行的降本顺序。
minutes: 170
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：全章 Python 标准库算基数与成本，**不需要 Prometheus/VictoriaMetrics**。

| 系统 | Python | 说明 |
| --- | --- | --- |
| Rocky 9/8 | 3.9+ | 推荐 |
| CentOS 7 | `yum install -y python3` | 可用 |
| Ubuntu/Debian | 3.10+ | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 计算 |
| 指标元数据 | 脚本造 |

```bash
python3 -V; mkdir -p ~/cn-lab/obs11 && cd ~/cn-lab/obs11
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

## 一、先弄懂：三条账与一个分母

### 三条账

| 类型 | 计量单位 | 主要成本驱动 |
| --- | --- | --- |
| 指标 | 活跃时序数（series） | 基数 × 保留 |
| 日志 | GB/天 | 量 × 索引 × 保留 |
| 追踪 | span 数/天 | QPS × 采样率 × span 数 |

### 时序数怎么算

```text
series = 指标名数 × 各标签值组合数
例：http_requests_total{code, method, path, instance}
  code 5 × method 4 × path 30 × instance 20 = 12,000 series
再加一个 user_id（10 万）→ 12 亿 series（直接不可用）
```

### 内存经验值

| 规模 | 内存 |
| --- | --- |
| 100 万 series | 约 2–4GB |
| 500 万 series | 约 10–20GB |
| 1000 万 series | 40GB+，需要分片 |

### 降本顺序（重要）

```text
1 删无用指标（立刻省 20%–40%）
2 降基数（删高基数标签）
3 缩保留（30 天 → 15 天）
4 采样（日志/追踪）
5 换存储/分层（最后才做）
```

## 二、动手 A：量化一次基数爆炸

### 第 1 步：构造指标元数据

```bash
cat > cardinality.py <<'PY'
import itertools, json

specs = [
    # 名称, 标签及取值数
    ('http_requests_total', {'code': 5, 'method': 4, 'path': 30, 'instance': 20}),
    ('http_request_duration_bucket', {'le': 12, 'path': 30, 'instance': 20}),
    ('process_cpu_seconds_total', {'instance': 20}),
    ('container_memory_working_set_bytes', {'pod': 300, 'namespace': 12, 'container': 3}),
]

total = 0
rows = []
for name, labels in specs:
    n = 1
    for v in labels.values():
        n *= v
    total += n
    rows.append((name, labels, n))

for name, labels, n in rows:
    print(f'{name:<40} {n:>10,} series  {labels}')
print(f'{"合计":<40} {total:>10,} series')
json.dump({'total': total, 'rows': rows}, open('card.json', 'w'), ensure_ascii=False)
PY
python3 cardinality.py
# 预期：container_memory 一项就上百万 series
```

### 第 2 步：加一个"无害"标签看后果

```bash
cat > explode.py <<'PY'
import json
card = json.load(open('card.json'))
base = card['total']

for extra in [('user_id', 100), ('request_id', 1000), ('url_with_query', 500)]:
    name, n = extra
    worst = max(r[2] for r in card['rows'])
    after = base + worst * n
    print(f'给最大指标加 {name}({n} 取值): {base:,} → {after:,} series'
          f'（×{after/base:.0f}），内存约 {after/1_000_000*3:.0f}GB')
PY
python3 explode.py
# 预期：加 request_id 直接 ×1000，内存需求爆掉
```

| 标签 | 是否该有 |
| --- | --- |
| service / env / instance | 要 |
| code / method / path 模板 | 要 |
| user_id / request_id / 原始 URL | 严禁 |

### 第 3 步：算清"每 GB 值多少钱"

```bash
cat > cost.py <<'PY'
# 可调参数（按你司报价替换）
PRICE = {'metric_gb_month': 0.6, 'log_gb_month': 0.35, 'trace_m_span': 0.02}

series = 3_000_000
bytes_per_series_day = 2 * 1024      # 含索引的粗估
metric_gb_month = series * bytes_per_series_day * 30 / 1024**3

log_gb_day = 80
trace_spans_day = 200_000_000
trace_sampled = 0.05

print(f'指标：{series:,} series ≈ {metric_gb_month:.1f}GB/月 → {metric_gb_month*PRICE["metric_gb_month"]:.0f} 元/月')
print(f'日志：{log_gb_day}GB/天 × 30 → {log_gb_day*30*PRICE["log_gb_month"]:.0f} 元/月（未压缩）')
print(f'追踪：{trace_spans_day*trace_sampled/1e6:.0f}M span/天 → {trace_spans_day*trace_sampled/1e6*30*PRICE["trace_m_span"]:.0f} 元/月')
print('结论：先砍基数（指标），再压日志量，最后调采样。')
PY
python3 cost.py
# 预期：三项分别给出月成本与优先级
```

## 三、动手 B：四个降本动作的实测效果

### 第 1 步：删无用指标

```bash
cat > prune.py <<'PY'
import json
card = json.load(open('card.json'))
# 假设 30% 指标从未被查询过（用查询日志统计得来）
unused_ratio = 0.30
print(f'删掉 {unused_ratio:.0%} 无用指标：{card["total"]:,} → {int(card["total"]*(1-unused_ratio)):,} series')
print('做法：导出近 30 天查询日志，统计未出现的指标名，先停采集观察两周。')
PY
python3 prune.py
# 预期：直接省 30%
```

### 第 2 步：降基数（聚合替代）

```bash
cat > reduce.py <<'PY'
# 把 path 的原始值聚合成模板
raw_paths = [f'/api/order/{i}' for i in range(1000)] + [f'/api/user/{i}' for i in range(1000)]
templated = {'/api/order/:id', '/api/user/:id'}
print(f'原始 path 取值 {len(set(raw_paths))} → 模板化 {len(templated)}，基数降 {len(set(raw_paths))/len(templated):.0f} 倍')

# 把 instance 从 IP:port 收敛为实例组
instances = [f'10.0.{i//250}.{i%250}:9100' for i in range(500)]
groups = {'node-pool-a', 'node-pool-b'}
print(f'instance {len(instances)} → 分组 {len(groups)}（下钻时再按需查日志）')
PY
python3 reduce.py
# 预期：path 与 instance 都能大幅收敛
```

| 手段 | 效果 |
| --- | --- |
| path 模板化 | 10–100 倍 |
| instance 分组 | 10 倍 |
| 只保留 error 级细分 | 5 倍 |
| recording rule 预聚合 | 查询变快、存储变少 |

### 第 3 步：缩保留 + 分层

```bash
cat > retention.py <<'PY'
series = 3_000_000
per_series_day_mb = 2 / 1024

for days in (30, 15, 7):
    gb = series * per_series_day_mb * days / 1024
    print(f'保留 {days:>2} 天：{gb:6.1f}GB')

print('\n分层建议：')
print(' 7 天原始精度（15s） + 90 天 5 分钟降采样 + 1 年 1 小时降采样')
print(' 降采样可再省 80% 存储，同时保留趋势查询能力')
PY
python3 retention.py
# 预期：30→15 天省一半；降采样再省 80%
```

### 第 4 步：日志与追踪的采样

```bash
cat > sampling.py <<'PY'
# 日志：按级别 + 按服务差异化
svc_log_gb = {'gateway': 40, 'order': 25, 'pay': 8, 'debug-svc': 12}
plan = {'gateway': 0.5, 'order': 0.4, 'pay': 1.0, 'debug-svc': 0.05}
before = sum(svc_log_gb.values())
after = sum(v * plan[k] for k, v in svc_log_gb.items())
print(f'日志 {before}GB/天 → {after:.1f}GB/天（省 {(1-after/before):.0%}）')
print('原则：支付/错误全留，网关与调试服务重采样。')

# 追踪：头部 5% + 错误全留
qps, spans_per_req = 500, 8
full = qps * spans_per_req * 86400 / 1e6
kept = full * 0.05
print(f'追踪 {full:.0f}M span/天 → {kept:.1f}M span/天（省 95%）')
PY
python3 sampling.py
# 预期：给出两条采样后的量与节省比例
```

## 四、动手 C：把成本做成可运营的数字

### 第 1 步：按团队分账

```bash
cat > chargeback.py <<'PY'
teams = {
    '交易': {'series': 1_200_000, 'log_gb': 30, 'trace_m': 3_000},
    '用户': {'series': 600_000, 'log_gb': 12, 'trace_m': 1_200},
    '基础': {'series': 900_000, 'log_gb': 45, 'trace_m': 800},
}
P = {'series_m': 20, 'log_gb': 10, 'trace_m': 0.6}   # 元/单位/月，示例

total = 0
for t, v in teams.items():
    cost = v['series']/1e6*P['series_m'] + v['log_gb']*30*P['log_gb'] + v['trace_m']*P['trace_m']
    total += cost
    print(f'{t}: {cost:,.0f} 元/月')
print(f'合计 {total:,.0f} 元/月')
PY
python3 chargeback.py
# 预期：团队维度可见，才能推动优化
```

### 第 2 步：设三条预算护栏

| 护栏 | 阈值 | 动作 |
| --- | --- | --- |
| 单指标基数 | > 10 万 series | 评审 |
| 单服务日志量 | > 20GB/天 | 查原因 |
| 月环比涨幅 | > 20% | 出降本方案 |

```bash
cat > guard.py <<'PY'
checks = [
    ('order_api_series', 150_000, 100_000, '单指标基数'),
    ('gateway_log_gb', 46, 20, '单服务日志'),
    ('total_cost_mom', 0.28, 0.20, '月环比'),
]
for name, val, limit, label in checks:
    status = '超限需评审' if val > limit else '正常'
    print(f'{label:<12}{name:<20} {val:>10} / 上限 {limit:<10} {status}')
PY
python3 guard.py
# 预期：三项里两项超限，触发降本
```

### 第 3 步：降本提案模板

```bash
cat > proposal.md <<'MD'
# 可观测性降本提案
## 现状
- 指标 300 万 series，日志 85GB/天，追踪 200M span/天
- 月成本 4.2 万元，环比 +28%

## 措施与收益
| 措施 | 节省 | 风险 | 回滚 |
| --- | --- | --- | --- |
| 删除 30% 无用指标 | 25% | 需要时再加 | 配置保留 |
| path 模板化 | 15% | 下钻变粗 | 保留原始日志 |
| 日志分级采样 | 20% | 排障样本变少 | 临时全量开关 |
| 追踪头部 5% | 10% | 低频问题难复现 | 错误全留 |

## 验收
- 月成本降至 2.8 万以下
- 关键告警召回不变
- P0 排障平均时长不上升
MD
cat proposal.md
# 预期：措施有节省、风险、回滚、验收四列
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 内存持续涨 | 高基数标签 | `topk` 按指标名 |
| 查询变慢 | series 过多/分片多 | 活跃 series 数 |
| 账单突增 | 新服务/新标签 | 按服务分账 |
| 降采样后趋势异常 | 聚合方式错 | 用 max/avg 区分 |
| 追踪成本高 | 采样太高/span 太碎 | 采样率与粒度 |

## 六、五个坑

1. **把 request_id 做标签**
   现象：series 无限增长。
   怎么避免：放日志/trace。

2. **只看总账单不分账**
   现象：没人认领。
   怎么避免：团队维度。

3. **保留期一刀切 90 天**
   现象：冷数据占大头。
   怎么避免：分层 + 降采样。

4. **采样只降不测**
   现象：关键故障查不到。
   怎么避免：错误全留 + 定期抽查。

5. **先换存储再治理**
   现象：花大钱治小病。
   怎么避免：先删/降基数。

## 七、本章要点与练习

**要点**

- 指标成本 = 活跃 series × 保留；
- series = 指标名 × 各标签组合；
- 高基数标签（user/request_id/原始 URL）是头号杀手；
- 降本顺序：删 → 降基数 → 缩保留 → 采样 → 换存储；
- 不分账就无法治理。

**练习**

1. 用 `cardinality.py` 算你环境里 series 最多的三个指标。
2. 给 `explode.py` 加一个 `pod_name` 标签，看增长倍数。
3. 把 `retention.py` 改成"7 天原始 + 90 天 5m 降采样"，算总存储。
4. 写一份 20% 降本提案（含回滚）。
5. 给你的团队定三条成本护栏阈值。
