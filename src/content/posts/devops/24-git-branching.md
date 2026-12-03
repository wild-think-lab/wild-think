---
title: 分支策略：GitFlow 为什么在很多团队"玩不动"
description: 三种策略的适用条件、trunk-based 的前提、发布分支与热修，以及五个"分支越管越乱"的原因。
date: 2025-12-22
tags: [DevOps,Git,协作]
---

### 起因：小团队照抄 GitFlow，分支越管越乱

分支模型是团队协作方式的投影，不是越复杂越专业。早期团队把 GitFlow 整套搬过来，长期分支、release 分支、hotfix 来回合，最后冲突常态化、发布像走钢丝。这篇对比三种主流策略，说明各自适合什么团队、成本在哪，以及小团队务实的折中做法。

| 策略 | 分支 | 适合 |
| --- | --- | --- |
| GitFlow | main/develop/feature/release/hotfix | 有版本发布节奏、多渠道（App） |
| Trunk-Based | main + 短命分支 | 持续交付、Web/SaaS |
| GitHub Flow | main + feature + PR | 中小团队、简单 |

### 分支模型、团队规模与主要代价

| 分支模型 | 适合的团队规模 | 主要代价 |
| --- | --- | --- |
| GitFlow | 发布节奏固定、需要多渠道版本的中大型团队 | main/develop 两条长期分支，合并冲突常态化；release 与 develop 两处修 bug；hotfix 要同时合回 main 与 develop，容易漏 |
| Trunk-Based | 持续交付的 Web/SaaS 团队，CI 成熟、测试覆盖充分 | 强依赖自动化测试、功能开关与快速回滚能力，否则主干长期不可发布 |
| GitHub Flow | 中小团队、需求迭代简单、PR 驱动评审 | 对复杂版本线（灰度、补丁发布）表达能力不足，需要额外约定 release/hotfix |

GitFlow 的三个成本：

```
① 两条长期分支（main/develop）→ 合并冲突常态化
② release 分支存在期间 → 两处修 bug（release 与 develop）
③ hotfix 要同时合并回 main 与 develop（容易漏）
```

**"release 上修了但 develop 没修"** → 下个版本 bug 复现（经典事故）。

Trunk-Based 的前提：

```
① 有自动化测试（否则主干不能随时发布）
② 有功能开关（未完成的功能不上线）
③ 有快速回滚能力
④ 分支存活 < 1–2 天
```

**"没有 CI 强行 trunk-based"** → 主干长期不可发布。

一个"务实"的组合：

```
main（随时可发布）
├── feature/xxx（短命，PR 合入）
├── release/1.4（发布窗口期保留）
└── hotfix/1.4.1（从 release 拉，修完合回 main 与 release）
```

### 分支寿命、合并成本与评审队列

分支寿命与合并成本大致成正比：feature 分支拖得越久，主干上别人的改动越多，合并时冲突面越大，冲突解决往往等于重写。控制分支寿命比纠结模型更有效，**"feature 分支不超过 2 天"** 是减少冲突最有效的手段。release 分支与 hotfix 是两个例外：它们本身只存在于发布窗口期，不承担日常迭代，合并路径要单独约定清楚。

评审队列要看 PR 大小：1000 行的 PR 基本没人能认真 review，评审堆积之后分支只能继续拖长。PR 的四个要求：

```
① 小而聚焦（< 400 行改动）
② 有描述（改了什么、为什么、怎么验证）
③ 有测试（至少覆盖关键路径）
④ 有 review（至少一人，关键模块两人）
```

五个"分支越管越乱"的典型：

**① 长期存在的 feature 分支**

```
3 个月的分支 → 合并时全是冲突（等于重写）
```

**② 直接在 main 上改**

```
没有 review → 出问题无法定位"哪次改的"
```

**③ develop 与 main 长期分叉**

```
每次发布都是一次"大批量合并"（风险集中）
```

**④ 用分支区分环境**

```
dev 分支 = 测试环境，main = 生产
→ 环境与代码耦合，回滚困难
```

**"用分支管环境"** 是反模式（应该用部署流水线管环境）。

**⑤ 没有"分支命名与清理规范"**

```
几百个 stale 分支 → 不知道哪些能删
```

### 发布与热修

release 分支只在发布窗口期保留，hotfix 从 release 拉出，修完先合回 release 打标签，再补合 main，避免漏合。

```bash
# 从 release 拉热修
git switch -c hotfix/1.4.1 release/1.4
# 修完
git commit -am "fix: null check"
git switch release/1.4 && git merge --no-ff hotfix/1.4.1
git tag -a v1.4.1 -m "hotfix 1.4.1"
git push --follow-tags
# 别忘了合回 main
git switch main && git merge --no-ff hotfix/1.4.1
```

**"tag 与分支同时打"** 才能保证"发布可追溯"。看分支分叉与跟踪状态，可以用：

```bash
# 最近 20 条提交的分支图
git log --graph --oneline --decorate -20
# 各本地分支的上游跟踪，以及落后/领先提交数
git branch -vv
```

### 分支卫生与清理

```bash
# 已合并到 main 的分支（可删）
git branch --merged main | grep -v main
# 最后提交时间
git for-each-ref --sort=-committerdate refs/heads \
  --format='%(committerdate:short) %(refname:short)'
```

**"每月清理一次已合并分支"**。检查清单：

```
□ 分支策略与交付模式匹配
□ feature 分支短命（< 2 天）
□ main 随时可发布
□ release 分支有明确生命周期
□ hotfix 合回 main（不漏）
□ tag 规范（语义化版本）
□ 不用分支区分环境
□ 有分支命名规范
□ 定期清理 stale 分支
□ PR 小而聚焦 + 有描述
□ review 覆盖关键模块
```

### 本章要点

- 分支模型是协作方式的投影：GitFlow 适合固定版本节奏的中大型团队，中小团队和持续交付场景优先 trunk-based 或 GitHub Flow
- 分支寿命是合并成本的主要来源，feature 分支控制在 1–2 天内冲突最少；release 与 hotfix 作为例外单独约定合并路径
- review 质量取决于 PR 大小，单 PR 控制在 400 行内、有描述与测试，评审队列才不会堆积
- hotfix 必须同时合回发布分支与 main 并打 tag，漏合是"下个版本 bug 复现"的经典原因
- 环境应由部署流水线管理，不用 dev/main 分支区分；已合并分支定期清理，保持仓库可导航
