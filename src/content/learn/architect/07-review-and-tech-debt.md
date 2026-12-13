---
title: 第 7 章 · 架构评审与技术债（手把手）
module: 进阶篇
summary: 评审要收哪些输入、产出什么结论，技术债如何按返工工时、故障次数、发布耗时量化并按利息排序偿还。本章用一份评审输入清单 + 一个技术债量化脚本，把"感觉欠了很多债"变成一张能排期的表。
minutes: 185
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要装软件**：Python 3 做债务量化与排序，其余是文档。



### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一个待评审方案 | 真实 |
| 近三个月故障记录 | 量化债务 |

```bash
python3 -V; mkdir -p ~/cn-lab/ar07 && cd ~/cn-lab/ar07
```


### 装法与发行版差异（Python 3 与 pip）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Python 3 | `yum install -y python3` | `dnf install -y python3` | 自带 | 自带 |
| 装 pip | `yum install -y python3-pip` | `dnf install -y python3-pip` | `apt install -y python3-pip` | `apt install -y python3-pip` |
| 建虚拟环境 | `python3 -m venv .venv` | 同左 | 先 `apt install -y python3-venv`，再 `python3 -m venv .venv` | 同 Ubuntu |
| 换国内源 | `pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 `python3` 是 3.6，`match`、`str.removeprefix` 等 3.9+ 语法不可用，要更高版本得装 SCL 或源码编译；Ubuntu 22.04 是 3.10、Debian 12 是 3.11，本章脚本都能直接跑。CentOS 7 源已进 vault，`yum` 报 `Cannot find a valid baseurl` 时把 `mirrorlist` 换成 `baseurl=https://vault.centos.org/7.9.2009/os/$basearch/`。

## 一、先弄懂：评审不是"挑毛病"

### 评审的三类输入

| 输入 | 谁提供 | 没有会怎样 |
| --- | --- | --- |
| 业务目标与量级 | 业务/PM | 方案无法判断是否够用 |
| 非功能要求（性能/可用/安全） | 相关方 | 上线后才发现不够 |
| 约束（团队/预算/时间） | 负责人 | 评审变成纸上谈兵 |

### 评审的四种结论

| 结论 | 含义 |
| --- | --- |
| 接受 | 可执行 |
| 有条件接受 | 补齐某几项后可执行 |
| 修改后再审 | 关键问题未解决 |
| 拒绝 | 方向错误/成本过高 |

### 技术债的本质

```text
技术债 = 为了短期速度做的妥协，未来要付利息
利息 = 每次改动多花的工时 + 故障 + 发布变慢
不是所有债都要还：只还"利息高"的那些
```

## 二、动手 A：开一场有产出的评审

### 第 1 步：评审输入清单（会前收齐）

```bash
cat > review_input.md <<'MD'
# 架构评审输入清单
- [ ] 业务目标与一年量级（用户/QPS/数据量）
- [ ] 非功能要求：P95 目标、可用性目标、合规要求
- [ ] 现状与瓶颈（有数据：慢在哪、错在哪）
- [ ] 候选方案 ≥2 个（含"什么都不做"）
- [ ] 每个方案的成本与风险
- [ ] 团队能力与人数
- [ ] 迁移/回滚方案
- [ ] 不做的部分与理由
MD
cat review_input.md
# 预期：八项
```

| 缺哪项 | 评审会变成 |
| --- | --- |
| 量级 | 讨论"够不够用"没依据 |
| 非功能 | 上线才发现 |
| 候选方案 | 只能评一个，无法比较 |
| 回滚 | 出事无退路 |

### 第 2 步：固定四问（每个方案都问）

| 问 | 关心什么 |
| --- | --- |
| 数据一致性怎么保证？ | 正确性 |
| 出问题怎么回滚？ | 可逆性 |
| 容量上限是多少？ | 天花板 |
| 谁来运维？ | 可持续性 |

```bash
cat > four_questions.py <<'PY'
schemes = [
    {'name': '方案A 单体+读写分离', 'consistency': 5, 'rollback': 5, 'capacity': 3, 'ops': 5},
    {'name': '方案B 拆三个服务', 'consistency': 3, 'rollback': 3, 'capacity': 5, 'ops': 2},
]
for s in schemes:
    total = sum(s[k] for k in ('consistency', 'rollback', 'capacity', 'ops'))
    weak = [k for k in ('consistency', 'rollback', 'capacity', 'ops') if s[k] <= 2]
    print(f"{s['name']:<20}总分 {total}/20  短板: {weak or '无'}")
print('\n结论：总分相近时，看短板能否接受 —— 短板往往就是上线后的事故来源')
PY
python3 four_questions.py
# 预期：方案 B 短板在运维
```

### 第 3 步：结论要写成"有条件接受"

```bash
cat > decision.md <<'MD'
# 评审结论：有条件接受（方案B）
## 条件（必须满足才可上线）
1 补齐跨服务数据一致性方案（outbox + 对账）
2 提供一键回滚（版本 + 数据回滚脚本）
3 指定 1 名同学负责 MQ 运维（培训 + 值班）
4 压测到峰值 1.5 倍并给出拐点数据
## 未满足的后果
以上任一未完成 → 退回"修改后再审"
## 跟踪
owner：水野亚美；复查时间：12-20
MD
cat decision.md
# 预期：四条条件 + 后果 + 跟踪
```

## 三、动手 B：量化技术债

### 第 1 步：三个可量化维度

| 维度 | 怎么量 | 单位 |
| --- | --- | --- |
| 返工工时 | 每次改动额外花的时间 | 人天/月 |
| 故障成本 | 因债务导致的故障次数×时长 | 分钟/月 |
| 发布耗时 | 发布前后额外操作与等待 | 分钟/次 |

```bash
cat > debt.py <<'PY'
debts = [
    {'name': '订单服务无单元测试',
     'rework_days': 3, 'incidents': 2, 'downtime_min': 40, 'release_extra_min': 10, 'fix_days': 8},
    {'name': '配置硬编码在代码里',
     'rework_days': 1, 'incidents': 1, 'downtime_min': 15, 'release_extra_min': 25, 'fix_days': 3},
    {'name': '日志格式混乱无法检索',
     'rework_days': 2, 'incidents': 0, 'downtime_min': 0, 'release_extra_min': 0, 'fix_days': 4},
    {'name': '老版本框架无法升级依赖',
     'rework_days': 4, 'incidents': 1, 'downtime_min': 30, 'release_extra_min': 5, 'fix_days': 20},
]

HOUR_RATE = 300     # 元/人时（团队成本粗算）
REL_PER_MONTH = 8   # 每月发布次数

def monthly_interest(d):
    labor = (d['rework_days'] * 8 + d['release_extra_min'] / 60 * REL_PER_MONTH) * HOUR_RATE
    outage = d['downtime_min'] * 60 * HOUR_RATE / 60   # 粗算：停机分钟折人时
    return round(labor + outage)

print(f"{'债务':<22}{'月利息(元)':>12}{'修复(人天)':>10}{'回本(月)':>9}")
rows = []
for d in debts:
    m = monthly_interest(d)
    payback = d['fix_days'] * 8 * HOUR_RATE / m if m else 999
    rows.append((d['name'], m, d['fix_days'], payback))

rows.sort(key=lambda r: r[3])
for name, m, fix, pb in rows:
    print(f'{name:<22}{m:>12}{fix:>10}{pb:>9.1f}')
print('\n排序原则：按"回本月数"升序 —— 先还算得快的')
PY
python3 debt.py
# 预期：配置硬编码最先回本
```

| 维度 | 数据从哪来 |
| --- | --- |
| 返工工时 | 需求工时与同类需求的差值 |
| 故障 | 故障记录（次数、时长） |
| 发布耗时 | 发布 checklist 与耗时记录 |

### 第 2 步：只还"高息债"

```bash
cat > plan.md <<'MD'
# 本季度还债计划（只列回本 ≤6 个月的）
| 债务 | 修复 | 回本 | 排期 | 收益说明 |
| 配置硬编码 | 3 人天 | 1.2 月 | 迭代 1 | 发布少 25 分钟/次 |
| 订单无测试 | 8 人天 | 2.5 月 | 迭代 2 | 故障减半 |
| 日志混乱 | 4 人天 | 4.8 月 | 迭代 3 | 排障提速 |
| 框架升级 | 20 人天 | 20 月 | 暂不做 | 收益太低，等下次大改 |
MD
cat plan.md
# 预期：明确"暂不做"及理由
```

### 第 3 步：给债设"止损线"

| 债 | 止损线（超过就必还） |
| --- | --- |
| 无测试 | 关键路径故障 ≥2 次/季 |
| 硬编码配置 | 配置类事故 ≥1 次/季 |
| 老框架 | 出现无法修复的安全漏洞 |

## 四、动手 C：把债和评审连起来

### 第 1 步：新方案必须回答"会不会新增债"

```bash
cat > new_debt.md <<'MD'
# 新方案的新增债务评估
| 问题 | 回答 |
| 这套方案哪里是临时妥协？ | 消息无重试队列，先手工补偿 |
| 临时妥协的利息是什么？ | 每周约 2 小时人工核对 |
| 什么时候还？ | 量级翻倍前（预计 6 个月） |
| 谁来还？ | 订单组，写入季度计划 |
MD
cat new_debt.md
# 预期：四问，避免"临时"变永久
```

### 第 2 步：评审记录要可检索

```bash
mkdir -p reviews
cat > reviews/2026-12-13-order-async.md <<'MD'
# 评审记录 2026-12-13 下单异步化
- 参与：水野亚美（架构）、火野丽（运维）、木野真琴（PM）
- 结论：有条件接受
- 条件：4 条（见 decision.md）
- 新增债务：消息无重试队列（利息 2h/周，6 个月内还）
- 待办：压测到 1.5 倍峰值（owner 火野丽，12-20）
MD
ls reviews/
# 预期：一份可检索的记录
```

### 第 3 步：评审自检

```bash
cat > check.md <<'MD'
- [ ] 会前收齐 8 项输入
- [ ] 至少 2 个候选方案（含"不做"）
- [ ] 固定四问每个方案都答了
- [ ] 结论是四类之一，且有条件与跟踪
- [ ] 评估了新增债务与利息
- [ ] 记录进 reviews/ 可检索
MD
cat check.md
# 预期：六项
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 评审开完没结论 | 缺输入/无固定四问 | `review_input.md` |
| 上线后才发现容量不够 | 没问上限 | 四问第 3 条 |
| 技术债永远排不上期 | 没量化利息 | `debt.py` |
| 还了一堆低息债 | 按"感觉"排 | 回本月数 |
| 临时方案变永久 | 没写何时还 | `new_debt.md` |

## 六、五个坑

1. **评审只说"我觉得不行"**
   现象：无法推进。
   怎么避免：按四问给具体短板。

2. **只评一个方案**
   现象：无法比较。
   怎么避免：至少两个 + 不做。

3. **技术债靠感觉**
   现象：永远排不上。
   怎么避免：回本月数。

4. **所有债都想还**
   现象：业务被拖住。
   怎么避免：只还高息。

5. **新方案不评估新增债**
   现象：越还越多。
   怎么避免：四问 + 写还款时间。

## 七、本章要点与练习

**要点**

- 评审输入八项，缺量级和非功能就没法评；
- 固定四问：一致性、回滚、容量、运维；
- 结论要"有条件接受"并跟踪；
- 技术债按回本月数排序，只还高息；
- 新方案要评估新增债务与还款时间。

**练习**

1. 用 `review_input.md` 为你下一个方案收齐输入。
2. 用 `four_questions.py` 给两个方案打分找短板。
3. 用 `debt.py` 量化你团队的 4 笔技术债。
4. 用 `plan.md` 排出本季度还债计划，含"暂不做"。
5. 用 `new_debt.md` 评估你正在做的新方案。
