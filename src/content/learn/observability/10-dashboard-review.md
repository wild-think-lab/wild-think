---
title: 仪表盘与复盘：让人一眼看懂（手把手）
module: 进阶篇
summary: 从"值班盯着 40 个面板还是一脸茫然"讲起，先讲清看板分层与黄金指标布局，再动手用 Python 生成一个自包含 HTML 值班看板（含红黄绿判定与下钻链接），最后用一次故障复盘验证看板能不能在 1 分钟内回答"哪里坏了"。
minutes: 160
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：全章 Python 标准库生成静态 HTML，**不需要 Grafana**；D 节给 Grafana 面板 JSON 的对照说明。

| 系统 | Python | 说明 |
| --- | --- | --- |
| Rocky 9/8 | 3.9+ | 推荐 |
| CentOS 7 | `yum install -y python3` | 可用 |
| Ubuntu/Debian | 3.10+ | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 生成看板 |
| 浏览器 | 打开 HTML |
| 磁盘 | 几 MB |

```bash
python3 -V; mkdir -p ~/cn-lab/obs10 && cd ~/cn-lab/obs10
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

## 一、先弄懂：三层看板与一个原则

### 三层

| 层 | 看的人 | 内容 | 刷新 |
| --- | --- | --- | --- |
| L1 业务总览 | 全员/老板 | 核心 SLO、订单量、支付成功率 | 1min |
| L2 服务概览 | 值班 | 每服务四黄金信号 | 30s |
| L3 排障下钻 | 故障处理人 | 实例/接口/依赖 | 10s |

### 一个原则

```text
图表不是越多越好：一屏之内必须能回答"现在正常吗"。
超过 12 个图就开始互相干扰；每个图必须有单位和阈值线。
```

### 黄金指标布局

| 位置 | 内容 |
| --- | --- |
| 左上 | 总体状态灯（红黄绿） |
| 第一行 | 流量、错误率、延迟 P99、饱和度 |
| 第二行 | 按服务的错误率热力 |
| 第三行 | 依赖（DB/缓存/下游） |

### 复盘看什么

| 项 | 看板要能回答 |
| --- | --- |
| 起点 | 第一个异常指标是什么、几点 |
| 扩散 | 影响的接口/实例范围 |
| 恢复 | 止血后指标何时回落 |
| 对比 | 与上周同日同时段差异 |

## 二、动手 A：造一份分钟级数据

### 第 1 步：生成多服务指标

```bash
cat > gendash.py <<'PY'
import json, random, datetime

start = datetime.datetime(2026, 12, 13, 8, 0)
services = ['gateway', 'order', 'pay', 'user']
rows = []
for i in range(360):                       # 6 小时
    t = start + datetime.timedelta(minutes=i)
    for s in services:
        err = 0.002 + random.uniform(0, 0.003)
        lat = 120 + random.uniform(-30, 30)
        qps = 40 + random.uniform(-10, 10)
        if s == 'pay' and 14 <= t.hour and t.minute < 20:
            err += 0.09
            lat += 900
        rows.append({'ts': t.isoformat(), 'svc': s,
                     'qps': round(qps, 1), 'err': round(min(err, 1), 4),
                     'p99': round(lat, 0), 'sat': round(random.uniform(0.2, 0.6), 2)})
json.dump(rows, open('metrics.json', 'w'), ensure_ascii=False)
print('生成', len(rows), '条')
PY
python3 gendash.py
python3 -c "import json;d=json.load(open('metrics.json'));print(d[0])"
# 预期：每服务每分钟一条，pay 在 14 点异常
```

### 第 2 步：先算"健康判定"

```bash
cat > health.py <<'PY'
import json, collections

rows = json.load(open('metrics.json'))
TH = {'err': 0.02, 'p99': 500, 'sat': 0.85}

latest = collections.defaultdict(dict)
for r in rows:
    latest[r['svc']] = r

def judge(r):
    if r['err'] > TH['err'] * 3 or r['p99'] > TH['p99'] * 2:
        return 'red'
    if r['err'] > TH['err'] or r['p99'] > TH['p99'] or r['sat'] > TH['sat']:
        return 'yellow'
    return 'green'

for svc, r in latest.items():
    print(f"{svc:<8}{judge(r):<7}err={r['err']:.2%} p99={r['p99']:.0f}ms sat={r['sat']:.0%}")
PY
python3 health.py
# 预期：pay 在故障时段为 red，其余 green
```

| 判定 | 条件 | 动作 |
| --- | --- | --- |
| 红 | 严重超阈 | 立即介入 |
| 黄 | 轻度超阈 | 关注 |
| 绿 | 全部正常 | 不动 |

## 三、动手 B：生成一屏看板

### 第 1 步：输出自包含 HTML

```bash
cat > build_dash.py <<'PY'
import json, collections, html

rows = json.load(open('metrics.json'))
TH = {'err': 0.02, 'p99': 500, 'sat': 0.85}
by_svc = collections.defaultdict(list)
for r in rows:
    by_svc[r['svc']].append(r)

def latest(svc): return by_svc[svc][-1]
def judge(r):
    if r['err'] > TH['err']*3 or r['p99'] > TH['p99']*2: return 'red'
    if r['err'] > TH['err'] or r['p99'] > TH['p99'] or r['sat'] > TH['sat']: return 'yellow'
    return 'green'

COLOR = {'red': '#e5484d', 'yellow': '#f5a623', 'green': '#30a46c'}

def spark(vals, w=220, h=40):
    if not vals: return ''
    mx = max(vals) or 1
    step = w / max(1, len(vals) - 1)
    pts = ' '.join(f'{i*step:.1f},{h - v/mx*h:.1f}' for i, v in enumerate(vals))
    return f'<svg width="{w}" height="{h}"><polyline points="{pts}" fill="none" stroke="#ff8a3d" stroke-width="1.6"/></svg>'

cards = []
for svc in ('gateway', 'order', 'pay', 'user'):
    r = latest(svc)
    hist = by_svc[svc]
    cards.append(f'''
    <div class="card">
      <div class="head"><span class="dot" style="background:{COLOR[judge(r)]}"></span>
        <b>{svc}</b><span class="tag">{judge(r).upper()}</span></div>
      <div class="kpis">
        <div><span>QPS</span><b>{r['qps']:.0f}</b></div>
        <div><span>错误率</span><b>{r['err']:.2%}</b></div>
        <div><span>P99</span><b>{r['p99']:.0f}ms</b></div>
        <div><span>饱和度</span><b>{r['sat']:.0%}</b></div>
      </div>
      <div class="chart">{spark([h['p99'] for h in hist])}</div>
      <a href="#{svc}-detail">下钻 →</a>
    </div>''')

worst = sorted(rows, key=lambda x: x['err'], reverse=True)[:5]
table = ''.join(f"<tr><td>{html.escape(w['ts'][11:16])}</td><td>{w['svc']}</td>"
                f"<td>{w['err']:.1%}</td><td>{w['p99']:.0f}ms</td></tr>" for w in worst)

doc = f'''<!doctype html><meta charset="utf-8"><title>值班看板</title>
<style>
body{{background:#0f1115;color:#e6e6e6;font-family:-apple-system,"Segoe UI",sans-serif;margin:0;padding:24px}}
h1{{font-size:18px;margin:0 0 4px}} .sub{{color:#8b8f98;font-size:12px;margin-bottom:18px}}
.grid{{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:14px}}
.card{{background:#171a21;border:1px solid #262b36;border-radius:10px;padding:14px}}
.head{{display:flex;align-items:center;gap:8px;margin-bottom:10px}}
.dot{{width:10px;height:10px;border-radius:50%}} .tag{{margin-left:auto;font-size:11px;color:#8b8f98}}
.kpis{{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:10px}}
.kpis span{{display:block;color:#8b8f98;font-size:11px}} .kpis b{{font-size:15px}}
a{{color:#ff8a3d;font-size:12px;text-decoration:none}}
table{{width:100%;border-collapse:collapse;margin-top:18px;font-size:13px}}
th,td{{text-align:left;padding:6px 8px;border-bottom:1px solid #262b36}}
th{{color:#8b8f98;font-weight:500}}
</style>
<h1>生产值班看板</h1>
<div class="sub">数据截至 {rows[-1]['ts']} · 阈值：错误率 2% / P99 500ms / 饱和度 85%</div>
<div class="grid">{''.join(cards)}</div>
<h3 style="margin-top:24px;font-size:14px">Top5 异常分钟</h3>
<table><tr><th>时间</th><th>服务</th><th>错误率</th><th>P99</th></tr>{table}</table>
'''
open('dashboard.html', 'w', encoding='utf-8').write(doc)
print('生成 dashboard.html', len(doc), '字节')
PY
python3 build_dash.py
# 预期：生成 HTML，四个卡片 + Top5 表
```

### 第 2 步：检查"一屏能回答什么"

| 问题 | 看板能否回答 |
| --- | --- |
| 现在正常吗 | 四个状态灯 |
| 哪个服务坏 | 红色卡片 |
| 坏了多久 | 曲线拐点 |
| 影响多大 | 错误率与 P99 |
| 下一步看哪 | 下钻链接 |

```bash
grep -c 'class="card"' dashboard.html
grep -o 'LATENCY\|ERROR' dashboard.html | head -3
# 预期：4 个卡片；有阈值说明
```

## 四、动手 C：用复盘验证看板

### 第 1 步：写复盘问答表

```bash
cat > review.md <<'MD'
# 故障复盘（用看板回答）
1 第一个异常出现在几点？（看 P99 曲线拐点）
2 是单一服务还是全体？（看状态灯分布）
3 是资源问题还是业务问题？（饱和度 vs 错误率）
4 影响面多大？（错误率 × QPS 估算受影响请求）
5 止血后多久恢复？（曲线回落时间）
6 与上周同日相比如何？（需要保留历史）
MD
cat review.md
# 预期：六问都能在看板上找到入口
```

### 第 2 步：算影响面

```bash
cat > impact.py <<'PY'
import json
rows = json.load(open('metrics.json'))
bad = [r for r in rows if r['svc'] == 'pay' and r['err'] > 0.02]
affected = sum(r['qps'] * 60 * r['err'] for r in bad)
print(f'异常分钟数 {len(bad)}，估算受影响请求 {affected:,.0f} 次')
print('窗口:', bad[0]['ts'][11:16], '→', bad[-1]['ts'][11:16])
PY
python3 impact.py
# 预期：给出分钟数、受影响请求量、窗口
```

### 第 3 步：看板评审五条

| 检查 | 不合格表现 |
| --- | --- |
| 一屏原则 | 要滚动才能看到状态 |
| 单位与阈值 | 只有数字没有线 |
| 时间对齐 | 各图时间范围不同 |
| 下钻路径 | 点不进去 |
| 空白与噪音 | 大量无数据面板 |

```bash
echo "评审时让一个不熟悉系统的人看 60 秒，然后问他：现在正常吗？哪坏了？答不上就改。"
# 预期：打印评审方法
```

### 第 4 步：Grafana 面板要点（对照）

| 项 | 建议 |
| --- | --- |
| 变量 | `$env`/`$service` 顶部统一 |
| 时间范围 | 全局联动 |
| 阈值线 | 每个图都设 |
| 单位 | 用内置单位（s/ms/%） |
| 告警链接 | 图右上角挂告警 |

```bash
cat > panel-note.md <<'MD'
Grafana 面板 JSON 关键字段：
- targets[].expr：PromQL
- fieldConfig.defaults.thresholds：阈值与颜色
- fieldConfig.defaults.unit：单位
- templating.list：变量
- links：下钻链接
MD
cat panel-note.md
# 预期：知道改哪几个字段
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 值班看不出问题 | 无状态灯/阈值 | 加红黄绿 |
| 图很多但没用 | 没有分层 | 拆 L1/L2/L3 |
| 复盘对不上时间 | 各图时间范围不同 | 全局时间 |
| 面板加载慢 | 查询太重/时间窗太大 | 预聚合 |
| 没人下钻 | 没有链接 | 加跳转 |

## 六、五个坑

1. **把所有指标都放一屏**
   现象：信息过载。
   怎么避免：分层。

2. **只有折线没有阈值**
   现象：看不出好坏。
   怎么避免：阈值线 + 颜色。

3. **P99 与平均混放**
   现象：误判。
   怎么避免：统一 P99。

4. **看板不写数据延迟**
   现象：以为实时，其实滞后 5 分钟。
   怎么避免：标注采集间隔。

5. **复盘不看看板**
   现象：看板与实战脱节。
   怎么避免：复盘必须用它回答六问。

## 七、本章要点与练习

**要点**

- 三层看板：业务总览 / 服务概览 / 排障下钻；
- 一屏回答"现在正常吗"；
- 每个图要有单位和阈值线；
- 状态灯用红黄绿统一语义；
- 复盘六问必须能从看板找到答案。

**练习**

1. 给 `build_dash.py` 加"依赖服务"一行（DB/缓存）。
2. 把阈值改成按服务不同（支付更严）。
3. 加一个"与 1 小时前对比"的差值显示。
4. 用 60 秒测试法让别人试用你的看板。
5. 写一份你团队的 L1 看板指标清单（不超过 8 个）。
