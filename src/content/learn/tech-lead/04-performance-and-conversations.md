---
title: 第 4 章 · 绩效与面谈（手把手）
module: 熟练篇
summary: 讲清绩效标准怎么定才可证据化，平时怎么攒证据，差评面谈六步脚本怎么谈，没证据就别下结论。本章用一份可验证的绩效标准 + 一个季度证据台账 + 一个评级脚本 + 一份面谈脚本生成器，把"我觉得他一般"变成能摆到桌面上的事实。
minutes: 205
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要装软件**：Python 3 标准库，**不用 Docker**；证据台账就是本地 md + CSV。



### 需要什么

| 项目 | 说明 |
| --- | --- |
| 团队 3–5 人 | 用化名即可 |
| 近一季度的具体事件 | 至少每人 3 条 |
| 一个终端 | 跑脚本 |

```bash
python3 -V
mkdir -p ~/cn-lab/tl04 && cd ~/cn-lab/tl04
```


### 装法与发行版差异（Python 3 与 pip）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Python 3 | `yum install -y python3` | `dnf install -y python3` | 自带 | 自带 |
| 装 pip | `yum install -y python3-pip` | `dnf install -y python3-pip` | `apt install -y python3-pip` | `apt install -y python3-pip` |
| 建虚拟环境 | `python3 -m venv .venv` | 同左 | 先 `apt install -y python3-venv`，再 `python3 -m venv .venv` | 同 Ubuntu |
| 换国内源 | `pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 `python3` 是 3.6，`match`、`str.removeprefix` 等 3.9+ 语法不可用，要更高版本得装 SCL 或源码编译；Ubuntu 22.04 是 3.10、Debian 12 是 3.11，本章脚本都能直接跑。CentOS 7 源已进 vault，`yum` 报 `Cannot find a valid baseurl` 时把 `mirrorlist` 换成 `baseurl=https://vault.centos.org/7.9.2009/os/$basearch/`。

## 一、先弄懂：绩效不是印象分

### 不可证 vs 可证

| 不可证（印象） | 可证（事实） |
| --- | --- |
| 他责任心不强 | 本季 2 次值班交接未留记录 |
| 他技术不错 | 独立完成 3 个中等需求，返工 0 次 |
| 沟通有问题 | 3 次跨组对齐后对方仍需再问口径 |
| 成长很快 | 从只会改 bug 到能独立做方案评审 |

### 三条纪律

```text
1 标准先定：季度初就把"好/一般/差"写成可观察行为
2 证据平时攒：不靠回忆，靠周记与事件记录
3 结论有出处：每条评价能指到具体事件与日期
没证据的评价，不说；说了就要能举出两例
```

### 评级的四个维度（可按团队改）

| 维度 | 权重 | 看什么 |
| --- | --- | --- |
| 结果 | 40% | 交付是否达成承诺与质量 |
| 协作 | 25% | 跨组配合、知识共享 |
| 成长 | 20% | 能力边界是否扩大 |
| 稳定性 | 15% | 事故率、值班质量 |

## 二、动手 A：把标准写成可判定

### 第 1 步：写四档行为锚点

```bash
cat > rubric.md <<'MD'
# 绩效行为锚点（以"结果"维度为例）
## 优秀（4）
- 承诺的里程碑全部按期，且质量指标（P1 故障 0、返工 ≤1 次）
- 主动识别并处置 ≥1 个潜在风险，避免延期
## 良好（3）
- 里程碑按期率 ≥90%，无因个人原因导致的 P1
## 待改进（2）
- 出现 ≥1 次未提前告知的延期，或 ≥1 次因疏漏导致 P2 以上
## 不合格（1）
- 多次延期且隐瞒，或造成 P1 且复盘认定为主要责任
MD
cat rubric.md
# 预期：四档都有可数的判据
```

| 检查 | 不合格的样子 |
| --- | --- |
| 有数字或次数 | "表现积极" |
| 可被别人核对 | "态度好" |
| 分档之间有区分度 | 每档都写"较好" |

### 第 2 步：季度初就和人对齐标准

```bash
cat > align.md <<'MD'
# 季度目标对齐记录（水野亚美）
| 维度 | 本季具体目标 | 判定方式 | 确认 |
| 结果 | 完成导出重构，P95 <500ms | 压测报告 | 已确认 10-08 |
| 协作 | 输出 2 篇内部技术文档 | 文档链接 | 已确认 10-08 |
| 成长 | 独立主持 2 次方案评审 | 评审记录 | 已确认 10-08 |
| 稳定性 | 值班期 P1 = 0 | 值班记录 | 已确认 10-08 |
MD
cat align.md
# 预期：每行都有判定方式
```

> 没对齐过标准的评价，等于事后改规则 —— 这是绩效面谈最容易翻车的地方。

## 三、动手 B：攒证据与算评级

### 第 1 步：建季度证据台账

```bash
cat > evidence.csv <<'CSV'
date,person,type,event,impact,evidence
10-12,水野亚美,result,导出重构一期上线,P95 从 1.2s 到 620ms,压测报告#r12
10-25,水野亚美,collab,写《导出模块设计说明》,新人 2 天上手,文档链接
11-06,水野亚美,growth,主持订单方案评审,结论改后通过,评审纪要 11-06
11-20,水野亚美,stability,值班处理消息积压,8 分钟恢复,值班记录
12-02,水野亚美,result,二期延期 3 天未提前告知,测试排期被挤,站会记录 12-02
10-15,火野丽,result,缓存改造上线,命中率 86%,监控截图
10-30,火野丽,collab,跨组对齐接口口径 3 次,仍需二次确认,对齐纪要
11-11,火野丽,stability,发布回滚演练,25 分钟完成,演练报告
11-28,火野丽,growth,自学并落地 nftables 规则,替代旧脚本,提交 a1b2c3
12-05,火野丽,result,值班期一次 P1 超时,影响 8 分钟,故障单 P1-122
CSV
wc -l evidence.csv
# 预期：11 行（表头 + 10 条）
```

### 第 2 步：按锚点折算分数

```bash
cat > score.py <<'PY'
import csv, collections

WEIGHT = {'result': 0.40, 'collab': 0.25, 'growth': 0.20, 'stability': 0.15}
# 简化规则：正向事件 +1，负向事件（含"延期""影响""仍需""P1"） -1，基准 3
NEG = ('延期', '影响', '仍需', '超时', '未提前', 'P1')

rows = list(csv.DictReader(open('evidence.csv')))
by_person = collections.defaultdict(lambda: collections.defaultdict(list))
for r in rows:
    by_person[r['person']][r['type']].append(r)

for person, dims in by_person.items():
    print(f'== {person} ==')
    total = 0.0
    has_neg_result = False
    for dim, w in WEIGHT.items():
        evs = dims.get(dim, [])
        delta = sum(-1 if any(k in (e['event'] + e['impact']) for k in NEG) else 1 for e in evs)
        raw = max(1, min(5, 3 + delta))
        total += raw * w
        if dim == 'result' and delta < 0:
            has_neg_result = True
        flag = '  ← 证据不足' if len(evs) < 2 else ''
        print(f'  {dim:<9}证据 {len(evs)} 条  分 {raw}  权重 {w:.0%}{flag}')
    grade = '优秀' if total >= 3.6 else '良好' if total >= 2.8 else '待改进' if total >= 2 else '不合格'
    if has_neg_result and grade == '优秀':
        grade = '良好（结果维度有负向事件，封顶良好）'
    print(f'  加权 {total:.2f} → {grade}\n')
PY
python3 score.py
# 预期：水野亚美结果维度被"延期"扣分，火野丽协作与稳定性有负向
```

| 规则 | 说明 |
| --- | --- |
| 每维度证据 < 2 条 | 不评级，先补证据 |
| 单条负向 | 扣一档，但要写清具体事件 |
| 结果维度有负向 | 总分再高也封顶"良好" |
| 加权分数只做参考 | 最终结论要靠面谈确认事实 |

### 第 3 步：证据不足就先补，不硬评

```bash
cat > gap.py <<'PY'
import csv, collections
rows = list(csv.DictReader(open('evidence.csv')))
need = {'result', 'collab', 'growth', 'stability'}
by = collections.defaultdict(lambda: collections.Counter())
for r in rows:
    by[r['person']][r['type']] += 1
for p, c in by.items():
    miss = [d for d in need if c[d] < 2]
    print(f'{p}: 缺证据维度 {miss or "无"}')
    if miss:
        print(f'  → 本季度剩 {len(miss)} 个维度要在下次一对一补观察，别在面谈时临时想')
PY
python3 gap.py
# 预期：点名缺证据的维度
```

## 四、动手 C：差评面谈怎么谈

### 第 1 步：六步脚本

| 步 | 说什么 | 目的 |
| --- | --- | --- |
| 1 开场 | 今天谈本季结论，先听你说 | 降低防御 |
| 2 对方自评 | 你觉得哪里做得不如预期 | 对齐认知 |
| 3 摆事实 | 12-02 那次延期没提前说，影响测试排期 3 天 | 用证据 |
| 4 说影响 | 团队因此改了发布窗口 | 建立因果 |
| 5 给期待 | 下次预计延期提前 2 天说，一起调范围 | 可执行 |
| 6 定支持 | 我能帮你什么（资源/优先级） | 落到行动 |

```bash
cat > interview.py <<'PY'
TEMPLATE = """【面谈脚本 · {person} · {grade}】
1 开场：今天把本季结论和你过一遍，也想先听你的判断。
2 自评：你自己觉得这季哪块没达到预期？
3 事实：{facts}
4 影响：{impact}
5 期待：{expect}
6 支持：我能提供的：{support}
7 收尾：我们把接下来 4 周的动作写成两三条，下周一对一再对一次。
"""

CASES = [
    dict(person='水野亚美', grade='良好',
         facts='12-02 导出二期延期 3 天且未提前告知；10-12 一期按期且 P95 达标',
         impact='测试排期被挤，发布窗口后挪一次',
         expect='预计延期时提前 2 天在站会说，我们一起调范围',
         support='把导出需求的评审提前一周，减少后期变更'),
    dict(person='火野丽', grade='待改进',
         facts='12-05 值班期一次 P1 超时影响 8 分钟；10-30 三次对齐后对方仍需二次确认',
         impact='用户可见报错 8 分钟；跨组重复沟通成本高',
         expect='值班前跑一遍检查清单；对齐后当天发书面口径',
         support='给你配一个值班 checklist 模板 + 对齐纪要模板'),
]
for c in CASES:
    print(TEMPLATE.format(**c))
PY
python3 interview.py
# 预期：两套完整脚本，每套七步
```

### 第 2 步：面谈话术红线

| 别说 | 改成 |
| --- | --- |
| 你态度有问题 | 这件事的做法带来了 X 影响 |
| 大家都这么觉得 | 我观察到 A 和 B 两个具体事件 |
| 你要更主动 | 下周起每周主动发一次进展 |
| 再这样就是不合格 | 如果 4 周内 X 仍未改善，评级会落到 Y |

```bash
cat > redline.py <<'PY'
BAD = ['态度', '大家都', '应该更', '再这样', '感觉你']
good = '12-02 那次延期没提前说，测试排期被挤了 3 天，下次提前 2 天说'
for b in BAD:
    hit = b in good
    print(f'"{b}" 出现在示例里？{hit}')
print('\n自检：把你的面谈原话贴进来，逐个检查上面的词，命中就改写成"事件+影响+期待"')
PY
python3 redline.py
# 预期：全部 False 才合格
```

### 第 3 步：面谈后 4 周跟进

```bash
cat > followup.md <<'MD'
# 面谈后 4 周跟进表（水野亚美）
| 周 | 观察点 | 记录 | 结论 |
| W1 | 是否在站会主动报风险 | 12-15 主动报了接口联调风险 | 达标 |
| W2 | 延期是否提前 2 天说 | 12-22 提前 3 天报 | 达标 |
| W3 | 导出需求变更是否减少 | 评审提前后变更 1 次（上季 3 次） | 达标 |
| W4 | 复查结论 | 三项均达标 | 维持"良好" |
MD
cat followup.md
# 预期：四周都有观察点
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 面谈时对方不服 | 标准没在季度初对齐 | `align.md` 的确认列 |
| 说不清为什么是这个评级 | 证据不足 | `gap.py` |
| 每年都"良好"没人优秀 | 锚点区分度不够 | `rubric.md` |
| 面谈变吵架 | 用了模糊词 | `redline.py` |
| 谈完没变化 | 没有 4 周跟进 | `followup.md` |
| 一票否决式评价 | 单事件定全年 | 是否有多次同类事件 |

## 六、五个坑

1. **凭印象打分**
   现象：争议大、留不住人。
   怎么避免：季度初定锚点，平时攒证据。

2. **标准事后补**
   现象：对方觉得被针对。
   怎么避免：`align.md` 当场确认。

3. **证据不足硬评**
   现象：结论站不住。
   怎么避免：`gap.py` 点名补观察。

4. **面谈只给结论**
   现象：对方不知道怎么改。
   怎么避免：六步脚本，落到期待与支持。

5. **谈完不跟进**
   现象：下季度还是同样的问题。
   怎么避免：4 周跟进表。

## 七、本章要点与练习

**要点**

- 绩效必须可证：行为锚点 + 平时证据；
- 标准季度初对齐，事后不改规则；
- 证据每维度 ≥2 条才评级；
- 差评面谈六步：开场、自评、事实、影响、期待、支持；
- 谈完 4 周跟进，看行为是否变化。

**练习**

1. 用 `rubric.md` 给你团队写四档锚点（至少两个维度）。
2. 用 `evidence.csv` 记满一个月的证据，跑 `score.py` 与 `gap.py`。
3. 用 `interview.py` 为一个"待改进"的同学生成面谈脚本。
4. 用 `redline.py` 检查你的面谈原话，改掉模糊词。
5. 用 `followup.md` 设计 4 周跟进观察点。
