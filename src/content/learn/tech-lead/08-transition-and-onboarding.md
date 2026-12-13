---
title: 第 8 章 · 转岗与上手（手把手）
module: 进阶篇
summary: 没带过人就用影响别人的证据替代管人经历，掌握五个常问问题答法，给出按月推进的 90 天计划。本章用一份转岗证据清单 + 一个证据强度打分脚本 + 一个 90 天上手计划生成器 + 一个系统地图梳理脚本，把"我想转 TL"变成能被面试官和上级认可的材料。
minutes: 195
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要装软件**：Python 3 标准库，**不用 Docker**。



### 需要什么

| 项目 | 说明 |
| --- | --- |
| 3 段带别人的经历 | 没带过人也行 |
| 目标岗位说明 | 内部 JD 即可 |
| 一个终端 | 跑脚本 |

```bash
python3 -V
mkdir -p ~/cn-lab/tl08 && cd ~/cn-lab/tl08
```


### 装法与发行版差异（Python 3 与 pip）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Python 3 | `yum install -y python3` | `dnf install -y python3` | 自带 | 自带 |
| 装 pip | `yum install -y python3-pip` | `dnf install -y python3-pip` | `apt install -y python3-pip` | `apt install -y python3-pip` |
| 建虚拟环境 | `python3 -m venv .venv` | 同左 | 先 `apt install -y python3-venv`，再 `python3 -m venv .venv` | 同 Ubuntu |
| 换国内源 | `pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 `python3` 是 3.6，`match`、`str.removeprefix` 等 3.9+ 语法不可用，要更高版本得装 SCL 或源码编译；Ubuntu 22.04 是 3.10、Debian 12 是 3.11，本章脚本都能直接跑。CentOS 7 源已进 vault，`yum` 报 `Cannot find a valid baseurl` 时把 `mirrorlist` 换成 `baseurl=https://vault.centos.org/7.9.2009/os/$basearch/`。

## 一、先弄懂：没带过人，怎么证明能带

### 用人"受过你的影响"替代"管过人"

| 管人经历 | 可替代证据 |
| --- | --- |
| 带 3 人小组 | 主导跨组项目，协调 5 人排期 |
| 做过绩效 | 做过代码评审与成长辅导 |
| 定过目标 | 拆过季度目标并跟到落地 |
| 处理过冲突 | 拉齐过两个组的接口分歧 |

### 面试官真正在验的三件事

```text
1 你会不会把事拆到别人能执行
2 你会不会在没权力时推动别人
3 出问题时你是先兜住还是先追责
三件事都有具体例子，就够格谈转岗
```

## 二、动手 A：把经历变成证据

### 第 1 步：列证据清单

```bash
cat > evidence.csv <<'CSV'
type,event,who,result,strength
拆解,把导出重构拆成 5 个可独立验收的任务,3 人,按期上线且返工 1 次,4
影响,推动前端与后端统一错误码规范,2 个组,联调返工下降 30%,5
辅导,带新人 6 周独立承接值班,1 人,第 7 周独立处理 P2,4
冲突,拉齐缓存变更通知机制的争议,2 个组,定 3 条规则并执行,4
兜底,线上 P1 时先止损再定责,全组,MTTR 8 分钟,3
目标,拆季度 OKR 到 12 个任务并跟踪,全组,KR 达成 2/3,3
CSV
cat evidence.csv
# 预期：6 条，type 覆盖四类
```

### 第 2 步：算证据强度与缺口

```bash
cat > strength.py <<'PY'
import csv, collections

NEED = {'拆解', '影响', '辅导', '冲突'}
rows = list(csv.DictReader(open('evidence.csv')))
by = collections.defaultdict(list)
for r in rows:
    by[r['type']].append(r)

score = 0
for t in NEED:
    items = by.get(t, [])
    best = max([int(i['strength']) for i in items], default=0)
    score += best
    flag = '缺' if not items else ('强' if best >= 4 else '弱')
    print(f'{t:<4}{flag}  最强证据 {best}/5  {items[0]["event"] if items else "—"}')

print(f'\n四类合计 {score}/20')
print('判据：每类都有 ≥4 的证据 → 可直接谈转岗；有"缺" → 先补这一类')
PY
python3 strength.py
# 预期：四类齐全，合计 16
```

| 缺口 | 最快补法 |
| --- | --- |
| 拆解 | 主动拆一个小项目并跟到上线 |
| 影响 | 牵一次跨组规范/接口对齐 |
| 辅导 | 带一个新人 4–6 周 |
| 冲突 | 主动接一次两方分歧的协调 |

### 第 3 步：每条证据写"可追问细节"

```bash
cat > detail.md <<'MD'
# 证据细节卡（推动统一错误码）
## 背景
前后端各自定义错误码，联调时 40% 时间在问"这个码是什么意思"
## 我做了什么
1 拉两组建 30 分钟会，只做一件事：列出近 3 个月踩过的码
2 出草案（20 个码 + 语义 + 示例），发群里 3 天收集意见
3 定"新代码必须用新码，旧码加映射表"的迁移规则
4 写进联调 checklist，由 CI 检查新增码是否在表内
## 结果
联调返工从每周 3 次降到 1 次；新人上手不再问码含义
## 代价
前两周双方都要改，短期慢了一点
MD
cat detail.md
# 预期：背景/动作/结果/代价 四段
```

> 只讲"我推动了统一"，追问一句就露。带代价的细节才可信。

## 三、动手 B：五个常问问题怎么答

### 第 1 步：问题与答法骨架

| 问题 | 答法骨架 |
| --- | --- |
| 你没带过人，凭什么带？ | 三件事：拆解、无授权推动、兜底，各一例 |
| 团队有人不服你怎么办？ | 先分清是能力质疑还是流程质疑，分别处置 |
| 交付和人冲突怎么选？ | 看当前风险，说明取舍依据 |
| 你怎么衡量自己干得好？ | 团队结果 + 团队能否持续交付 |
| 上任 90 天做什么？ | 看、定、动三段，见下节 |

```bash
cat > answers.py <<'PY'
A = {
 '没带过人凭什么带':
   '我做过三件类似的事：把导出重构拆成 5 个可独立验收的任务（3 人按期上线）；'
   '在没汇报关系的情况下推动两个组统一错误码（联调返工降 30%）；'
   'P1 时先止损再定责（MTTR 8 分钟）。这三件事对应拆解、影响、兜底。',
 '有人不服怎么办':
   '先问清不服的是判断还是流程。若是能力质疑，拿数据和评审对齐；'
   '若是流程质疑（比如排期没跟他商量），改流程并把他的意见写进规则。'
   '我做过一次：两位同学反对新错误码，我把他们列的 5 个反例逐条写进草案，第三版就没人反对了。'
   '不服本身不是问题，长期不说不做才是问题。',
 '交付和人冲突怎么选':
   '看当前风险：如果交付风险是"这周就炸"，先保交付并明确补偿；'
   '如果人的风险是"下季度会走"，先保人并砍范围。'
   '比如我遇到过一次：大促前 2 周有人要请假备考，我砍了 2 个次要需求换他留到上线。',
 '怎么衡量自己':
   '两个指标：团队结果（里程碑按期率、P1 次数），以及团队可持续（有没有人能替代我做关键事）。'
   '比如我上任 90 天后，值班不再需要我兜底，这就是可持续的 1 个证据。只有前者，我会变成瓶颈。',
 '90 天做什么':
   '0–30 天只做三件：把系统与依赖画清、和每个人一对一、找出最贵的一个问题；'
   '30–60 天定 2–3 条规则（发布、值班、评审）；'
   '60–90 天动一个可量化的改进并复盘。',
}
for q, a in A.items():
    print(f'Q：{q}\nA：{a}\n')
print('检查：每条回答是否含"具体例子或具体数字"')
PY
python3 answers.py
# 预期：5 条，都有例子
```

### 第 2 步：答案自检

```bash
cat > check_answer.py <<'PY'
import re
import subprocess, sys

out = subprocess.run([sys.executable, 'answers.py'], capture_output=True, text=True).stdout
blocks = [b for b in out.split('Q：') if b.strip()]
for b in blocks:
    q = b.split('\n')[0]
    a = b.split('A：')[1] if 'A：' in b else ''
    has_num = bool(re.search(r'\d', a))
    has_example = any(k in a for k in ('我做过', '比如', '那次', '例子'))
    print(f'{q[:12]:<14}数字 {has_num}  例子 {has_example}')
print('\n规则：两条都为 True 才算合格回答')
PY
python3 check_answer.py
# 预期：全部 True
```

## 四、动手 C：90 天上手计划

### 第 1 步：三段目标

| 段 | 目标 | 交付物 |
| --- | --- | --- |
| 0–30 | 看清 | 系统地图、依赖清单、每人一对一记录、最贵问题清单 |
| 30–60 | 定规 | 2–3 条规则（发布/值班/评审）并试运行 |
| 60–90 | 动一个 | 一个可量化改进 + 复盘 |

```bash
cat > plan90.py <<'PY'
PLAN = [
    ('0-30', '画系统地图与依赖', 'system-map.md'),
    ('0-30', '和 5 人各一次一对一', '1on1-notes.md'),
    ('0-30', '列出最贵的 3 个问题并排序', 'top-problems.md'),
    ('30-60', '定发布规则并试运行 2 周', 'release-rule.md'),
    ('30-60', '定值班规则（告警分级+交接）', 'oncall-rule.md'),
    ('60-90', '动一个改进：如回归清单落地', 'improve.md + 数据'),
    ('60-90', '复盘并定下一季度方向', 'review.md'),
]
cur = None
for seg, item, out in PLAN:
    if seg != cur:
        print(f'\n== 第 {seg} 天 ==')
        cur = seg
    print(f'  - {item}  → {out}')
print('\n判据：每段结束有可给别人看的产出物，而不是"了解了情况"')
PY
python3 plan90.py
# 预期：三段七项
```

### 第 2 步：系统地图梳理（30 天必做）

```bash
cat > services.csv <<'CSV'
service,owner,deps,data,criticality
order-api,木野真琴,auth order-db,order-db,high
pay-gateway,水野亚美,order-api bank-api,pay-db,high
export-job,水野亚美,order-db oss,oss,mid
notify,爱野美奈子,mq mail,mail,low
CSV
cat > map.py <<'PY'
import csv, collections

rows = list(csv.DictReader(open('services.csv')))
print(f"{'服务':<14}{'负责':<10}{'关键度':<8}依赖")
for r in rows:
    print(f"{r['service']:<14}{r['owner']:<10}{r['criticality']:<8}{r['deps']}")

owners = collections.Counter(r['owner'] for r in rows)
print('\n单点风险（一人负责多个服务）：')
for o, n in owners.items():
    if n >= 2:
        print(f' - {o}：{n} 个服务 → 需要备份负责人')

print('\n关键服务（high）及其负责人：')
for r in rows:
    if r['criticality'] == 'high':
        print(f" - {r['service']:<12}负责 {r['owner']}  依赖 {r['deps']}  → 确认它有备份负责人")
PY
python3 map.py
# 预期：点名水野亚美负责 2 个服务、列出 2 个 high 服务
```

### 第 3 步：上手 90 天自检

```bash
cat > check.md <<'MD'
- [ ] 四类证据各有一条 ≥4 分的例子（拆解/影响/辅导/冲突）
- [ ] 每条证据能讲出背景、动作、结果、代价
- [ ] 五个常问问题都能 60 秒内答完且带例子
- [ ] 90 天计划每段有可交付产出物
- [ ] 系统地图标出了单点风险
- [ ] 和每个直接协作的人做过一次一对一
MD
cat check.md
# 预期：六项
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 面试官说"你只是执行者" | 只有做事证据，没有影响证据 | `strength.py` 四类 |
| 追问细节就卡 | 证据没有代价与数字 | `detail.md` 四段 |
| 说"我没带过人"就没了 | 没把影响别人当经历 | 证据清单 type=影响 |
| 上任三个月还在"了解情况" | 90 天没设产出物 | `plan90.py` |
| 上任后自己成瓶颈 | 没做备份负责人 | `map.py` 单点风险 |
| 转岗后被说"不像 TL" | 还在抢着写代码 | 第 2 章可授权比例 |

## 六、五个坑

1. **等"正式带人"再谈转岗**
   现象：永远等不到。
   怎么避免：用影响别人的证据替代。

2. **证据只讲结果不讲过程**
   现象：追问就露。
   怎么避免：背景、动作、结果、代价。

3. **答"我会努力"**
   现象：不可信。
   怎么避免：每条回答带一个具体例子。

4. **90 天写成一堆学习计划**
   现象：三个月没产出。
   怎么避免：每段一个可交付物。

5. **上任后不做备份**
   现象：自己成单点。
   怎么避免：`map.py` 找出来并培养备份。

## 七、本章要点与练习

**要点**

- 没带过人，用"拆解、影响、辅导、冲突"四类证据替代；
- 每条证据要能讲背景、动作、结果、代价；
- 五个常问问题都要带具体例子；
- 90 天三段：看清、定规、动一个；
- 系统地图必须标出单点风险并培养备份。

**练习**

1. 用 `evidence.csv` 列你四类证据，跑 `strength.py` 找缺口。
2. 给最强的一条写 `detail.md` 四段细节卡。
3. 跑 `answers.py`，再用 `check_answer.py` 自检每条回答。
4. 用 `plan90.py` 写出你的 90 天计划。
5. 用 `services.csv` + `map.py` 画你的系统地图，标单点风险。
