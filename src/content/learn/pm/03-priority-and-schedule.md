---
title: 第 3 章 · 需求优先级与排期（手把手）
module: 入门篇
summary: 用价值、成本、风险、紧急四维给需求打分排序，讲清只按紧急排的问题和插队要付的代价。本章给你一个可运行的打分与排期脚本，把 8 个需求排出可解释的顺序与迭代计划。
minutes: 175
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要装软件**：Python 3 即可完成打分、排序、容量排期与插队代价计算。

| 系统 | Python 3 | 表格工具 | 说明 |
| --- | --- | --- | --- |
| Rocky 9/8 | 自带 | 任意 | 推荐 |
| CentOS 7 | `yum install -y python3` | 任意 | 已 EOL |
| Ubuntu/Debian | 自带 | 任意 | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 8 个待排需求 | 真实或模拟 |
| 团队容量数据 | 每迭代多少人天 |

```bash
python3 -V; mkdir -p ~/cn-lab/pm03 && cd ~/cn-lab/pm03
```

### 装法与发行版差异（Python 3 与 pip）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Python 3 | `yum install -y python3` | `dnf install -y python3` | 自带 | 自带 |
| 装 pip | `yum install -y python3-pip` | `dnf install -y python3-pip` | `apt install -y python3-pip` | `apt install -y python3-pip` |
| 建虚拟环境 | `python3 -m venv .venv` | 同左 | 先 `apt install -y python3-venv`，再 `python3 -m venv .venv` | 同 Ubuntu |
| 换国内源 | `pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 `python3` 是 3.6，`match`、`str.removeprefix` 等 3.9+ 语法不可用，要更高版本得装 SCL 或源码编译；Ubuntu 22.04 是 3.10、Debian 12 是 3.11，本章脚本都能直接跑。CentOS 7 源已进 vault，`yum` 报 `Cannot find a valid baseurl` 时把 `mirrorlist` 换成 `baseurl=https://vault.centos.org/7.9.2009/os/$basearch/`。

## 一、先弄懂：只按"紧急"排会怎样

### 三个后果

```text
1 永远在救火：紧急但不重要的事挤掉重要但不紧急的事
2 团队无节奏：插队打乱批次，切换成本翻倍
3 说不清价值：半年后没人能解释"为什么做这些"
```

### 四维打分

| 维度 | 含义 | 打分 |
| --- | --- | --- |
| 价值 Value | 用户/收入/效率 | 1–5 |
| 成本 Cost | 人天 | 实际数字 |
| 风险 Risk | 技术/合规不确定性 | 1–5（越高越险） |
| 紧急 Urgency | 有无硬期限 | 1–5 |

### 两种主流排序法

| 方法 | 公式 | 适合 |
| --- | --- | --- |
| RICE | (覆盖×影响×信心)/投入 | 多需求横比 |
| 价值/成本 | Value / Cost | 快速排 |

## 二、动手 A：给 8 个需求打分

### 第 1 步：准备数据

```bash
cat > reqs.csv <<'CSV'
id,name,value,cost_days,risk,urgency,note
R-01,金额不一致修复,5,5,2,5,财务投诉
R-02,批量导出,3,3,1,3,运营提
R-03,聚合搜索页,4,8,2,2,客服提
R-04,移动端适配,3,10,3,1,老板提
R-05,登录加双因素,4,4,1,5,合规要求
R-06,报表自定义字段,2,12,4,1,单个客户
R-07,接口性能优化,4,6,2,3,P95 1.2s
R-08,埋点体系补全,3,5,2,2,数据组提
CSV
cat reqs.csv
# 预期：8 行
```

### 第 2 步：算分排序

```bash
cat > rank.py <<'PY'
import csv

rows = list(csv.DictReader(open('reqs.csv')))
for r in rows:
    v = int(r['value']); c = float(r['cost_days'])
    rk = int(r['risk']); u = int(r['urgency'])
    # 价值/成本（成本加 1 防除零），紧急与风险做加权修正
    r['score'] = round((v * 1.0 + u * 0.5 - (rk - 1) * 0.3) / (c + 1), 3)

rows.sort(key=lambda r: r['score'], reverse=True)
print(f"{'ID':<6}{'名称':<16}{'价值':>4}{'成本':>5}{'风险':>4}{'紧急':>4}{'得分':>8}")
for r in rows:
    print(f"{r['id']:<6}{r['name']:<16}{r['value']:>4}{r['cost_days']:>5}{r['risk']:>4}{r['urgency']:>4}{r['score']:>8}")
PY
python3 rank.py
# 预期：金额修复与双因素在前，报表自定义在后
```

| 排序陷阱 | 表现 |
| --- | --- |
| 只看价值不看成本 | 大需求永远第一，永远做不完 |
| 只看紧急 | 谁嗓门大谁先 |
| 风险当零 | 高风险需求估成 3 天，实际 3 周 |

### 第 3 步：检查排序是否可解释

```bash
cat > explain.md <<'MD'
# 排序说明（给团队/老板看）
1 R-01 金额不一致：价值 5、成本 5 天、合规相关，分值最高
2 R-05 双因素：合规硬期限，价值 4、成本 4 天
3 R-07 性能优化：影响面广，成本 6 天
...
最后：R-06 报表自定义字段：仅 1 个客户、成本 12 天、风险高 → 转定制评估
MD
cat explain.md
# 预期：每条能给出一句理由
```

## 三、动手 B：按容量排迭代

### 第 1 步：算每迭代容量

```bash
cat > capacity.py <<'PY'
TEAM = 4              # 4 人
DAYS_PER_ITER = 10    # 两周一迭代，10 个工作日
FOCUS = 0.6           # 只有 60% 时间做需求（其余会议/答疑/救火）
BUG_BUFFER = 0.2      # 20% 留给线上问题

capacity = TEAM * DAYS_PER_ITER * FOCUS * (1 - BUG_BUFFER)
print(f'团队 {TEAM} 人 × {DAYS_PER_ITER} 天 × 专注 {FOCUS:.0%} × (1-{BUG_BUFFER:.0%}) = {capacity:.1f} 人天/迭代')
print('→ 每迭代只排这么多，超了就下期，不要压缩缓冲')
PY
python3 capacity.py
# 预期：约 19.2 人天
```

| 参数 | 常见错误 |
| --- | --- |
| 专注 100% | 忽略会议与答疑 |
| 不留 buffer | 线上问题一来全乱 |
| 按人天×人数 | 忘了并行损耗 |

### 第 2 步：贪心装箱排期

```bash
cat > schedule.py <<'PY'
import csv

CAP = 19.2
rows = list(csv.DictReader(open('reqs.csv')))
for r in rows:
    v = int(r['value']); c = float(r['cost_days'])
    rk = int(r['risk']); u = int(r['urgency'])
    r['score'] = (v + u * 0.5 - (rk - 1) * 0.3) / (c + 1)
rows.sort(key=lambda r: r['score'], reverse=True)

iters, cur, used = [], [], 0.0
for r in rows:
    c = float(r['cost_days'])
    if c > CAP:
        print(f"⚠️ {r['id']} 成本 {c} 天 > 单迭代容量 {CAP}，需拆分")
        continue
    if used + c > CAP:
        iters.append(cur); cur, used = [], 0.0
    cur.append(r); used += c
if cur: iters.append(cur)

for i, it in enumerate(iters, 1):
    total = sum(float(r['cost_days']) for r in it)
    print(f'== 迭代 {i}  合计 {total:.1f}/{CAP} 人天 ==')
    for r in it:
        print(f"  {r['id']} {r['name']:<16}{r['cost_days']} 天")
PY
python3 schedule.py
# 预期：3 个迭代，含一个"需拆分"提示
```

### 第 3 步：拆大需求

| 拆法 | 例子 |
| --- | --- |
| 按流程 | 先只做"查询"，后做"导出" |
| 按角色 | 先只给运营，后给全部 |
| 按比例 | 先支持 1 千行，后 1 万行 |
| 按端 | 先 Web，后 App |

```bash
cat > split_R06.md <<'MD'
# R-06 报表自定义字段（12 天）拆分
- 迭代 1：固定 5 个可选字段（3 天）→ 验证是否有人用
- 迭代 2：若使用 >10 次/周，再加自由组合（5 天）
- 迭代 3：保存模板（4 天）
判据：迭代 1 使用不足 → 停止，不投入剩余 9 天
MD
cat split_R06.md
# 预期：用小步验证替代一次性大投入
```

## 四、动手 C：插队与变更成本

### 第 1 步：算插队代价

```bash
cat > interrupt.py <<'PY'
# 插队成本 = 被中断任务的重启成本 + 团队切换成本
IN_PROGRESS = [('R-01', 3, 5), ('R-07', 4, 6)]   # (id, 已完成天, 总天)
SWITCH_LOSS = 0.15    # 切换损耗 15%

total_delay = 0
for rid, done, total in IN_PROGRESS:
    # 中断后需重新熟悉，估计损失已完成部分的 20%
    rework = done * 0.2
    total_delay += rework
    print(f'{rid}: 已完成 {done}/{total} 天，中断后预计返工 {rework:.1f} 天')

print(f'\n本次插队总代价 ≈ {total_delay:.1f} 人天 + 团队切换损耗')
print('结论：插队不是"加一个需求"，而是"让在做的变慢"')
PY
python3 interrupt.py
# 预期：给出返工天数量化
```

### 第 2 步：插队规则（提前定好）

| 类型 | 规则 |
| --- | --- |
| P0 线上故障 | 立即插，不商量 |
| 合规硬期限 | 换出等量工作，不增加总量 |
| 老板临时想法 | 进池子参与下轮排序 |
| 大客户定制 | 走定制通道，不占主产品容量 |

```bash
cat > interrupt_policy.md <<'MD'
# 插队政策（团队共识版）
1 只有 P0 故障可以无条件插队
2 其他插队必须"一进一出"，写明换出哪个
3 插队需记录：谁提、为什么、换出了什么
4 每迭代复盘插队次数，>2 次要查根因
MD
cat interrupt_policy.md
# 预期：四条可执行
```

### 第 3 步：排期沟通三句话

```text
"这期做 R-01 和 R-05，R-03 排到下期。"
"如果 R-03 必须这期，就要把 R-05 挪走，因为合规期限是 12/31。"
"我的判断依据是价值/成本与合规期限，需要的话我把打分表发你。"
```

| 说法 | 效果 |
| --- | --- |
| 只给结论 | 被质疑 |
| 结论 + 换出项 + 依据 | 可讨论 |

### 第 4 步：排期自检

```bash
cat > check.md <<'MD'
- [ ] 每迭代总量 ≤ 容量（含 buffer）
- [ ] 每个需求能一句话解释"为什么这个顺序"
- [ ] 大需求已拆分，第一小步能验证价值
- [ ] 插队有一进一出规则
- [ ] 有明确的"不做清单"
MD
cat check.md
# 预期：五项
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 迭代总是做不完 | 容量按 100% 算 | `capacity.py` |
| 团队总在切换 | 无插队规则 | `interrupt_policy.md` |
| 排序被质疑 | 无可解释依据 | `rank.py` 明细 |
| 大需求拖三迭代 | 未拆分 | `split_R06.md` |
| 做完没价值 | 只按紧急排 | 价值维度 |

## 六、五个坑

1. **按人天×人数算容量**
   现象：每期都延期。
   怎么避免：乘专注系数 + 留 buffer。

2. **紧急等于重要**
   现象：一直救火。
   怎么避免：四维打分。

3. **插队不记录**
   现象：不知道为什么延期。
   怎么避免：记录 + 复盘次数。

4. **大需求不拆**
   现象：三个月看不到结果。
   怎么避免：第一小步能验证。

5. **没有"不做清单"**
   现象：所有需求都"在路上"。
   怎么避免：明确拒绝并给理由。

## 七、本章要点与练习

**要点**

- 只按紧急排会导致永久救火；
- 四维打分：价值、成本、风险、紧急；
- 容量 = 人数×天数×专注×(1-buffer)；
- 插队有代价，必须"一进一出"；
- 大需求先做能验证价值的最小一步。

**练习**

1. 用 `reqs.csv` 录入你的 8 个需求，跑 `rank.py` 排序。
2. 用 `capacity.py` 算你团队每迭代真实容量。
3. 用 `schedule.py` 排出 3 个迭代，指出需拆分的需求。
4. 用 `interrupt.py` 算一次插队的返工代价。
5. 写一份你团队的插队政策（四条）。
