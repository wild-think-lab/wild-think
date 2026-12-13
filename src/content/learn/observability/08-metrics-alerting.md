---
title: SLI / SLO 与错误预算：把"该不该告警"变成可算的（手把手）
module: 进阶篇
summary: 从"到底 99.9 还是 99.95，谁说了算"讲起，先讲清 SLI/SLO/SLA 的区别与错误预算的算法，再动手用一天的真实请求数据算 SLI、定 SLO、算剩余预算，最后写出多窗口燃尽率告警并验证它比阈值告警更早发现。
minutes: 170
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：全章 Python 标准库算数，**不需要 Prometheus**；D 节给 PromQL 多窗口燃尽率表达式。

| 系统 | Python | 说明 |
| --- | --- | --- |
| Rocky 9/8 | 3.9+ | 推荐 |
| CentOS 7 | `yum install -y python3` | 可用 |
| Ubuntu/Debian | 3.10+ | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 计算 |
| 一分钟粒度数据 | 脚本生成 |

```bash
python3 -V; mkdir -p ~/cn-lab/obs8 && cd ~/cn-lab/obs8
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

## 一、先弄懂：三个词与一本账

### SLI / SLO / SLA

| 词 | 含义 | 例子 |
| --- | --- | --- |
| SLI | 实际测到的指标 | 成功请求 / 总请求 = 99.93% |
| SLO | 内部目标 | 30 天 99.9% |
| SLA | 对外合同 | 99.5%，违反赔钱 |

### 错误预算

```text
预算 = 1 - SLO
SLO 99.9% → 30 天允许不可用 43.2 分钟
SLO 99.95% → 21.6 分钟
SLO 99.99% → 4.3 分钟
```

| SLO | 月预算 | 每周 | 每天 |
| --- | --- | --- | --- |
| 99% | 7h12m | 1h41m | 14.4m |
| 99.9% | 43.2m | 10.1m | 1.44m |
| 99.95% | 21.6m | 5.0m | 43s |
| 99.99% | 4.3m | 1.0m | 4.3s |

### 选 SLI 的三条

| 原则 | 说明 |
| --- | --- |
| 从用户视角 | 用户能否成功、是否够快 |
| 可测量 | 有现成指标 |
| 可行动 | 坏了团队能修 |

### 燃尽率（burn rate）

```text
燃尽率 = 实际错误率 / 允许错误率
例：SLO 99.9%（允许 0.1%），当前错误率 1% → 燃尽率 10
燃尽率 10 意味着 30 天预算 3 天烧完 → 必须告警
```

## 二、动手 A：先算出一个真实的 SLI

### 第 1 步：造一分钟粒度的请求数据

```bash
cat > gendata.py <<'PY'
import csv, random, datetime

start = datetime.datetime(2026, 12, 13)
rows = []
for i in range(24 * 60):
    t = start + datetime.timedelta(minutes=i)
    qps = random.randint(80, 120)
    err = 0.0008 + random.uniform(0, 0.0005)
    slow = 0.01 + random.uniform(0, 0.005)      # 超过 1s 的比例
    # 14:00-14:20 故障
    if t.hour == 14 and t.minute < 20:
        err += 0.08 + random.uniform(0, 0.05)
        slow += 0.10
    total = qps * 60
    bad = int(total * (err + slow * 0.3))       # 错误 + 部分慢请求算坏
    rows.append([t.isoformat(), total, bad])

with open('req.csv', 'w', newline='') as f:
    w = csv.writer(f); w.writerow(['ts', 'total', 'bad']); w.writerows(rows)
print('生成 1440 分钟')
PY
python3 gendata.py
head -3 req.csv
# 预期：每分钟 total 约 5000–7000，bad 平时个位数
```

### 第 2 步：算日 SLI 与错误预算

```bash
cat > slo.py <<'PY'
import csv

rows = list(csv.DictReader(open('req.csv')))
total = sum(int(r['total']) for r in rows)
bad = sum(int(r['bad']) for r in rows)
sli = 1 - bad / total
print(f'当日请求 {total:,}，坏请求 {bad:,}')
print(f'SLI = {sli:.5%}')

for target in (0.99, 0.995, 0.999, 0.9995):
    budget_bad = total * (1 - target)
    used = bad / budget_bad if budget_bad else 0
    print(f'SLO {target:.2%}: 预算 {budget_bad:,.0f} 坏请求，已用 {used:.1%}'
          + ('  ⚠️ 超预算' if used > 1 else ''))
PY
python3 slo.py
# 预期：SLI 约 99.5% 左右；99.9% 预算被烧穿，99% 尚有余量
```

| 输出 | 怎么用 |
| --- | --- |
| SLI | 现状 |
| 已用预算 | 该不该冻结发布 |
| 超预算 | 先修稳定性 |

### 第 3 步：按窗口看预算消耗速度

```bash
cat > window.py <<'PY'
import csv, datetime, collections

rows = [(datetime.datetime.fromisoformat(r['ts']), int(r['total']), int(r['bad']))
        for r in csv.DictReader(open('req.csv'))]

def window_stats(minutes, step=30):
    out = []
    for i in range(0, len(rows) - minutes, step):
        chunk = rows[i:i + minutes]
        t = sum(c[1] for c in chunk); b = sum(c[2] for c in chunk)
        out.append((chunk[0][0].strftime('%H:%M'), 1 - b / t, b))
    return out

for label, w in (('1h', 60), ('6h', 360)):
    stats = window_stats(w)
    worst = sorted(stats, key=lambda x: x[1])[:3]
    print(f'{label} 最差窗口:', [(t, f'{s:.3%}') for t, s, _ in worst])
PY
python3 window.py
# 预期：1h 最差窗口在 14:00 附近；6h 窗口被稀释
```

| 窗口 | 用途 |
| --- | --- |
| 1h / 5m | 快速发现 |
| 6h / 30m | 中速 |
| 3d / 6h | 慢性问题 |

## 三、动手 B：多窗口燃尽率告警

### 第 1 步：算燃尽率

```bash
cat > burn.py <<'PY'
import csv, datetime

SLO = 0.999
rows = [(datetime.datetime.fromisoformat(r['ts']), int(r['total']), int(r['bad']))
        for r in csv.DictReader(open('req.csv'))]

def rate_at(idx, minutes):
    chunk = rows[max(0, idx - minutes):idx + 1]
    t = sum(c[1] for c in chunk); b = sum(c[2] for c in chunk)
    if not t: return 0
    return (b / t) / (1 - SLO)          # 燃尽率

print(f"{'时间':<6}{'1h燃尽':>9}{'6h燃尽':>9}{'判定':>8}")
for idx in range(60, len(rows), 20):
    b1, b6 = rate_at(idx, 60), rate_at(idx, 360)
    verdict = 'PAGE' if b1 > 14 and b6 > 6 else ('TICKET' if b6 > 3 else '')
    ts = rows[idx][0].strftime('%H:%M')
    if verdict:
        print(f'{ts:<6}{b1:>9.1f}{b6:>9.1f}{verdict:>8}')
PY
python3 burn.py
# 预期：14:0x 出现 PAGE；平峰基本无输出
```

### 第 2 步：四个标准告警窗口

| 长窗 | 短窗 | 燃尽阈值 | 级别 | 含义 |
| --- | --- | --- | --- | --- |
| 1h | 5m | 14.4 | P0 | 2 天烧完 30 天预算 |
| 6h | 30m | 6 | P1 | 5 天烧完 |
| 3d | 6h | 1 | P2 | 正常消耗 |
| 30d | 6h | 1 | 报表 | 月度回顾 |

```bash
cat > rules.yml <<'YAML'
groups:
  - name: slo-burn
    rules:
      # 快烧：1h 窗口燃尽 14.4 倍，且 5m 也高，避免抖动
      - alert: SLOFastBurn
        expr: |
          (sum(rate(http_requests_total{code=~"5.."}[1h])) / sum(rate(http_requests_total[1h]))) / 0.001 > 14.4
          and
          (sum(rate(http_requests_total{code=~"5.."}[5m])) / sum(rate(http_requests_total[5m]))) / 0.001 > 14.4
        labels: {severity: P0}
      # 慢烧：6h + 30m
      - alert: SLOSlowBurn
        expr: |
          (sum(rate(http_requests_total{code=~"5.."}[6h])) / sum(rate(http_requests_total[6h]))) / 0.001 > 6
          and
          (sum(rate(http_requests_total{code=~"5.."}[30m])) / sum(rate(http_requests_total[30m]))) / 0.001 > 6
        labels: {severity: P1}
YAML
cat rules.yml
# 预期：长短双窗同时满足才触发 —— 抗抖动
```

### 第 3 步：对比"阈值告警"与"燃尽告警"

```bash
cat > compare.py <<'PY'
import csv, datetime

rows = [(datetime.datetime.fromisoformat(r['ts']), int(r['total']), int(r['bad']))
        for r in csv.DictReader(open('req.csv'))]

def first(cond, minutes=1):
    for i in range(minutes, len(rows)):
        chunk = rows[i - minutes:i]
        t = sum(c[1] for c in chunk); b = sum(c[2] for c in chunk)
        if cond(b / t if t else 0):
            return rows[i][0].strftime('%H:%M')
    return '未触发'

print('错误率 > 5% 首次触发:', first(lambda r: r > 0.05, 5))
print('燃尽率 > 14.4 首次触发:', first(lambda r: (r / 0.001) > 14.4, 20))
PY
python3 compare.py
# 预期：燃尽告警更早（因为它在错误率还低时就发现趋势）
```

## 四、动手 C：把 SLO 落到流程里

### 第 1 步：SLO 文档模板

```bash
cat > slo-doc.md <<'MD'
# 订单服务 SLO
## SLI
- 可用性：非 5xx 且非超时请求 / 总请求
- 延迟：P99 < 800ms 的请求占比

## SLO（滚动 30 天）
- 可用性 99.9%（预算 43.2 分钟）
- 延迟 99%（预算 7.2 小时慢请求）

## 测量口径
- 数据源：入口网关访问日志
- 排除：健康检查、压测流量（打标 test=1）

## 预算策略
- 预算 > 50%：正常发布
- 预算 20%–50%：限制高风险变更
- 预算 < 20%：冻结功能发布，只修稳定性
- 预算耗尽：必须复盘 + 稳定性专项
MD
cat slo-doc.md
# 预期：SLI/SLO/口径/策略四段齐全
```

### 第 2 步：预算驱动的发布门禁

| 剩余预算 | 允许 |
| --- | --- |
| > 50% | 全部变更 |
| 20%–50% | 需 lead 批准 |
| < 20% | 只允许修复类 |
| 0 | 冻结 + 专项 |

```bash
cat > gate.py <<'PY'
remaining = 0.18      # 从监控取
change_type = 'feature'   # feature / fix / config

if remaining > 0.5:
    print('允许发布', change_type)
elif remaining > 0.2:
    print('需 lead 批准', change_type)
elif change_type == 'fix':
    print('允许修复类发布')
else:
    print('拒绝：预算仅剩 %.0f%%，先修稳定性' % (remaining * 100))
PY
python3 gate.py
# 预期：拒绝 feature，允许 fix
```

### 第 3 步：SLO 的四个常见错误

| 错误 | 后果 | 纠正 |
| --- | --- | --- |
| SLO 定成 100% | 无法达成，失去意义 | 留预算 |
| SLI 用服务器指标 | 与用户感受脱节 | 用成功率/延迟 |
| 多团队共用一个大 SLO | 无法归责 | 按服务拆 |
| 定完不落地 | 只是墙上的数字 | 接发布门禁 |

```bash
echo '自检：你的 SLO 能不能回答「这周还能不能发版」？不能就是装饰。'
# 预期：打印自检问题
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| SLO 频繁击穿 | 目标过高/依赖不稳 | 预算消耗曲线 |
| 告警太晚 | 只看长窗口 | 加 1h/5m 快烧 |
| 告警太吵 | 只看瞬时错误率 | 长短双窗 |
| 团队不认 SLO | 没参与制定 | 一起定口径 |
| 预算永远够 | SLI 口径太松 | 把慢请求计入 |

## 六、五个坑

1. **把 SLA 当 SLO**
   现象：对内要求低于对外承诺。
   怎么避免：SLO 严于 SLA。

2. **SLO 100%**
   现象：任何抖动都是"违约"。
   怎么避免：留 0.1%–1% 预算。

3. **只算月度不设快窗**
   现象：烧穿了才发现。
   怎么避免：1h/5m + 6h/30m。

4. **排除太多流量**
   现象：SLI 好看，用户仍不满。
   怎么避免：只排除健康检查与压测。

5. **预算不接流程**
   现象：超预算照发版。
   怎么避免：门禁脚本化。

## 七、本章要点与练习

**要点**

- SLI 是测出来的，SLO 是定的，SLA 是承诺的；
- 错误预算 = 1 − SLO，用"分钟"表达才直观；
- 燃尽率 = 实际错误率 / 允许错误率；
- 告警用长短双窗，抗抖动又及时；
- SLO 必须接发布门禁才有意义。

**练习**

1. 把 SLO 改成 99.95%，重算预算与燃尽阈值。
2. 把慢请求（> 1s）完全计入 bad，看 SLI 变化。
3. 用 `burn.py` 加一条 3d/6h 慢烧规则。
4. 给你的服务写一份 SLO 文档（含排除口径）。
5. 设计"预算耗尽后"的三条强制措施。
