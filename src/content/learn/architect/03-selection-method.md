---
title: 第 3 章 · 选型方法论（手把手）
module: 入门篇
summary: 从团队规模、变更频率、一致性要求三个维度，在单体、模块化单体、微服务、事件驱动间取舍，并附选型打分表。本章给你一个可运行的选型打分器 + 一次"反例复盘"，让你下次选型能拿出依据而不是靠流行度。
minutes: 185
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要装软件**：Python 3 做打分与敏感性分析（"如果把团队规模改一下，结论还成立吗"）。



### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一个待选型场景 | 真实 |
| 团队与业务数据 | 人数、峰值、变更频率 |

```bash
python3 -V; mkdir -p ~/cn-lab/ar03 && cd ~/cn-lab/ar03
```


### 装法与发行版差异（Python 3 与 pip）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Python 3 | `yum install -y python3` | `dnf install -y python3` | 自带 | 自带 |
| 装 pip | `yum install -y python3-pip` | `dnf install -y python3-pip` | `apt install -y python3-pip` | `apt install -y python3-pip` |
| 建虚拟环境 | `python3 -m venv .venv` | 同左 | 先 `apt install -y python3-venv`，再 `python3 -m venv .venv` | 同 Ubuntu |
| 换国内源 | `pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 `python3` 是 3.6，`match`、`str.removeprefix` 等 3.9+ 语法不可用，要更高版本得装 SCL 或源码编译；Ubuntu 22.04 是 3.10、Debian 12 是 3.11，本章脚本都能直接跑。CentOS 7 源已进 vault，`yum` 报 `Cannot find a valid baseurl` 时把 `mirrorlist` 换成 `baseurl=https://vault.centos.org/7.9.2009/os/$basearch/`。

## 一、先弄懂：选型不是选技术，是选约束

### 三个决定性维度

| 维度 | 低 | 高 |
| --- | --- | --- |
| 团队规模 | 3 人能维护 | 20 人需解耦 |
| 变更频率 | 月级 | 日级 |
| 一致性要求 | 最终一致可接受 | 强一致必须 |

### 四种形态对照

| 形态 | 适合 | 代价 |
| --- | --- | --- |
| 单体 | 小团队、早期、变化快 | 后期耦合 |
| 模块化单体 | 中等团队、想保留拆分可能 | 需要自律 |
| 微服务 | 多团队、独立发布 | 运维复杂度高 |
| 事件驱动 | 异步解耦、削峰 | 一致性与排障难 |

### 一个残酷事实

```text
大多数团队的问题是"业务没跑通"，不是"架构不够先进"
上微服务后最常见的后果：发布更慢、故障更多、人更累
选型的默认答案应该是"更简单的那个"
```

## 二、动手 A：给候选方案打分

### 第 1 步：准备评分表

```bash
cat > score.py <<'PY'
# 权重（按你的场景改，总和 1）
W = {
    'dev_speed':   0.20,   # 早期交付速度
    'ops_cost':    0.25,   # 运维与排障成本（越高分越省心）
    'scalability': 0.20,   # 水平扩展能力
    'consistency': 0.15,   # 一致性保障
    'team_fit':    0.20,   # 与团队能力匹配
}

CANDIDATES = {
    '单体':       {'dev_speed': 5, 'ops_cost': 5, 'scalability': 2, 'consistency': 5, 'team_fit': 5},
    '模块化单体': {'dev_speed': 4, 'ops_cost': 4, 'scalability': 3, 'consistency': 5, 'team_fit': 4},
    '微服务':     {'dev_speed': 2, 'ops_cost': 2, 'scalability': 5, 'consistency': 3, 'team_fit': 2},
    '事件驱动':   {'dev_speed': 3, 'ops_cost': 2, 'scalability': 5, 'consistency': 2, 'team_fit': 2},
}

def total(scores):
    return sum(scores[k] * w for k, w in W.items())

ranked = sorted(((name, total(s)) for name, s in CANDIDATES.items()),
                key=lambda x: -x[1])
for name, s in ranked:
    print(f'{name:<10}{s:.2f}')
print('\n结论只对当前权重成立，权重必须来自真实约束')
PY
python3 score.py
# 预期：单体/模块化单体靠前（小团队场景）
```

| 维度 | 打分依据 |
| --- | --- |
| 交付速度 | 从需求到上线的天数 |
| 运维成本 | 需要几个人、几套监控 |
| 扩展性 | 峰值涨 10 倍怎么办 |
| 一致性 | 出错能否接受最终一致 |
| 团队匹配 | 有人维护过吗 |

### 第 2 步：做敏感性分析（结论稳不稳）

```bash
cat > sensitivity.py <<'PY'
BASE = {
    '单体':       {'dev_speed': 5, 'ops_cost': 5, 'scalability': 2, 'consistency': 5, 'team_fit': 5},
    '模块化单体': {'dev_speed': 4, 'ops_cost': 4, 'scalability': 3, 'consistency': 5, 'team_fit': 4},
    '微服务':     {'dev_speed': 2, 'ops_cost': 2, 'scalability': 5, 'consistency': 3, 'team_fit': 2},
}

def best(W):
    return max(BASE, key=lambda n: sum(BASE[n][k] * W[k] for k in W))

scenarios = {
    '小团队(5人)':  {'dev_speed': .2, 'ops_cost': .3, 'scalability': .1, 'consistency': .15, 'team_fit': .25},
    '中团队(20人)': {'dev_speed': .15,'ops_cost': .2, 'scalability': .25, 'consistency': .15, 'team_fit': .25},
    '大流量(10x)':  {'dev_speed': .1, 'ops_cost': .2, 'scalability': .4, 'consistency': .15, 'team_fit': .15},
}
for name, W in scenarios.items():
    print(f'{name:<12}最优 = {best(W)}')
print('\n如果三种场景结论都一样，说明这个决定很稳；如果不一样，说明你在赌未来')
PY
python3 sensitivity.py
# 预期：小团队选单体，大流量选微服务
```

### 第 3 步：把"为什么没选"写下来

```bash
cat > why_not.md <<'MD'
# 为什么没选微服务（2026-12）
1 团队 5 人，没有专职 SRE，运维成本承担不起
2 日活 2 万，单机 + 读写分离已够，扩展性不是当前瓶颈
3 业务规则还在快速变化，服务边界会反复改，拆了等于白拆
4 现在拆，发布速度会从每天 2 次降到每周 1 次
约定：当"单服务发布影响 >2 个团队"或"单表 >5000 万行"时重新评估
MD
cat why_not.md
# 预期：四条理由 + 一条重新评估的触发条件
```

## 三、动手 B：技术选型（组件级）

### 第 1 步：组件选型四问

| 问 | 不过关就别选 |
| --- | --- |
| 出了事谁修？ | 没人能修 = 不能选 |
| 有替代品吗？ | 唯一供应商风险 |
| 会锁定吗？ | 数据/协议能否迁出 |
| 社区/商业支持？ | 停更的别用 |

```bash
cat > component.py <<'PY'
cands = [
    {'name': 'Kafka',   'ops': 3, 'eco': 5, 'lockin': 4, 'team': 2, 'note': '重，需专人'},
    {'name': 'RabbitMQ','ops': 4, 'eco': 4, 'lockin': 4, 'team': 3, 'note': '够用'},
    {'name': 'Redis Stream','ops': 5,'eco': 4,'lockin': 2, 'team': 4, 'note': '已在用 Redis'},
]
for c in cands:
    s = c['ops'] * .3 + c['eco'] * .2 + c['lockin'] * .2 + c['team'] * .3
    print(f"{c['name']:<14}{s:.2f}  {c['note']}")
print('\n提醒：已存在的组件优先，少一个组件少一类故障')
PY
python3 component.py
# 预期：Redis Stream 得分高（因为在用）
```

### 第 2 步：一次"概念验证"的最小目标

```bash
cat > poc.md <<'MD'
# PoC 目标（不要做成半个生产系统）
- 验证 1 个关键假设：峰值 3000 msg/s 下积压是否可控
- 时间盒：2 天
- 成功判据：P99 消费延迟 <500ms，积压 10 万条能在 1 分钟内消化
- 失败就换方案，不"再调调参数看看"
- 产出：一份 1 页结论 + 数据
MD
cat poc.md
# 预期：一个假设、两天、明确判据
```

| 反模式 | 问题 |
| --- | --- |
| PoC 做全套功能 | 时间失控 |
| 没有判据 | 无法决策 |
| 失败后继续调 | 沉没成本 |

### 第 3 步：选型文档一页

```bash
cat > adr-selection.md <<'MD'
# 选型：消息中间件
## 约束
- 团队 5 人，已有 Redis 运维经验，无 Kafka 经验
- 峰值 3000 msg/s，允许秒级延迟
## 结论
用 Redis Stream（已部署，团队熟悉）
## 备选与理由
- Kafka：吞吐强但需专人，超出当前需求
- RabbitMQ：新引入一个组件，运维成本 +1
## 触发重新评估
- 峰值 >2 万 msg/s 或需要跨机房复制
MD
cat adr-selection.md
# 预期：四段
```

## 四、动手 C：反例复盘

### 第 1 步：一个真实的失败模式

```bash
cat > failure.py <<'PY'
timeline = [
    ('M1', '业务增长，团队从 5 → 8 人', ''),
    ('M2', '决定上微服务（对标大厂）', '无 ADR，无 PoC'),
    ('M3', '拆出 12 个服务', '边界按"技术层"拆，不是业务'),
    ('M4', '发布需要协调 5 个服务', '发布频率从日 2 次降到周 1 次'),
    ('M5', '跨服务查询变慢，加了 3 个聚合层', ''),
    ('M6', '故障排查从 10 分钟变 2 小时', '日志未统一'),
    ('M7', '回滚到模块化单体', ''),
]
for m, e, note in timeline:
    print(f'{m:<4}{e:<40}{note}')
print('\n教训：拆分的收益是"独立发布"，代价是"分布式复杂性"')
print('如果团队没有独立发布的需求，拆分只有代价')
PY
python3 failure.py
# 预期：七个月曲线
```

### 第 2 步：三条"什么时候该拆"的信号

| 信号 | 说明 |
| --- | --- |
| 发布互相阻塞 | 两个团队改同一代码库，天天冲突 |
| 扩容需求差异大 | 一个模块要 100 台，另一个只要 1 台 |
| 故障域需要隔离 | 一个模块挂了不能拖垮全部 |

### 第 3 步：选型自检

```bash
cat > check.md <<'MD'
- [ ] 权重来自真实约束（不是"我觉得重要"）
- [ ] 做过敏感性分析（换个团队规模结论会变吗）
- [ ] 写了"为什么不选另一个"
- [ ] 有触发重新评估的条件
- [ ] 优先复用已存在的组件
- [ ] PoC 有时间盒与判据
MD
cat check.md
# 预期：六项
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 选了最流行但运维扛不住 | 权重没考虑运维成本 | `score.py` |
| 拆完发布更慢 | 拆错边界 | `failure.py` |
| 半年后又换方案 | 没写触发条件 | `why_not.md` |
| PoC 做了两个月 | 无时间盒 | `poc.md` |
| 组件没人会修 | 未评估团队匹配 | 四问第一条 |

## 六、五个坑

1. **对标大厂**
   现象：选型超出团队能力。
   怎么避免：按自己约束打分。

2. **只算收益不算代价**
   现象：拆完更累。
   怎么避免：把运维成本权重调高。

3. **PoC 做成半个生产**
   现象：时间失控。
   怎么避免：一个假设、两天。

4. **没有退出条件**
   现象：错了也回不来。
   怎么避免：写重新评估触发点。

5. **为新技术而新技术**
   现象：多一个组件多一类故障。
   怎么避免：优先复用已有。

## 七、本章要点与练习

**要点**

- 选型 = 选约束：团队、变更频率、一致性；
- 打分权重要来自真实约束，并做敏感性分析；
- 必须写"为什么不选另一个"；
- 优先复用已存在的组件；
- PoC 一个假设、限定时间、明确判据。

**练习**

1. 用 `score.py` 给你的场景打分排序。
2. 用 `sensitivity.py` 看结论是否随团队规模变化。
3. 写一份 `why_not.md`，说明你没选某个流行方案的理由。
4. 给你的组件选型写一份 `adr-selection.md`。
5. 用 `failure.py` 复盘一次你见过的"过度拆分"。
