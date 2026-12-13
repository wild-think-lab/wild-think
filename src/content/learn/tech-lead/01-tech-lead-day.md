---
title: 第 1 章 · 技术负责人一天在干什么（手把手）
module: 入门篇
summary: 讲清技术负责人一天在交付、人、外部沟通三块怎么分配，四类会议各解决什么，交付与人如何取舍。本章用一份一周时间记录 + 一个占比脚本，把"整天在救火"变成能看见的三块占比，再用阻塞账本把站会从念流水账改成推阻塞。
minutes: 190
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要装软件**：Python 3 标准库读写 CSV，**不用 Docker**，一台机器即可跑完全部实验。

| 系统 | Python 3 | 说明 |
| --- | --- | --- |
| Rocky 9/8 | 自带 | `dnf install -y python3` 一般可省 |
| CentOS 7 | `yum install -y python3` | 已 EOL，注意源可用性 |
| Ubuntu/Debian | 自带 | `apt install -y python3` 一般可省 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 跑统计脚本 |
| 一周日历/待办导出 | 没有就靠回忆填 |
| 一个终端 | 执行脚本 |

```bash
python3 -V
mkdir -p ~/cn-lab/tl01 && cd ~/cn-lab/tl01
```

## 一、先弄懂：技术负责人不是"最能写代码的人"

### 一天只有三块时间

| 时间块 | 在干什么 | 要留下的东西 |
| --- | --- | --- |
| 交付 | 看方案、评代码、盯排期与质量 | 评审结论、风险清单 |
| 人 | 一对一、辅导、给反馈 | 状态记录、下一步约定 |
| 外部沟通 | 跨部门对齐、向上汇报 | 接口口径、优先级结论 |

> 判断一天有没有空转，不看开了多少会，看每块时间**留下了别人能直接用的东西**。

### 四类会议各解决一个问题

| 会议 | 本场要拿到的结论 | 常见跑偏 |
| --- | --- | --- |
| 站会 | 每条阻塞的归属与解除时间 | 轮流念流水账 |
| 需求评审 | 通过 / 改后通过 / 退回 | 走完流程没人拍板 |
| 一对一 | 状态、困难、下一步约定 | 变成进度汇报 |
| 跨部门对齐 | 边界、接口、优先级与责任人 | 吵完各干各的 |

### 交付与人是取舍

时间有限：挤人，短期出活快、长期留不住；挤交付，短期看着稳、长期攒事故。**依据是当前风险在哪，不是哪头声音大。**

## 二、动手 A：把一周时间算成三块占比

### 第 1 步：记一周时间账

```bash
cat > week.csv <<'CSV'
date,start,end,activity,block
12-09,09:00,10:30,过两个版本方案与风险清单,delivery
12-09,10:30,11:00,给水野亚美评订单模块代码,delivery
12-09,11:00,12:00,和火野丽对齐发布窗口,external
12-09,14:00,14:30,站会,delivery
12-09,14:30,15:00,和木野真琴一对一,people
12-09,15:00,17:00,修线上导出超时,delivery
12-10,09:00,10:00,写季度技术规划,delivery
12-10,10:00,11:00,跨部门接口对齐会,external
12-10,14:00,16:00,面试候选人,people
12-10,16:00,17:30,救火：库连接打满,delivery
12-11,09:00,09:30,站会,delivery
12-11,09:30,11:30,评审新方案,delivery
12-11,14:00,15:00,和爱野美奈子谈成长,people
12-11,15:00,17:00,写架构文档,delivery
12-12,09:00,10:00,和产品对齐优先级,external
12-12,10:00,12:00,改代码：支付回调,delivery
12-12,14:00,15:30,救火：消息积压,delivery
12-12,15:30,16:00,站会,delivery
12-13,09:00,10:00,复盘本周事故,delivery
12-13,10:00,12:00,写周报与向上汇报,external
CSV
wc -l week.csv
# 预期：21 行（1 行表头 + 20 条记录）
```

### 第 2 步：算三块占比

```bash
cat > audit.py <<'PY'
import csv, collections

NAME = {'delivery': '交付', 'people': '人', 'external': '外部沟通'}

def minutes(a, b):
    h1, m1 = map(int, a.split(':')); h2, m2 = map(int, b.split(':'))
    return (h2 * 60 + m2) - (h1 * 60 + m1)

rows = list(csv.DictReader(open('week.csv')))
agg = collections.Counter()
by_day = collections.defaultdict(collections.Counter)
for r in rows:
    m = minutes(r['start'], r['end'])
    agg[r['block']] += m
    by_day[r['date']][r['block']] += m

total = sum(agg.values())
print(f'总计 {total/60:.1f} 小时，{len(by_day)} 个工作日')
for k in ('delivery', 'people', 'external'):
    v = agg[k]
    bar = '#' * int(v / total * 40)
    print(f'{NAME[k]:<6}{v/60:>6.1f}h {v/total*100:>5.1f}%  {bar}')

print('\n按天：')
for d in sorted(by_day):
    c = by_day[d]
    print(f"{d}  交付 {c['delivery']/60:.1f}h  人 {c['people']/60:.1f}h  外部 {c['external']/60:.1f}h")

fire = [r for r in rows if '救火' in r['activity'] or '修线上' in r['activity']]
ft = sum(minutes(r['start'], r['end']) for r in fire)
print(f'\n救火 {len(fire)} 次，共 {ft/60:.1f}h，占交付 {ft/agg["delivery"]*100:.0f}%')
PY
python3 audit.py
# 预期：交付占比最高，"人"偏低，救火占交付一大块
```

### 第 3 步：读出问题

| 读数 | 说明什么 | 先动哪里 |
| --- | --- | --- |
| 救火 > 交付 30% | 质量/容量欠账在吃掉规划时间 | 排技术债 |
| 人 < 10% | 一对一被挤掉 | 日历先占固定块 |
| 外部 < 5% | 口径靠猜，返工在后面 | 每周固定对齐 |
| 某天"人"为 0 | 状态问题在积累 | 当天补一次 |

```bash
cat > readout.py <<'PY'
import csv, collections
NAME = {'delivery': '交付', 'people': '人', 'external': '外部沟通'}
def minutes(a, b):
    h1, m1 = map(int, a.split(':')); h2, m2 = map(int, b.split(':'))
    return (h2*60+m2)-(h1*60+m1)
rows = list(csv.DictReader(open('week.csv')))
agg = collections.Counter(); total = 0
for r in rows:
    m = minutes(r['start'], r['end']); agg[r['block']] += m; total += m
fire = sum(minutes(r['start'], r['end']) for r in rows if '救火' in r['activity'] or '修线上' in r['activity'])
tips = []
if fire / agg['delivery'] > 0.30: tips.append('救火占交付超 30% → 先把最贵的一笔技术债排进下个迭代')
if agg['people'] / total < 0.10: tips.append('「人」不足 10% → 日历上先占两个固定一对一')
if agg['external'] / total < 0.05: tips.append('「外部沟通」不足 5% → 每周固定一次跨部门对齐')
print('\n'.join(f'- {t}' for t in tips) or '- 三块大致均衡，继续保持并按周复核')
PY
python3 readout.py
# 预期：给出 1–3 条具体动作
```

## 三、动手 B：用阻塞账本改造站会

### 第 1 步：把阻塞写成结构化记录

```bash
mkdir -p tracker
cat > tracker/blocked.md <<'MD'
# 阻塞账本
| 编号 | 事项 | 卡在谁 | 等什么条件 | 记录日 | 升级? |
| B1 | 订单接口联调 | 支付方 | 沙箱环境开通 | 12-02 | 是 |
| B2 | 列表分页 | 前端组 | 组件 2.3 发布 | 12-03 | 否 |
| B3 | 导出慢查询优化 | DBA | 索引变更窗口 | 12-05 | 否 |
| B4 | 短信通道切换 | 供应商 | 资质审核 | 11-28 | 是 |
MD
cat tracker/blocked.md
# 预期：4 条，含"卡在谁/等什么"
```

### 第 2 步：算出挂了几天、该不该升级

```bash
cat > blocked.py <<'PY'
import re, datetime

TODAY = datetime.date(2026, 12, 13)
SLA = 5   # 超过 5 个自然日未解除就升级

rows = []
for line in open('tracker/blocked.md', encoding='utf-8'):
    if not line.startswith('| B'):
        continue
    c = [x.strip() for x in line.strip().strip('|').split('|')]
    idx, item, who, cond, day = c[0], c[1], c[2], c[3], c[4]
    d = datetime.date(2026, int(day.split('-')[0]), int(day.split('-')[1]))
    age = (TODAY - d).days
    rows.append((idx, item, who, cond, age, age > SLA))

rows.sort(key=lambda r: -r[4])
print(f"{'编号':<5}{'事项':<16}{'卡在':<8}{'挂了':>5}{'处理':>8}")
for idx, item, who, cond, age, need in rows:
    print(f'{idx:<5}{item:<16}{who:<8}{age:>4}天{"  升级" if need else "  跟进"}')
print(f'\n超过 {SLA} 天需升级：{[r[0] for r in rows if r[5]]}')
PY
python3 blocked.py
# 预期：B4 最久，标"升级"
```

### 第 3 步：站会只问三句

| 三句 | 目的 |
| --- | --- |
| 你手上哪件事卡住了？ | 新增/更新阻塞 |
| 卡在谁、等什么？ | 补齐账本字段 |
| 需要我做什么？ | 明确 TL 的动作 |

```bash
cat > standup.md <<'MD'
# 站会规则（贴墙上）
1 每人 ≤90 秒，只说：昨天推进了什么 / 今天推进什么 / 卡在哪
2 只记录"卡在谁、等什么"，会后 TL 更新 blocked.md
3 账本挂满 5 天未解除 → 当天升级到跨部门对齐，不重复念
4 站会不开方案讨论，有争议的另约 30 分钟
MD
cat standup.md
# 预期：四条，可执行
```

## 四、动手 C：会议产出台账

### 第 1 步：每场会先写"要拿到什么"

```bash
cat > meetings.md <<'MD'
| 日期 | 会议 | 本场要拿到的结论 | 实际拿到 | 责任人 | 下次 |
| 12-09 | 站会 | 每条阻塞的归属与时间 | B1 升级支付方对接人 | 火野丽 | 12-10 |
| 12-09 | 需求评审 | 通过/改后通过/退回 | 改后通过：补验收标准 | 木野真琴 | 12-11 |
| 12-10 | 接口对齐 | 节点表与口径 | 节点表已确认 | 水野亚美 | 12-17 |
| 12-11 | 一对一 | 状态与下一步约定 | 想转 SRE，先做 1 个项目 | 爱野美奈子 | 12-18 |
MD
cat meetings.md
# 预期：4 条，都有"实际拿到"
```

### 第 2 步：统计"空转会议"

```bash
cat > meeting_check.py <<'PY'
import re

rows = [l for l in open('meetings.md', encoding='utf-8') if l.startswith('| 12')]
empty = []
for l in rows:
    c = [x.strip() for x in l.strip().strip('|').split('|')]
    if not c[3] or c[3] in ('-', '无'):
        empty.append(c[1])
print(f'会议 {len(rows)} 场，未拿到结论 {len(empty)} 场 {empty}')
print('规则：同一类会议连续两次拿不到结论 → 改议程或直接取消')
PY
python3 meeting_check.py
# 预期：0 场为空则合格，否则点名
```

### 第 3 步：一天收尾三问

| 问 | 落点 |
| --- | --- |
| 今天交付块留下了哪条结论？ | 评审意见/风险清单 |
| 今天人这块留下了什么约定？ | 一对一记录 |
| 今天对外留下了什么口径？ | 节点表/纪要 |

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 一对一变成汇报进度 | 议程只问任务 | 有没有聊状态与困难 |
| 站会全是流水账 | 没人报阻塞 | `blocked.md` 有没有新增 |
| 跨部门吵完各干各的 | 结论没落到人 | 会议台账"责任人"列 |
| 整天救火方案没人看 | 时间全给交付 | `audit.py` 的救火占比 |
| 评审开完没人改 | 缺拍板人 | 结论是否有"通过/退回" |
| 阻塞挂一周没人推 | 无归属无升级 | `blocked.py` 的 age |
| 人走了才想起谈 | "人"块长期为 0 | 按天统计 |

## 六、五个坑

1. **把自己当最能写代码的人**
   现象：组里长不出人，关键处都等你。
   怎么避免：每天固定评审/辅导块，自己只啃关键难点。

2. **认为会议都浪费时间**
   现象：该对齐的没对齐，返工更贵。
   怎么避免：每场会先写"要拿到什么"。

3. **只盯进度不看人**
   现象：人走了交付塌。
   怎么避免：一对一固定聊状态与困难。

4. **阻塞只口头提**
   现象：一周后还在念同一条。
   怎么避免：账本结构化 + 5 天升级。

5. **以为两头都能抓满**
   现象：两边都做浅。
   怎么避免：按当前风险取舍，另一头明确延后。

## 七、本章要点与练习

**要点**

- 一天三块：交付、人、外部沟通，看留下什么而不是开多少会；
- 四类会议各有唯一结论，混开就答不清；
- 阻塞要结构化记录，超期就升级；
- 交付与人是取舍，依据是当前风险；
- 每周用脚本复核三块占比，偏差就调整。

**练习**

1. 用 `week.csv` 记满你真实的一周，跑 `audit.py`。
2. 用 `readout.py` 得到 1–3 条动作，本周就执行。
3. 用 `blocked.md` 建你自己的阻塞账本，跑 `blocked.py` 找该升级的。
4. 用 `standup.md` 的三句改造下一次站会。
5. 用 `meetings.md` 记一周会议，跑 `meeting_check.py` 找空转会议。
