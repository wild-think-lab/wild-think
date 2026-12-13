---
title: 第 6 章 · 团队问题处理（手把手）
module: 熟练篇
summary: 摆烂先分清不会、不愿还是没条件；冲突、离职、跨部门推不动，按先做什么、说什么、底线在哪走一遍。本章用一棵诊断决策树 + 一个"不会/不愿/没条件"判定脚本 + 一份冲突与离职谈话脚本 + 一个团队健康度打分表，把"这人有问题"拆成能处置的三类原因。
minutes: 195
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要装软件**：Python 3 标准库，**不用 Docker**；所有材料是本地 md + CSV。



### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一个具体的人/事 | 真实但用化名 |
| 近两个月的事实 | 事件与日期 |
| 一个终端 | 跑脚本 |

```bash
python3 -V
mkdir -p ~/cn-lab/tl06 && cd ~/cn-lab/tl06
```


### 装法与发行版差异（Python 3 与 pip）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Python 3 | `yum install -y python3` | `dnf install -y python3` | 自带 | 自带 |
| 装 pip | `yum install -y python3-pip` | `dnf install -y python3-pip` | `apt install -y python3-pip` | `apt install -y python3-pip` |
| 建虚拟环境 | `python3 -m venv .venv` | 同左 | 先 `apt install -y python3-venv`，再 `python3 -m venv .venv` | 同 Ubuntu |
| 换国内源 | `pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 `python3` 是 3.6，`match`、`str.removeprefix` 等 3.9+ 语法不可用，要更高版本得装 SCL 或源码编译；Ubuntu 22.04 是 3.10、Debian 12 是 3.11，本章脚本都能直接跑。CentOS 7 源已进 vault，`yum` 报 `Cannot find a valid baseurl` 时把 `mirrorlist` 换成 `baseurl=https://vault.centos.org/7.9.2009/os/$basearch/`。

## 一、先弄懂：先分类，再动手

### 三类原因，处置完全不同

| 原因 | 表现 | 处置 | 处置错了会怎样 |
| --- | --- | --- | --- |
| 不会 | 想干但做不出来，反复问同一类问题 | 教、配对、拆小 | 越谈越委屈 |
| 不愿 | 会做但不做，优先级总排最后 | 谈动机、定后果 | 越教越没用 |
| 没条件 | 想做但被环境/依赖/权限卡住 | 清障碍、给资源 | 越谈越寒心 |

### 判断顺序

```text
1 他能不能做出来？（能力）
2 他愿不愿意做？（意愿）
3 环境允许不允许？（条件）
不要先问"态度好不好"，那是结论不是原因
```

### 一个硬规则

| 规则 | 说明 |
| --- | --- |
| 先给两次明确机会 | 说清期待与后果，再谈处置 |
| 处置要可预期 | 不能今天忍明天开 |
| 记录在案 | 每次谈话有日期、内容、约定 |

## 二、动手 A：把"摆烂"拆成三类

### 第 1 步：记录事实清单

```bash
cat > facts.csv <<'CSV'
date,person,event,can,will,cond,note
11-04,火野丽,周会需求拆解没做，会上说"没时间",yes,no,yes,当时在救急
11-11,火野丽,同样需求拆解仍未做，说"忘了",yes,no,yes,
11-18,木野真琴,值班告警不会看，问了三次同一问题,no,yes,yes,缺排障训练
11-25,木野真琴,独立处理一次 P2，用对了清单,yes,yes,yes,有进步
12-02,爱野美奈子,接口联调做不了，等前端组件 3 周,no,yes,no,被依赖卡住
12-05,爱野美奈子,组件到位后 1 天完成,yes,yes,yes,条件解除就通了
12-08,水野亚美,方案评审连续两次缺席未请假,yes,no,yes,近两月状态下滑
CSV
cat facts.csv
# 预期：7 条，三类原因都有
```

### 第 2 步：按三类归因并给出动作

```bash
cat > triage.py <<'PY'
import csv, collections

rows = list(csv.DictReader(open('facts.csv')))
ACTION = {
    ('yes', 'no', 'yes'): ('不愿', '谈动机与后果：说清这件事为什么重要、不做会怎样'),
    ('no', 'yes', 'yes'): ('不会', '教 + 配对 + 拆小：给模板、结对做一次、再独立做'),
    ('no', 'yes', 'no'): ('没条件', '清障碍：找依赖方定时点、要权限、加资源'),
    ('yes', 'yes', 'no'): ('没条件', '清障碍：先解依赖再谈表现'),
}

by_person = collections.defaultdict(list)
for r in rows:
    key = (r['can'], r['will'], r['cond'])
    kind, act = ACTION.get(key, ('正常', '保持并给正反馈'))
    by_person[r['person']].append((r['date'], r['event'], kind, act))

for p, items in by_person.items():
    print(f'== {p} ==')
    for d, e, k, a in items:
        print(f'  {d} [{k}] {e}')
        print(f'      → {a}')
    kinds = [k for _, _, k, _ in items]
    main = collections.Counter(kinds).most_common(1)[0][0]
    print(f'  主因：{main}\n')
PY
python3 triage.py
# 预期：火野丽=不愿；木野真琴=不会（后有进步）；爱野美奈子=没条件（后解除）
```

| 归因 | 别做的事 |
| --- | --- |
| 不愿 | 别用"教你"当主要手段 |
| 不会 | 别用绩效威胁当主要手段 |
| 没条件 | 别把环境问题算在个人头上 |

### 第 3 步：区分"一次"和"模式"

```bash
cat > pattern.py <<'PY'
import csv, collections

rows = list(csv.DictReader(open('facts.csv')))
cnt = collections.Counter()
for r in rows:
    if r['can'] == 'yes' and r['will'] == 'no' and r['cond'] == 'yes':
        cnt[r['person']] += 1

for p, n in cnt.items():
    level = '模式（≥2 次）→ 进入正式谈话 + 书面约定' if n >= 2 else '单次 → 先私下提醒'
    print(f'{p}: 不愿类 {n} 次 → {level}')
print('\n规则：单次不上升，两次成模式，模式才谈后果')
PY
python3 pattern.py
# 预期：火野丽 2 次 → 模式
```

## 三、动手 B：冲突与离职怎么谈

### 第 1 步：冲突谈话四步

| 步 | 做什么 | 不要 |
| --- | --- | --- |
| 1 分别听 | 各自讲事实与诉求 | 先站队 |
| 2 对齐事实 | 只保留双方都认的事实 | 争谁对 |
| 3 定规则 | 以后怎么协作（谁先通知、多久响应） | 让一方"多包容" |
| 4 复查 | 两周后看规则是否生效 | 谈完不管 |

```bash
cat > conflict.md <<'MD'
# 冲突谈话记录（水野亚美 / 火野丽）
## 事实（双方认可）
- 12-03 缓存改造上线未通知值班，值班按旧容量处理导致告警风暴
- 12-05 值班同学在群里质疑，双方在群里争论 20 分钟
## 各自诉求
- 水野亚美：变更要走通知，别在群里公开质疑
- 火野丽：变更通知机制不存在，只能靠人喊
## 定规则
1 变更前一天在 #ops 发变更单（模板已给）
2 质疑走私聊或电话，群里只发结论
3 值班遇到无通知变更，先按最坏情况处理再问
## 复查
12-19 复查：变更单覆盖率、群内争论次数
MD
cat conflict.md
# 预期：事实/诉求/规则/复查四段
```

### 第 2 步：离职谈话（留人 vs 放手）

| 情况 | 谈什么 | 别做 |
| --- | --- | --- |
| 可留 | 真实原因、能改什么、多久给答复 | 空口承诺 |
| 不可留 | 交接清单、时间、口碑 | 冷处理 |

```bash
cat > resign.py <<'PY'
CASES = [
    dict(name='甲', reason='成长停滞', fixable='可给独立项目 + 评审机会', keep='可留', act='3 天内给书面方案'),
    dict(name='乙', reason='薪资差距 30%', fixable='预算内最多 10%', keep='难留', act='如实说明，谈交接与推荐'),
    dict(name='丙', reason='和直属上级不合', fixable='可换汇报线', keep='可留', act='评估换线可行性，1 周答复'),
]
for c in CASES:
    print(f"{c['name']}：原因 {c['reason']}｜可改 {c['fixable']}｜判断 {c['keep']}｜动作 {c['act']}")
print('\n原则：能改的当场说清能改到什么程度与时间；改不了就坦诚，别拖')
PY
python3 resign.py
# 预期：三种情况三种动作
```

### 第 3 步：跨部门推不动的三步

| 步 | 动作 |
| --- | --- |
| 1 | 把需求写成"对方能得到什么" |
| 2 | 给对方一个明确的、最小的动作与时间 |
| 3 | 仍不动 → 上升到共同上级，带影响数据 |

```bash
cat > push.md <<'MD'
# 跨部门推动记录
## 事项：DBA 给索引变更窗口
1 对方收益：我方慢查询下降后，库整体负载降 30%，他们也少告警
2 最小动作：本周四 20:00 给 30 分钟窗口；我出 DDL 与回滚脚本
3 升级条件：本周三前未答复 → 带着"每日慢查询次数与影响用户数"找共同上级
MD
cat push.md
# 预期：三步齐全
```

## 四、动手 C：团队健康度打分

### 第 1 步：六个维度自评

```bash
cat > health.csv <<'CSV'
dim,score,evidence
交付可预期,3,近两月 5 次里程碑延 2 次，均提前告知
质量,2,两个月 3 次 P2，其中 2 次同因（缺回归）
协作,3,跨组对齐需二次确认的情况减少
成长,2,本季无人主持过评审
士气,3,一对一里 2 人提到"忙但看不到成果"
值班负担,2,人均每月 6 次夜班告警
CSV
cat health.csv
# 预期：6 行，都有证据
```

### 第 2 步：找最该动的一块

```bash
cat > health.py <<'PY'
import csv

rows = list(csv.DictReader(open('health.csv')))
rows.sort(key=lambda r: int(r['score']))
print(f"{'维度':<12}{'分':>3}  证据")
for r in rows:
    print(f"{r['dim']:<12}{r['score']:>3}  {r['evidence']}")

low = [r for r in rows if int(r['score']) <= 2]
print(f'\n≤2 分的 {len(low)} 块：')
for r in low:
    print(f' - {r["dim"]}：{r["evidence"]}')

print('\n处置原则：一次只动一块，且选"改了能连带改善其他块"的那块')
print('本例建议：先动"质量"（补回归）→ 交付可预期上升、值班告警下降')
PY
python3 health.py
# 预期：列出低分块并给建议
```

### 第 3 步：把处置写成 30 天动作

```bash
cat > action.md <<'MD'
# 30 天团队处置（质量优先）
## W1
- 定回归清单：近两次 P2 的场景补进必测
- 每人对齐一次"我的模块回归范围"
## W2
- 上线前回归跑通才算可发布，写进发布 checklist
## W3
- 复盘两次 P2，确认同类不再发生
## W4
- 看数据：P2 次数、值班告警次数、里程碑按期率
## 判据
P2 ≤1 次/月；值班有效告警 ≥50%；里程碑按期 ≥80%
MD
cat action.md
# 预期：四周 + 判据
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 越谈越僵 | 把"不会"当"不愿"谈 | `triage.py` 归因 |
| 教了没用 | 实际是"不愿" | `pattern.py` 次数 |
| 人突然要走 | 长期"没条件"没被清 | 事实里 cond=no 的条目 |
| 冲突反复 | 只劝和没定规则 | `conflict.md` 第三段 |
| 跨部门总推不动 | 只讲自己要什么 | `push.md` 第一步 |
| 团队问题越治越多 | 一次动五块 | `health.py` 建议 |

## 六、五个坑

1. **先扣"态度"帽子**
   现象：真原因被盖住。
   怎么避免：能力/意愿/条件三问。

2. **用绩效威胁解决"不会"**
   现象：人更慌，更做不出。
   怎么避免：教 + 配对 + 拆小。

3. **单次事件就上纲上线**
   现象：关系破裂。
   怎么避免：两次成模式才谈后果。

4. **冲突只做和事佬**
   现象：下次照吵。
   怎么避免：定协作规则 + 复查。

5. **团队病一起治**
   现象：哪个都没治好。
   怎么避免：一次一块，选能连带的。

## 七、本章要点与练习

**要点**

- 先分三类：不会、不愿、没条件，处置完全不同；
- 单次提醒，两次成模式才谈后果；
- 冲突谈事实、诉求、规则、复查；
- 离职先分清可留与不可留，能改的说清改到哪；
- 团队健康度打分后一次只动一块。

**练习**

1. 用 `facts.csv` 记你团队两周的事实，跑 `triage.py`。
2. 跑 `pattern.py`，找出已成模式的人。
3. 用 `conflict.md` 处理一次真实摩擦，定三条规则。
4. 用 `resign.py` 的思路准备一次离职谈话（可留/难留）。
5. 用 `health.csv` 给团队打分，跑 `health.py` 定 30 天动作。
