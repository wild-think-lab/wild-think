---
title: 第 5 章 · 数据与指标（手把手）
module: 熟练篇
summary: 分清北极星与过程指标，看懂漏斗和留存，避开 AB 测试选样本、显著性和多变量的坑。本章用 Python 标准库造一批事件数据，算漏斗、留存，并跑一次显著性检验，让你亲手看到"样本不够就下结论"的后果。
minutes: 190
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要装 pandas**：全部用 Python 标准库（`statistics`、`math`、`json`）实现漏斗、留存与 z 检验。想用 pandas 也可以，但本章不依赖。



### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 全流程 |
| 200MB 空间 | 造事件数据 |

```bash
python3 -V; mkdir -p ~/cn-lab/pm05 && cd ~/cn-lab/pm05
```


### 装法与发行版差异（Python 3 与 pip）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Python 3 | `yum install -y python3` | `dnf install -y python3` | 自带 | 自带 |
| 装 pip | `yum install -y python3-pip` | `dnf install -y python3-pip` | `apt install -y python3-pip` | `apt install -y python3-pip` |
| 建虚拟环境 | `python3 -m venv .venv` | 同左 | 先 `apt install -y python3-venv`，再 `python3 -m venv .venv` | 同 Ubuntu |
| 换国内源 | `pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 `python3` 是 3.6，`match`、`str.removeprefix` 等 3.9+ 语法不可用，要更高版本得装 SCL 或源码编译；Ubuntu 22.04 是 3.10、Debian 12 是 3.11，本章脚本都能直接跑。CentOS 7 源已进 vault，`yum` 报 `Cannot find a valid baseurl` 时把 `mirrorlist` 换成 `baseurl=https://vault.centos.org/7.9.2009/os/$basearch/`。

## 一、先弄懂：三层指标

### 三层

| 层 | 作用 | 例子 |
| --- | --- | --- |
| 北极星 | 一句话说明产品价值 | 周活跃下单用户数 |
| 一级指标 | 拆解北极星 | 新客下单率、老客复购率 |
| 过程指标 | 可干预的动作 | 加购率、支付成功率 |

### 指标要满足 SMART

| 要求 | 反例 | 正例 |
| --- | --- | --- |
| 具体 | 提升体验 | 支付成功率 |
| 可测 | 更流畅 | P95 首屏 <1.5s |
| 可归因 | 增长 | 某渠道新客下单率 |

### 三个必看分析

| 分析 | 回答什么 |
| --- | --- |
| 漏斗 | 用户在哪一步流失 |
| 留存 | 用户是否还会回来 |
| AB 实验 | 改动是否真的有效 |

## 二、动手 A：造事件数据并算漏斗

### 第 1 步：生成事件

```bash
cat > gen_events.py <<'PY'
import json, random, datetime

random.seed(11)
steps = ['view', 'cart', 'order', 'pay']
# 各步转化率（模拟真实漏斗）
conv = {'view': 1.0, 'cart': 0.42, 'order': 0.55, 'pay': 0.78}

users = [f'u{i:04d}' for i in range(2000)]
rows = []
base = datetime.datetime(2026, 12, 1, 9, 0, 0)

for u in users:
    t = base + datetime.timedelta(minutes=random.randint(0, 60 * 24 * 7))
    reached = True
    for s in steps:
        if s != 'view' and random.random() > conv[s]:
            reached = False
            break
        rows.append({'ts': (t + datetime.timedelta(seconds=random.randint(10, 600))).isoformat(),
                     'user': u, 'event': s})
        t = t + datetime.timedelta(seconds=random.randint(30, 900))

with open('events.jsonl', 'w') as f:
    for r in rows:
        f.write(json.dumps(r) + '\n')
print(f'生成 {len(rows)} 条事件，{len(set(r["user"] for r in rows))} 个用户')
PY
python3 gen_events.py
head -2 events.jsonl
```

### 第 2 步：算漏斗

```bash
cat > funnel.py <<'PY'
import json, collections

rows = [json.loads(l) for l in open('events.jsonl')]
steps = ['view', 'cart', 'order', 'pay']

# 每个用户在各步是否到达（按顺序，用集合判断更宽松，严格应按时间序）
reached = collections.defaultdict(set)
for r in rows:
    reached[r['event']].add(r['user'])

prev = None
print(f"{'步骤':<8}{'人数':>6}{'相对上一步':>12}{'相对首步':>10}")
for s in steps:
    n = len(reached[s])
    rel_prev = f'{n/prev:.1%}' if prev else '—'
    rel_first = f'{n/len(reached[steps[0]]):.1%}'
    print(f'{s:<8}{n:>6}{rel_prev:>12}{rel_first:>10}')
    prev = n

print('\n最大流失点：')
pairs = [(steps[i], steps[i+1], len(reached[steps[i]]) and len(reached[steps[i+1]])/len(reached[steps[i]]))
         for i in range(len(steps)-1)]
worst = min(pairs, key=lambda x: x[2])
print(f'  {worst[0]} → {worst[1]}  转化 {worst[2]:.1%}')
PY
python3 funnel.py
# 预期：view→cart 流失最大（约 42%）
```

| 读法 | 含义 |
| --- | --- |
| 相对首步 | 整体转化 |
| 相对上一步 | 该步的转化能力 |
| 最大流失点 | 优先优化位置 |

### 第 3 步：算留存（次日/7 日）

```bash
cat > retention.py <<'PY'
import json, collections, datetime

rows = [json.loads(l) for l in open('events.jsonl')]
first_day = {}
days = collections.defaultdict(set)
for r in rows:
    d = r['ts'][:10]
    u = r['user']
    days[u].add(d)
    if u not in first_day or d < first_day[u]:
        first_day[u] = d

def daterange(a, b):
    d0 = datetime.date.fromisoformat(a)
    for i in range((datetime.date.fromisoformat(b) - d0).days + 1):
        yield (d0 + datetime.timedelta(days=i)).isoformat()

cohort = collections.defaultdict(lambda: {'base': 0, 'ret': collections.Counter()})
for u, d0 in first_day.items():
    c = cohort[d0]; c['base'] += 1
    for d in days[u]:
        delta = (datetime.date.fromisoformat(d) - datetime.date.fromisoformat(d0)).days
        if delta > 0:
            c['ret'][delta] += 1

print(f"{'首日':<12}{'新增':>6}{'次日留存':>10}{'7日留存':>10}")
for d0 in sorted(cohort)[:5]:
    c = cohort[d0]
    r1 = c['ret'][1] / c['base'] if c['base'] else 0
    r7 = c['ret'][7] / c['base'] if c['base'] else 0
    print(f"{d0:<12}{c['base']:>6}{r1:>10.1%}{r7:>10.1%}")
print('\n注意：本例数据带"一次性购买"特征，留存低属正常；要看趋势而非绝对值')
PY
python3 retention.py
# 预期：列出首日队列的次日/7 日留存
```

## 三、动手 B：AB 实验的显著性

### 第 1 步：算两个版本的转化差异

```bash
cat > ab.py <<'PY'
import math

def two_prop_z(n1, c1, n2, c2):
    p1, p2 = c1 / n1, c2 / n2
    p = (c1 + c2) / (n1 + n2)
    se = math.sqrt(p * (1 - p) * (1 / n1 + 1 / n2))
    if se == 0:
        return 0, 1.0
    z = (p1 - p2) / se
    # 双侧 p 值近似（正态）
    pval = 2 * (1 - 0.5 * (1 + math.erf(abs(z) / math.sqrt(2))))
    return z, pval

cases = [
    ('小样本', 100, 12, 100, 16),
    ('中样本', 1000, 120, 1000, 150),
    ('大样本', 10000, 1200, 10000, 1300),
]
for name, n1, c1, n2, c2 in cases:
    z, p = two_prop_z(n1, c1, n2, c2)
    sig = '显著' if p < 0.05 else '不显著'
    print(f'{name:<8}A={c1/n1:.1%} B={c2/n2:.1%} z={z:>5.2f} p={p:.4f} → {sig}')
PY
python3 ab.py
# 预期：小样本不显著，大样本可能显著
```

| 结论 | 说明 |
| --- | --- |
| p<0.05 | 差异不太可能由偶然造成 |
| 不显著但 B 更高 | 不能宣布胜利 |
| 显著但提升极小 | 要看业务是否值得 |

### 第 2 步：算所需样本量（避免"跑两天就下结论"）

```bash
cat > sample_size.py <<'PY'
import math

def n_per_group(p1, p2, alpha=0.05, power=0.8):
    z_a = 1.96      # alpha=0.05 双侧
    z_b = 0.84      # power=0.8
    p = (p1 + p2) / 2
    num = (z_a * math.sqrt(2 * p * (1 - p)) + z_b * math.sqrt(p1*(1-p1)+p2*(1-p2))) ** 2
    return math.ceil(num / (p1 - p2) ** 2)

for base, lift in [(0.12, 0.02), (0.12, 0.01), (0.30, 0.03)]:
    n = n_per_group(base, base + lift)
    print(f'基线 {base:.0%}，期望提升 {lift:.0%}（绝对）→ 每组需 {n} 人，共 {n*2} 人')
print('\n如果你每天只有 200 人，组 100 人 × 2 —— 需要等很多天，别急着下结论')
PY
python3 sample_size.py
# 预期：提升越小，所需样本越大
```

### 第 3 步：四个 AB 坑

| 坑 | 后果 | 避免 |
| --- | --- | --- |
| 样本不足 | 假阳性 | 先算样本量 |
| 多重比较 | 20 个指标总有一个显著 | 只设 1 个主指标 |
| 中途偷看 | 提前停止偏差 | 固定周期 |
| 分流不均 | 两组用户不同质 | 按用户 ID 哈希 |

```bash
cat > ab_rules.md <<'MD'
1 先定唯一主指标，其余为观测指标
2 上线前算样本量与所需天数，写进实验方案
3 固定周期，不中途改规则/不偷看提前停
4 分流用 user_id 哈希，保证稳定分组
5 结论必须写"是否达到最小可感知效果（MDE）"
MD
cat ab_rules.md
# 预期：五条
```

## 四、动手 C：把指标写成看板

### 第 1 步：一页指标定义

```bash
cat > metric_def.md <<'MD'
# 指标定义（避免各说各话）
| 指标 | 定义 | 口径 | 数据源 |
| 周活跃下单用户 | 7 天内至少 1 笔已支付订单的去重用户 | 按支付时间 | orders 表 |
| 加购率 | 加购用户 / 访问商品页用户 | 同一天 | events |
| 支付成功率 | 支付成功笔数 / 发起支付笔数 | 按订单 | pay_log |
| 次日留存 | 次日有任意事件的用户 / 当日新增 | 自然日 | events |
MD
cat metric_def.md
# 预期：四行，口径明确
```

### 第 2 步：生成静态看板

```bash
cat > board.py <<'PY'
import json, collections

rows = [json.loads(l) for l in open('events.jsonl')]
steps = ['view', 'cart', 'order', 'pay']
reached = collections.defaultdict(set)
for r in rows:
    reached[r['event']].add(r['user'])

funnel_rows = ''
prev = None
for s in steps:
    n = len(reached[s])
    conv = f'{n/prev:.1%}' if prev else '—'
    funnel_rows += f'<tr><td>{s}</td><td>{n}</td><td>{conv}</td></tr>'
    prev = n

page = f"""<!doctype html><meta charset="utf-8"><title>指标看板</title>
<style>
body{{background:#0f1115;color:#e6e6e6;font:14px/1.7 system-ui;padding:24px}}
h1{{color:#ff8a3d;font-size:18px}}
table{{border-collapse:collapse;max-width:520px}}
th,td{{border-bottom:1px solid #262b33;padding:8px 12px;text-align:left}}
th{{color:#8b949e;font-weight:500}}
</style>
<h1>核心漏斗</h1>
<table><tr><th>步骤</th><th>人数</th><th>相对上一步</th></tr>{funnel_rows}</table>
"""
open('board.html', 'w').write(page)
print('生成 board.html')
PY
python3 board.py
# 预期：生成可打开的一页看板
```

### 第 3 步：指标自检

```bash
cat > metric_check.md <<'MD'
- [ ] 每个指标有唯一口径（谁能改？改要评审）
- [ ] 北极星能一句话解释，且不被过程指标替代
- [ ] 漏斗有明确的"最大流失点"结论
- [ ] AB 有样本量计算与固定周期
- [ ] 看板上的数字与后台能对上（抽样核对）
MD
cat metric_check.md
# 预期：五项
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 各团队数字不一致 | 口径不同 | `metric_def.md` |
| 改版后"看起来变好" | 样本不足/未显著 | `ab.py` |
| 指标都涨但收入不涨 | 过程指标替代北极星 | 北极星定义 |
| 漏斗看不出问题 | 只算总量未分渠道 | 分群漏斗 |
| 留存突然暴跌 | 埋点/口径变更 | 变更记录 |

## 六、五个坑

1. **北极星选成过程指标**
   现象：点击率涨，收入不涨。
   怎么避免：北极星要贴近价值。

2. **AB 跑两天就宣布**
   现象：假阳性。
   怎么避免：先算样本量。

3. **同时看 20 个指标**
   现象：总有一个"显著"。
   怎么避免：唯一主指标。

4. **口径随手改**
   现象：同比失真。
   怎么避免：口径版本化。

5. **只看平均不看分布**
   现象：被极端值带偏。
   怎么避免：看分位数 + 分群。

## 七、本章要点与练习

**要点**

- 三层指标：北极星、一级、过程；
- 漏斗找最大流失点，留存看趋势；
- AB 先算样本量，定唯一主指标；
- 指标必须有唯一口径；
- 数字要能抽样核对。

**练习**

1. 跑 `gen_events.py` + `funnel.py`，指出最大流失步骤。
2. 用 `retention.py` 算次日与 7 日留存。
3. 用 `ab.py` 对比小/中/大样本的显著性差异。
4. 用 `sample_size.py` 算你要验证的提升需要多少人。
5. 用 `metric_def.md` 给你产品写 4 个指标定义。
