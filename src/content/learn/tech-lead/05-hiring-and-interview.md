---
title: 第 5 章 · 招聘与面试（手把手）
module: 熟练篇
summary: 讲清 JD 怎么写才招得到人、结构化面试问什么、评分卡怎么用才不靠感觉、面试官之间怎么校准。本章用一份岗位画像 + 一套结构化题库 + 一个加权评分脚本 + 一次两人打分一致性校准，把"聊得挺不错"变成可比较的分数。
minutes: 200
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要装软件**：Python 3 标准库做评分与一致性计算，**不用 Docker**。



### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一个在招岗位 | 真实 JD |
| 2 位面试官 | 做校准用 |
| 一个终端 | 跑脚本 |

```bash
python3 -V
mkdir -p ~/cn-lab/tl05 && cd ~/cn-lab/tl05
```


### 装法与发行版差异（Python 3 与 pip）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Python 3 | `yum install -y python3` | `dnf install -y python3` | 自带 | 自带 |
| 装 pip | `yum install -y python3-pip` | `dnf install -y python3-pip` | `apt install -y python3-pip` | `apt install -y python3-pip` |
| 建虚拟环境 | `python3 -m venv .venv` | 同左 | 先 `apt install -y python3-venv`，再 `python3 -m venv .venv` | 同 Ubuntu |
| 换国内源 | `pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 `python3` 是 3.6，`match`、`str.removeprefix` 等 3.9+ 语法不可用，要更高版本得装 SCL 或源码编译；Ubuntu 22.04 是 3.10、Debian 12 是 3.11，本章脚本都能直接跑。CentOS 7 源已进 vault，`yum` 报 `Cannot find a valid baseurl` 时把 `mirrorlist` 换成 `baseurl=https://vault.centos.org/7.9.2009/os/$basearch/`。

## 一、先弄懂：面试要减少两件随机性

### 两种随机性

| 随机性 | 表现 | 后果 |
| --- | --- | --- |
| 题目随机 | 每人问的不同 | 无法横向比较 |
| 标准随机 | 各人凭感觉打分 | 招进来的人与团队标准不符 |

### 结构化面试三件套

```text
1 岗位画像：这个岗位前 6 个月必须做成什么（不是技能清单）
2 固定题库：每个维度 2–3 个行为题，所有人问同一套
3 评分卡：每维度 1–5 分，附行为锚点，打分必须举证
```

### 行为题 vs 假设题

| 类型 | 例 | 价值 |
| --- | --- | --- |
| 行为题（过去） | 讲一次你排查过最久的生产故障 | 高（可追问细节） |
| 假设题（未来） | 如果流量涨十倍你怎么办 | 中（易背答案） |

## 二、动手 A：写岗位画像与题库

### 第 1 步：画像写"要解决什么问题"

```bash
cat > profile.md <<'MD'
# 岗位画像：SRE（中级）
## 前 6 个月必须做成
1 把核心 5 个服务的告警从"天天响"降到"每周 ≤2 次有效告警"
2 完成一次真实故障演练，MTTR 从 40 分钟降到 15 分钟
3 接手值班，能独立处理 P2 及以下
## 必须具备
- 能用 Linux 命令行定位 CPU/内存/IO/网络问题（要举例，不要"熟悉"）
- 能读懂并改写 shell 或 Python 脚本做自动化
- 能说清一次自己主导的故障处理全过程
## 加分不必须
- Kubernetes 生产运维经验
- 可观测性体系搭建
MD
cat profile.md
# 预期：三块，且"必须"都可被面试验证
```

| 写错 | 改法 |
| --- | --- |
| 熟悉 Linux | 能定位 CPU/内存/IO/网络问题并举例 |
| 有责任心 | 讲一次你主动兜住的线上问题 |
| 3 年以上经验 | 年限不作为判据，能力作为判据 |

### 第 2 步：固定题库（每人同一套）

```bash
cat > questions.md <<'MD'
# 结构化题库（SRE 中级）
## D1 排障能力（权重 35%）
Q1 讲一次你排查最久的生产问题：现象、你的假设顺序、最后根因、怎么验证。
Q2 一台机器 load 很高但 CPU 不高，你怎么查？说出你会看的 5 个命令与判断依据。
## D2 自动化能力（权重 25%）
Q3 讲一次你写脚本替代人工的经过：为什么写、怎么防误操作、上线后省了多少时间。
## D3 稳定性意识（权重 25%）
Q4 你做过的变更里，哪次最危险？回滚方案是什么？实际用过吗？
## D4 协作与表达（权重 15%）
Q5 讲一次你和开发就"是不是 bug"争执的过程，最后怎么定论。
MD
cat questions.md
# 预期：5 题覆盖 4 维度，权重合计 100%
```

### 第 3 步：每题配"好答案的信号"

```bash
cat > signals.md <<'MD'
# 评分锚点（以 D1 为例）
## 5 分
- 假设有顺序（先看什么再看什么），不是乱试
- 能说出验证手段与否定依据（"排除了 X 因为 Y"）
- 有事后改进动作
## 3 分
- 能定位到根因，但过程靠试
- 改进动作模糊
## 1 分
- 说不清根因，或把"重启好了"当结论
MD
cat signals.md
# 预期：三档都有可观察信号
```

## 三、动手 B：评分卡与加权

### 第 1 步：三位候选人同一套打分

```bash
cat > scores.csv <<'CSV'
candidate,interviewer,d1,d2,d3,d4,note
甲,水野亚美,4,4,3,4,排障有假设顺序；变更回滚只演练过没实战
甲,火野丽,5,3,3,4,追问细节扎实；脚本部分偏简单
乙,水野亚美,3,5,4,3,自动化很强；排障靠试
乙,火野丽,3,4,4,3,同上
丙,水野亚美,2,3,2,5,表达好但排障与稳定性弱
丙,火野丽,2,2,3,5,稳定性判断偏乐观
CSV
cat scores.csv
# 预期：3 人 × 2 面试官
```

### 第 2 步：加权算总分并排序

```bash
cat > rank.py <<'PY'
import csv, collections

W = {'d1': 0.35, 'd2': 0.25, 'd3': 0.25, 'd4': 0.15}
rows = list(csv.DictReader(open('scores.csv')))
agg = collections.defaultdict(list)
for r in rows:
    agg[r['candidate']].append(r)

res = []
for cand, rs in agg.items():
    n = len(rs)
    avg = {k: sum(int(r[k]) for r in rs) / n for k in W}
    total = sum(avg[k] * W[k] for k in W)
    hard = [k for k in W if avg[k] < 3]      # 任一维度 <3 视为硬伤
    res.append((cand, total, avg, hard))

res.sort(key=lambda x: -x[1])
for cand, total, avg, hard in res:
    detail = '  '.join(f'{k.upper()} {avg[k]:.1f}' for k in W)
    if hard:
        verdict = '不通过（硬伤 ' + ','.join(k.upper() for k in hard) + '）'
    else:
        verdict = '通过' if total >= 3.5 else '待定'
    print(f'{cand}  加权 {total:.2f}  {detail}  → {verdict}')

print('\n规则：总分 ≥3.5 且无维度 <3 → 通过；总分低但无硬伤 → 待定，可补一轮专项')
PY
python3 rank.py
# 预期：甲最高；丙因 D1/D2/D3 硬伤不通过
```

| 规则 | 为什么 |
| --- | --- |
| 加权而非简单平均 | 维度重要性不同 |
| 任一维度 <3 一票否决 | 短板会在生产上出事 |
| 总分只做排序 | 最终仍要举证 |

### 第 3 步：面试官一致性校准

```bash
cat > kappa.py <<'PY'
import csv, collections, itertools

rows = list(csv.DictReader(open('scores.csv')))
by = collections.defaultdict(dict)
for r in rows:
    by[r['candidate']][r['interviewer']] = r

def band(x):                 # 把 1-5 压成低/中/高三档再看是否一致
    x = int(x)
    return '低' if x <= 2 else ('中' if x == 3 else '高')

people = sorted({r['interviewer'] for r in rows})
for a, b in itertools.combinations(people, 2):
    pairs = [(d[a][k], d[b][k]) for d in by.values() if a in d and b in d for k in ('d1', 'd2', 'd3', 'd4')]
    if not pairs:
        continue
    agree = sum(1 for x, y in pairs if band(x) == band(y)) / len(pairs)
    print(f'{a} vs {b}: 档位一致率 {agree:.0%}（{len(pairs)} 个打分对）')
    if agree < 0.6:
        print('  → 低于 60%：开会各自解释最分歧的 2 个打分，统一锚点再面下一批')
PY
python3 kappa.py
# 预期：给出两人一致率与是否需校准
```

> 一致率低不是谁不专业，是锚点没对齐。校准会只做一件事：拿分歧最大的两个打分，各自说证据。

## 四、动手 C：面试流程与决策

### 第 1 步：谁问哪一块

| 轮次 | 谁 | 问什么 | 时长 |
| --- | --- | --- | --- |
| 1 | TL | 画像对齐 + D1 排障 | 45 分钟 |
| 2 | 资深工程师 | D2 自动化 + D3 变更 | 45 分钟 |
| 3 | 跨组 | D4 协作 | 30 分钟 |

```bash
cat > flow.py <<'PY'
rounds = [
    (1, 'TL', ['D1'], 45),
    (2, '资深工程师', ['D2', 'D3'], 45),
    (3, '跨组同学', ['D4'], 30),
]
cover = []
for r, who, dims, mins in rounds:
    cover += dims
    print(f'第{r}轮 {who:<8}{"+".join(dims):<10}{mins} 分钟')
need = {'D1', 'D2', 'D3', 'D4'}
print('\n覆盖检查：', '全覆盖' if set(cover) >= need else f'缺 {need - set(cover)}')
print('原则：每个维度至少 1 轮有人专职问，避免"谁都问一点"')
PY
python3 flow.py
# 预期：全覆盖
```

### 第 2 步：决策会只谈分歧

```bash
cat > decision.md <<'MD'
# 决策会纪要（候选人甲）
## 共识
- D1 排障：两位都给 4–5，有假设顺序与验证手段
- D4 协作：4，表达清楚
## 分歧
- D2 自动化：水野亚美 4（脚本能防误操作）/ 火野丽 3（场景偏简单）
  - 证据：他讲的脚本有 dry-run 与幂等设计；但只覆盖单机，无并发场景
  - 结论：取 3.5，记为"有基础，需在真实场景成长"
## 结论
通过（加权 3.85），D2 列入入职 90 天成长项
MD
cat decision.md
# 预期：共识/分歧/结论三段
```

### 第 3 步：面试自检

```bash
cat > check.md <<'MD'
- [ ] 画像写的是"前 6 个月做成什么"，不是技能词堆砌
- [ ] 题库固定，所有候选人同一套
- [ ] 每题有 5/3/1 分的行为信号
- [ ] 打分必须附一句证据
- [ ] 任一维度 <3 一票否决
- [ ] 两位面试官档位一致率 ≥60%，否则先校准
- [ ] 决策会只谈分歧，共识不重复
- [ ] 通过者的短板写进入职计划
MD
cat check.md
# 预期：八项
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 招进来的人不合用 | 画像写的是技能不是问题 | `profile.md` 第一块 |
| 两位面试官结论相反 | 锚点未对齐 | `kappa.py` 一致率 |
| 面试像闲聊 | 没固定题库 | `questions.md` |
| 打分集中 3 分 | 缺行为信号 | `signals.md` |
| 总分高但上手很慢 | 短板被平均掉 | `rank.py` 硬伤检查 |
| 决策会开两小时没结论 | 重复讨论共识 | `decision.md` 三段 |

## 六、五个坑

1. **JD 写"熟悉/精通"**
   现象：来的人五花八门。
   怎么避免：写"前 6 个月做成什么"。

2. **每人问的不同**
   现象：无法比较。
   怎么避免：固定题库。

3. **只问假设题**
   现象：背答案的人混进来。
   怎么避免：行为题 + 追问细节。

4. **简单平均**
   现象：关键能力弱也被录。
   怎么避免：加权 + 硬伤否决。

5. **面试官不校准**
   现象：宽严不一，团队标准漂移。
   怎么避免：算一致率，低于 60% 开会。

## 七、本章要点与练习

**要点**

- 画像写"要解决什么问题"，不写技能词；
- 结构化三件套：画像、固定题库、评分卡；
- 行为题优于假设题，追问细节验证；
- 加权 + 任一维度 <3 一票否决；
- 面试官一致率 <60% 先校准锚点。

**练习**

1. 用 `profile.md` 写你手上岗位的画像。
2. 用 `questions.md` 出 5 题覆盖 4 维度，配 `signals.md`。
3. 用 `scores.csv` 模拟 3 位候选人，跑 `rank.py` 看硬伤。
4. 用 `kappa.py` 算你团队两位面试官的一致率。
5. 用 `decision.md` 写一次只谈分歧的决策纪要。
