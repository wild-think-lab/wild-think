---
title: 第 7 章 · 向上汇报与资源争取（手把手）
module: 进阶篇
summary: 按结论、依据、风险、要什么的一页纸汇报，风险早说并带方案给选项，要资源时讲清代价与可选路径。本章用一份一页纸模板 + 一个周报生成脚本 + 一个坏消息汇报脚本 + 一个资源申请的三选项对比表，把"汇报像流水账"改成"三句话说完、带决定"。
minutes: 190
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要装软件**：Python 3 标准库，**不用 Docker**；脚本把日报 CSV 汇总成一页纸。



### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一周的工作记录 | 5–15 条 |
| 一个要资源的事 | 真实 |
| 一个终端 | 跑脚本 |

```bash
python3 -V
mkdir -p ~/cn-lab/tl07 && cd ~/cn-lab/tl07
```


### 装法与发行版差异（Python 3 与 pip）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Python 3 | `yum install -y python3` | `dnf install -y python3` | 自带 | 自带 |
| 装 pip | `yum install -y python3-pip` | `dnf install -y python3-pip` | `apt install -y python3-pip` | `apt install -y python3-pip` |
| 建虚拟环境 | `python3 -m venv .venv` | 同左 | 先 `apt install -y python3-venv`，再 `python3 -m venv .venv` | 同 Ubuntu |
| 换国内源 | `pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 `python3` 是 3.6，`match`、`str.removeprefix` 等 3.9+ 语法不可用，要更高版本得装 SCL 或源码编译；Ubuntu 22.04 是 3.10、Debian 12 是 3.11，本章脚本都能直接跑。CentOS 7 源已进 vault，`yum` 报 `Cannot find a valid baseurl` 时把 `mirrorlist` 换成 `baseurl=https://vault.centos.org/7.9.2009/os/$basearch/`。

## 一、先弄懂：上级要的是"决定点"

### 汇报的四段结构

| 段 | 内容 | 常见错误 |
| --- | --- | --- |
| 结论 | 现在什么状态、我建议什么 | 从"本周我做了…"开始 |
| 依据 | 2–3 个数字或事实 | 堆过程 |
| 风险 | 最可能出问题的一两件 | 只报好消息 |
| 要什么 | 需要对方做的决定或给的资源 | 含糊说"支持一下" |

### 上级的三个问题

```text
1 现在要不要我做决定？（要/不要）
2 有没有我不知道的风险？
3 你需要我做什么，什么时候？
三句答不完，就是汇报不合格
```

### 坏消息的原则

| 原则 | 说明 |
| --- | --- |
| 早说 | 越早越有腾挪空间 |
| 带方案 | 至少两个选项 + 你的建议 |
| 说影响 | 时间/范围/成本三选一 |

## 二、动手 A：写一页纸周报

### 第 1 步：收集一周事实

```bash
cat > daily.csv <<'CSV'
date,type,item,value,status
12-09,delivery,导出重构一期上线,P95 1.2s→620ms,done
12-09,risk,索引变更窗口未确认,,blocked
12-10,delivery,缓存改造灰度 10%,命中率 86%,done
12-10,risk,压测机不足 3 台,,watch
12-11,delivery,异步化改造完成 60%,,doing
12-12,incident,P2 消息积压 8 分钟,MTTR 8min,closed
12-13,delivery,季度规划初稿,3 个方向,done
CSV
cat daily.csv
# 预期：7 条，含 delivery/risk/incident
```

### 第 2 步：生成一页纸

```bash
cat > weekly.py <<'PY'
import csv, collections

rows = list(csv.DictReader(open('daily.csv')))
done = [r for r in rows if r['status'] == 'done']
doing = [r for r in rows if r['status'] == 'doing']
risks = [r for r in rows if r['status'] in ('blocked', 'watch')]
inc = [r for r in rows if r['type'] == 'incident']

print('## 结论')
print(f'本周交付 {len(done)} 项，进行中 {len(doing)} 项，风险 {len(risks)} 项，故障 {len(inc)} 次。')
print('建议：下周优先解索引窗口阻塞，否则 M2 里程碑推迟 2 天。\n')

print('## 依据')
for r in done:
    print(f"- {r['date']} {r['item']}（{r['value']}）")

print('\n## 风险')
for r in risks:
    print(f"- [{r['status']}] {r['item']}")

print('\n## 要什么')
for r in risks:
    if r['status'] == 'blocked':
        print(f"- 请帮忙协调：{r['item']}（本周三前需答复）")
print('- 其余无需决定，按计划推进。')
PY
python3 weekly.py
# 预期：四段齐全，且"要什么"有明确决定点
```

| 检查 | 不合格的样子 |
| --- | --- |
| 第一行是状态与建议 | "本周我做了…" |
| 依据有数字 | "进展顺利" |
| 风险点名 | "没有什么问题" |
| 要什么可执行 | "希望多支持" |

### 第 3 步：压缩到三句话

```bash
cat > three.py <<'PY'
lines = [
    '结论：M2 需推迟 2 天，原因是索引窗口未定；其余按计划。',
    '风险：压测机只有 3 台，3000 QPS 压不满，数据会偏乐观。',
    '要你做：周三前帮我定 DBA 窗口，或批准降级为分段压测。',
]
for i, l in enumerate(lines, 1):
    print(f'{i}. {l}')
print('\n自检：三句能否独立看懂？不能就说明缺背景，补一句"是什么事"')
PY
python3 three.py
# 预期：三句，每句带决定点
```

## 三、动手 B：坏消息怎么报

### 第 1 步：三种坏消息的模板

| 类型 | 句式 |
| --- | --- |
| 延期 | 原定 X 完成，现在预计 Y，差 N 天；原因…；选项 A/B |
| 事故 | 影响 N 分钟/M 用户；已恢复；根因初判…；复盘时间… |
| 做不到 | 需求 Z 在现有条件下做不到；除非…；建议替代方案… |

```bash
cat > badnews.py <<'PY'
CASES = [
    dict(kind='延期', text='原定 12-20 上线灰度，现在预计 12-22，差 2 天。'
                          '原因：索引窗口未定 + 异步化联调返工一次。'
                          '选项 A：22 号上，风险低；选项 B：20 号只上缓存部分，异步化延后。'),
    dict(kind='事故', text='12-12 14:20–14:28 消息积压，影响下单 8 分钟。已恢复。'
                          '根因初判：消费端线程池被慢查询占满。'
                          '复盘定在 12-15，输出改进三条。'),
    dict(kind='做不到', text='导出支持 100 万行实时导出做不到（当前架构 10 万行已 8 秒）。'
                            '除非改成异步任务 + 下载链接。建议按异步方案做，工期 5 人天。'),
]
for c in CASES:
    print(f'== {c["kind"]} ==\n{c["text"]}\n')
print('检查：每段是否含 时间/影响/原因/选项 四要素')
PY
python3 badnews.py
# 预期：三段都含四要素
```

### 第 2 步：糟糕说法 vs 好说法

```bash
cat > compare.py <<'PY'
PAIRS = [
    ('出了点问题，可能要延期', '12-20 的灰度要推到 12-22（差 2 天），原因是索引窗口未定；要么等窗口，要么先只上缓存'),
    ('服务器挂了，正在查', '14:20 起下单报错，影响约 8 分钟，已恢复；根因初判消费线程池耗尽，复盘 12-15 给结论'),
    ('这个需求做不了', '实时导出 100 万行在当前架构做不到（10 万行已 8 秒）；建议改异步导出，5 人天'),
]
for bad, good in PAIRS:
    print(f'❌ {bad}')
    print(f'✅ {good}\n')
PY
python3 compare.py
# 预期：三组对照
```

### 第 3 步：坏消息的时机纪律

| 时机 | 说明 |
| --- | --- |
| 确认后 1 小时内 | 不要等"想好再说" |
| 先口头后书面 | 口头争取理解，书面留痕 |
| 复盘前先给结论 | 别让上级在会上第一次听说 |

## 四、动手 C：要资源

### 第 1 步：三选项对比（永远给选择）

```bash
cat > ask.csv <<'CSV'
option,desc,cost,benefit,risk,recommend
A 加 2 人,补 2 名中级开发 3 个月,+60 人天成本,M2/M3 均按期,招聘周期 4 周可能来不及,no
B 砍范围,异步化延到下季，本季只做缓存+索引,0,核心指标达成 70%,大促峰值仍有风险,yes
C 借调 1 人 + 外包压测,借调 1 人 6 周 + 外包压测 2 周,+15 人天,关键路径赶上,借调影响对方团队,备选
CSV
cat ask.csv
# 预期：3 个选项，1 个推荐
```

### 第 2 步：给资源申请加"不要会怎样"

```bash
cat > ask.py <<'PY'
import csv

rows = list(csv.DictReader(open('ask.csv')))
print(f"{'选项':<22}{'成本':<10}{'收益':<18}{'主要风险':<20}{'推荐'}")
for r in rows:
    print(f"{r['option']:<22}{r['cost']:<10}{r['benefit']:<18}{r['risk']:<20}{r['recommend']}")

print('\n不批的后果（必须写）：')
print('- 若维持现状：大促峰值预计 1200 QPS 打满，按历史曲线有 40% 概率触发限流')
print('- 影响：下单失败率预计 3–5%，对应每小时约 200 单')
print('\n原则：成本/收益/风险/不批后果 四件齐全，让上级做选择题而不是问答题')
PY
python3 ask.py
# 预期：三选项 + 不批后果
```

### 第 3 步：汇报后跟进

```bash
cat > follow.md <<'MD'
# 汇报跟进
| 日期 | 汇报对象 | 决定点 | 答复 | 下一步 |
| 12-14 | 技术总监 | DBA 窗口由谁协调 | 待答复 | 12-16 前无答复则升级到 VP |
| 12-14 | 产品负责人 | 是否接受砍范围 | 接受 B | 改里程碑，通知测试 |
MD
cat follow.md
# 预期：每条有答复与下一步
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 汇报被打断问"所以呢" | 没先给结论 | 第一行是不是状态/建议 |
| 上级总问细节 | 依据不够 | 有没有 2–3 个数字 |
| 出事被追责"怎么不早说" | 坏消息拖了 | 确认后 1 小时内报了吗 |
| 要资源总被拒 | 只讲要什么没讲代价 | `ask.csv` 四列 |
| 汇报完没下文 | 没有决定点与跟进 | `follow.md` |
| 周报写成流水账 | 按时间罗列 | `weekly.py` 四段 |

## 六、五个坑

1. **从过程讲起**
   现象：三句内听不到结论。
   怎么避免：结论、依据、风险、要什么。

2. **只报好消息**
   现象：风险爆在你没说过的地方。
   怎么避免：风险单独一段。

3. **坏消息等想清楚再说**
   现象：错过处置窗口。
   怎么避免：1 小时内先口头。

4. **要资源只讲困难**
   现象：被当成抱怨。
   怎么避免：三选项 + 不批后果。

5. **汇报完不跟进**
   现象：决定悬空。
   怎么避免：决定点 + 答复 + 下一步。

## 七、本章要点与练习

**要点**

- 汇报四段：结论、依据、风险、要什么；
- 三句话答不完就是不合格；
- 坏消息早说、带方案、说影响；
- 要资源给三个选项，写清不批的后果；
- 每个决定点都要跟进答复。

**练习**

1. 用 `daily.csv` 记一周，跑 `weekly.py` 出一页纸。
2. 用 `three.py` 把本周汇报压成三句话。
3. 用 `badnews.py` 写一次延期汇报与一次事故汇报。
4. 用 `ask.csv` 为你要的资源做三选项对比，跑 `ask.py`。
5. 用 `follow.md` 跟踪每个决定点直到有答复。
