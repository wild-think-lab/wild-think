---
title: 第 3 章 · 目标拆解与排期（手把手）
module: 入门篇
summary: 讲清 OKR 怎么落到具体任务，估时为什么总是偏乐观，风险缓冲留多少，以及排期表要给谁看、看什么。本章用一个拆解表 + 一个三点估算脚本 + 一个按人排布的无冲突排期器，把"下周上线"变成一张能被人执行也能被人检查的表。
minutes: 195
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要装软件**：Python 3 标准库，**不用 Docker**，排期表和甘特条都在终端里画出来。



### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一个季度目标 | OKR 或业务目标 |
| 团队人数与可用工时 | 含请假 |
| 一个终端 | 跑脚本 |

```bash
python3 -V
mkdir -p ~/cn-lab/tl03 && cd ~/cn-lab/tl03
```


### 装法与发行版差异（Python 3 与 pip）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Python 3 | `yum install -y python3` | `dnf install -y python3` | 自带 | 自带 |
| 装 pip | `yum install -y python3-pip` | `dnf install -y python3-pip` | `apt install -y python3-pip` | `apt install -y python3-pip` |
| 建虚拟环境 | `python3 -m venv .venv` | 同左 | 先 `apt install -y python3-venv`，再 `python3 -m venv .venv` | 同 Ubuntu |
| 换国内源 | `pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 `python3` 是 3.6，`match`、`str.removeprefix` 等 3.9+ 语法不可用，要更高版本得装 SCL 或源码编译；Ubuntu 22.04 是 3.10、Debian 12 是 3.11，本章脚本都能直接跑。CentOS 7 源已进 vault，`yum` 报 `Cannot find a valid baseurl` 时把 `mirrorlist` 换成 `baseurl=https://vault.centos.org/7.9.2009/os/$basearch/`。

## 一、先弄懂：目标→任务→排期是三件事

### 三层各回答一个问题

| 层 | 回答 | 写错的样子 |
| --- | --- | --- |
| 目标（O） | 要改变什么、怎么衡量 | "提升系统能力"（不可测） |
| 关键结果（KR） | 用什么数字证明达成 | "完成 3 个需求"（是动作不是结果） |
| 任务 | 谁在什么时候做完什么 | "优化一下"（无验收） |

### 估时为什么总偏乐观

```text
人估时只算"顺利路径"：
写代码 8h（忘了联调、测试、评审、返工、等依赖）
经验系数一般是 1.5–2.5 倍
所以要：三点估算 + 历史系数 + 显式缓冲
```

### 缓冲不是"偷偷加时间"

| 做法 | 结果 |
| --- | --- |
| 每项偷偷乘 1.5 | 学生综合征，照样拖到最后 |
| 集中放一块缓冲 | 可管理、可观察、可消耗 |

## 二、动手 A：把目标拆到能派活

### 第 1 步：写一个可测的目标

```bash
cat > okr.md <<'MD'
# Q1 目标
## O：让下单链路在大促期间稳住
- KR1 下单接口 P95 从 800ms 降到 300ms
- KR2 峰值承载从 1200 QPS 提升到 3000 QPS
- KR3 下单相关 P1 故障 0 次
## 不做什么
- 不做多机房（本季度不解决跨城容灾）
MD
cat okr.md
# 预期：3 条 KR 都是数字
```

| 检查 | 通过标准 |
| --- | --- |
| KR 有数字 | 是 |
| KR 是结果不是动作 | 是 |
| 写了"不做什么" | 是 |

### 第 2 步：拆成任务并写验收

```bash
cat > tasks.csv <<'CSV'
id,task,owner,optimistic,likely,pessimistic,deps,accept
T1,慢查询清单与索引方案,水野亚美,4,6,12,,"给出 TOP10 慢 SQL 与索引 DDL"
T2,索引上线与回归,水野亚美,2,3,6,T1,"P95 下降可测，回归全绿"
T3,热点商品本地缓存,火野丽,6,10,20,T2,"命中率 ≥80%，一致性有失效策略"
T4,下单接口异步化改造,木野真琴,10,16,30,T2,"同步链路耗时 ≤120ms"
T5,压测脚本与拐点测试,爱野美奈子,4,6,10,T3;T4,"给出 3000 QPS 下 P95 与拐点"
CSV
cat tasks.csv
# 预期：5 条，都有 accept
```

### 第 3 步：用三点估算算期望工期

```bash
cat > estimate.py <<'PY'
import csv

rows = list(csv.DictReader(open('tasks.csv')))
print(f"{'ID':<4}{'任务':<22}{'乐观':>5}{'可能':>5}{'悲观':>5}{'期望':>6}{'σ':>6}")
total, var = 0.0, 0.0
for r in rows:
    o, m, p = int(r['optimistic']), int(r['likely']), int(r['pessimistic'])
    e = (o + 4 * m + p) / 6          # PERT 期望
    sd = (p - o) / 6                 # 标准差
    total += e
    var += sd ** 2
    print(f"{r['id']:<4}{r['task']:<22}{o:>5}{m:>5}{p:>5}{e:>6.1f}{sd:>6.1f}")

sigma = var ** 0.5
print(f'\n关键路径合计期望 {total:.1f}h（σ={sigma:.1f}）')
for z, name in ((0, '50%'), (1, '84%'), (1.28, '90%'), (1.645, '95%')):
    print(f'  {name} 把握需要 {total + z * sigma:.1f}h')
PY
python3 estimate.py
# 预期：期望明显高于"可能"列之和，95% 把握更大
```

| 列 | 含义 |
| --- | --- |
| 期望 | PERT 加权，比"可能"更保守 |
| σ | 不确定性大小 |
| 95% 把握 | 对外承诺该用这个数 |

## 三、动手 B：排期与缓冲

### 第 1 步：算团队真实可用工时

```bash
cat > capacity.py <<'PY'
members = [
    # 名字, 每周在岗天, 每天有效工时, 本季度可用周
    ('水野亚美', 5, 6, 10),
    ('火野丽', 5, 5.5, 9),      # 有 1 周培训
    ('木野真琴', 4, 6, 10),     # 每周 1 天支持值班
    ('爱野美奈子', 5, 6, 8),    # 有 2 周请假
]
total = 0
for n, d, h, w in members:
    cap = d * h * w
    total += cap
    print(f'{n:<10}每周 {d}天×{h}h×{w}周 = {cap:.0f}h')
print(f'\n团队总可用 {total:.0f}h')
print('提醒：再扣 15% 会议与支持，才是能排给项目的工时')
print(f'可排项目工时约 {total*0.85:.0f}h')
PY
python3 capacity.py
# 预期：给出总可用与可排工时
```

### 第 2 步：缓冲怎么放

| 缓冲类型 | 放哪 | 比例 |
| --- | --- | --- |
| 项目缓冲 | 整条关键路径末尾 | 15–25% |
| 单任务缓冲 | 不单独放 | 0 |
| 资源缓冲 | 关键人请假前 | 留 2 天 |

```bash
cat > buffer.py <<'PY'
critical_path_h = 60          # 关键路径期望工时
team_cap_h = 180              # 可排项目工时
ratio = 0.20

buf = critical_path_h * ratio
print(f'关键路径 {critical_path_h}h，项目缓冲 {buf:.0f}h（{ratio:.0%}）')
print(f'承诺给外部：{critical_path_h + buf:.0f}h')
print(f'团队余量：{team_cap_h - critical_path_h - buf:.0f}h（用于插入需求/救火）')
if team_cap_h - critical_path_h - buf < team_cap_h * 0.15:
    print('警告：余量不足 15%，任何插入需求都会导致延期 —— 要么砍范围要么加人')
PY
python3 buffer.py
# 预期：给出承诺值与余量，可能触发警告
```

### 第 3 步：按人排布，避免一个人并行三件

```bash
cat > schedule.py <<'PY'
# 简化的按人串行排期：每人同一时间只做一件事
tasks = [
    # id, 任务, owner, 工期(天), 依赖
    ('T1', '慢查询与索引方案', '水野亚美', 2, []),
    ('T2', '索引上线回归', '水野亚美', 1, ['T1']),
    ('T3', '热点缓存', '火野丽', 3, ['T2']),
    ('T4', '下单异步化', '木野真琴', 4, ['T2']),
    ('T5', '压测与拐点', '爱野美奈子', 2, ['T3', 'T4']),
]
DAY0 = 1
free = {}          # 人 → 最早可开工天
end = {}           # 任务 → 完成天
start = {}

for tid, name, owner, dur, deps in tasks:   # 已按依赖顺序排列
    ready = max([end[d] for d in deps], default=DAY0 - 1)
    s = max(ready + 1, free.get(owner, DAY0))
    e = s + dur - 1
    start[tid], end[tid] = s, e
    free[owner] = e + 1

print(f"{'ID':<4}{'任务':<18}{'负责人':<10}{'起':>3}{'止':>4}  甘特")
for tid, name, owner, dur, deps in tasks:
    bar = ' ' * (start[tid] - 1) + '█' * dur
    print(f'{tid:<4}{name:<18}{owner:<10}{start[tid]:>3}{end[tid]:>4}  {bar}')

last = max(end.values())
print(f'\n全部完成：第 {last} 个工作日（未含缓冲）')
print(f'加 20% 缓冲 → 约第 {round(last*1.2)} 个工作日')
print('检查：同一人的条是否重叠 → 上面已保证不重叠')
PY
python3 schedule.py
# 预期：同一负责人不重叠，给出完成日
```

## 四、动手 C：排期表要给谁看

### 第 1 步：三种读者三张表

| 读者 | 关心 | 给什么 |
| --- | --- | --- |
| 团队 | 我今天做什么、卡在哪 | 任务 + 依赖 + 验收 |
| 上级/业务 | 什么时候能看到什么 | 里程碑 + 风险 |
| 外部依赖方 | 什么时候要你们配合 | 接口时间点 |

```bash
cat > views.py <<'PY'
milestones = [
    ('M1', 3, '慢查询治理完成，P95 首次下降'),
    ('M2', 6, '缓存与异步改造上线灰度 10%'),
    ('M3', 9, '全量 + 3000 QPS 压测通过'),
]
risks = [
    ('T4 异步化改造', '高', '依赖消息中间件稳定性', '灰度 + 可一键切回同步'),
    ('T5 压测环境', '中', '压测机数量不足', '提前申请或降级为分段压测'),
]
print('== 给上级：里程碑 ==')
for m, d, desc in milestones:
    print(f'{m} 第 {d} 工作日  {desc}')
print('\n== 给上级：风险 ==')
for name, lvl, desc, plan in risks:
    print(f'[{lvl}] {name}：{desc} → {plan}')
print('\n== 给依赖方：需要配合的时间点 ==')
print('第 2 工作日前：DBA 给索引变更窗口')
print('第 5 工作日前：消息中间件团队确认集群容量')
PY
python3 views.py
# 预期：三块内容齐全
```

### 第 2 步：排期变更要留痕

```bash
cat > changes.md <<'MD'
| 日期 | 变更 | 原因 | 影响 | 谁批准 |
| 12-09 | M2 从第 5 天推到第 6 天 | 缓存失效策略返工 | M3 不变 | 水野亚美 |
| 12-10 | 追加需求：导出口径调整 | 业务临时要求 | M3 推 1 天 | 木野真琴 |
MD
cat changes.md
# 预期：2 条，都有原因与批准人
```

| 规则 | 说明 |
| --- | --- |
| 追加需求必须换范围或换时间 | 不能白加 |
| 每次变更写影响 | 谁被推后 |
| 变更要有人批准 | 避免口头加塞 |

### 第 3 步：排期自检

```bash
cat > check.md <<'MD'
- [ ] KR 都有数字，且写了"不做什么"
- [ ] 每个任务有负责人、验收标准、依赖
- [ ] 用三点估算，对外承诺取 95% 把握值
- [ ] 项目缓冲 15–25%，集中在末尾
- [ ] 团队余量 ≥15%
- [ ] 同一人不并行超过 1 件关键任务
- [ ] 里程碑与风险单独给上级
- [ ] 变更留痕（原因/影响/批准）
MD
cat check.md
# 预期：八项
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 每次都延期 | 用"可能"值承诺 | `estimate.py` 的 95% 值 |
| 排期表没人看 | 只给了任务没给验收 | 任务表 accept 列 |
| 一个人同时在推三件 | 没做按人串行 | `schedule.py` 甘特重叠 |
| 插入需求就崩 | 余量不足 | `buffer.py` 警告 |
| 上级总问"到底什么时候" | 没有里程碑视图 | `views.py` 第一块 |
| 延期了说不清为什么 | 变更没留痕 | `changes.md` |

## 六、五个坑

1. **KR 写成任务清单**
   现象：做完一堆事但没变化。
   怎么避免：KR 必须是数字结果。

2. **按最乐观估时承诺**
   现象：每周都在补上周的洞。
   怎么避免：PERT + 95% 值。

3. **每项偷偷加 1.5 倍**
   现象：照样拖，还说不清。
   怎么避免：集中项目缓冲。

4. **不管人是否已满**
   现象：关键人被三件事拉扯。
   怎么避免：按人串行排。

5. **追加需求不换范围**
   现象：时间不变范围变大，必然崩。
   怎么避免：换范围或换时间，并留痕。

## 七、本章要点与练习

**要点**

- 目标、KR、任务是三层，KR 必须有数字；
- 估时用三点估算，对外承诺取 95% 把握；
- 缓冲集中在项目末尾 15–25%，团队余量留 15%；
- 排期按人串行，避免一人并行多件；
- 三种读者三张表，变更必须留痕。

**练习**

1. 用 `okr.md` 给你季度目标写 3 条数字 KR。
2. 用 `tasks.csv` 拆 5 个任务，跑 `estimate.py` 拿 95% 值。
3. 用 `capacity.py` 算团队可排工时，用 `buffer.py` 定缓冲。
4. 用 `schedule.py` 排出不冲突的甘特，检查重叠。
5. 用 `views.py` 生成给上级的里程碑与风险清单。
