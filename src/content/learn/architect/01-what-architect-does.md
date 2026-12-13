---
title: 第 1 章 · 架构师是干什么的（手把手）
module: 入门篇
summary: 用城市交通规划做类比，讲清架构师做哪些结构性决策、和高级开发的差别，以及第一条架构决策记录怎么写。本章给你一个 ADR 模板 + 一个"结构性 vs 局部"判断脚本，让你把手上的一件事写成可评审的决策记录。
minutes: 170
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要装软件**：一个文档工具 + Python 3（判断决策类型、算变更成本）。



### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一件正在纠结的技术决策 | 真实 |
| 两个相关同事 | 对齐 |

```bash
python3 -V; mkdir -p ~/cn-lab/ar01/adr && cd ~/cn-lab/ar01
```


### 装法与发行版差异（Python 3 与 pip）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Python 3 | `yum install -y python3` | `dnf install -y python3` | 自带 | 自带 |
| 装 pip | `yum install -y python3-pip` | `dnf install -y python3-pip` | `apt install -y python3-pip` | `apt install -y python3-pip` |
| 建虚拟环境 | `python3 -m venv .venv` | 同左 | 先 `apt install -y python3-venv`，再 `python3 -m venv .venv` | 同 Ubuntu |
| 换国内源 | `pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 `python3` 是 3.6，`match`、`str.removeprefix` 等 3.9+ 语法不可用，要更高版本得装 SCL 或源码编译；Ubuntu 22.04 是 3.10、Debian 12 是 3.11，本章脚本都能直接跑。CentOS 7 源已进 vault，`yum` 报 `Cannot find a valid baseurl` 时把 `mirrorlist` 换成 `baseurl=https://vault.centos.org/7.9.2009/os/$basearch/`。

## 一、先弄懂：架构师管"结构"，不管"代码"

### 城市交通类比

```text
高级开发：把这条路修好（实现一个功能）
架构师：决定这条路该不该修、修几车道、和哪条路连、以后堵了怎么扩
修错了，后面所有车都得绕
```

### 结构性决策的五类

| 类型 | 例子 | 改起来多贵 |
| --- | --- | --- |
| 分层与边界 | 哪些模块能直接调数据库 | 极贵 |
| 数据归属 | 谁是某个数据的唯一主写方 | 极贵 |
| 技术选型 | 消息队列用哪个 | 贵 |
| 部署形态 | 单体 vs 微服务 | 贵 |
| 接口契约 | 同步还是异步、版本策略 | 中 |

### 架构师 vs 高级开发

| 维度 | 高级开发 | 架构师 |
| --- | --- | --- |
| 关注范围 | 一个模块/服务 | 系统与跨团队 |
| 成功标准 | 功能正确、性能达标 | 长期可演进、成本可控 |
| 产出 | 代码 + 设计 | 决策记录 + 约束 + 评审 |
| 时间尺度 | 一个迭代 | 一到三年 |

## 二、动手 A：判断"这件事该不该架构师管"

### 第 1 步：用三个问题过筛

```bash
cat > triage.py <<'PY'
def is_structural(reversible_cost, cross_team, affects_data):
    """reversible_cost: 1=一天内可回退 2=一周 3=一个月以上
       cross_team: 是否影响其他团队
       affects_data: 是否改变数据归属/格式"""
    score = 0
    score += {1: 0, 2: 1, 3: 2}[reversible_cost]
    score += 2 if cross_team else 0
    score += 2 if affects_data else 0
    if score >= 4:
        return '架构决策（要 ADR + 评审）'
    if score >= 2:
        return '技术决策（团队内评审即可）'
    return '实现细节（开发自主）'

cases = [
    ('订单服务改用异步下单', 3, True, True),
    ('列表页加缓存', 1, False, False),
    ('用户表拆出独立服务', 3, True, True),
    ('日志改成 JSON 格式', 2, False, True),
    ('换个 HTTP 客户端库', 1, False, False),
]
for name, rc, ct, ad in cases:
    print(f'{name:<22}{is_structural(rc, ct, ad)}')
PY
python3 triage.py
# 预期：前三个偏架构决策，后两个是实现细节
```

| 问题 | 是 → 上升为架构问题 |
| --- | --- |
| 三个月后改回来要多久？ | 超过一个月 |
| 会不会影响其他团队？ | 会 |
| 会不会改变数据归属？ | 会 |

### 第 2 步：用"三个如果"检验

```text
如果 6 个月后流量涨 10 倍，这个决策还成立吗？
如果团队从 5 人变 20 人，这个决策还成立吗？
如果这个组件要换掉，影响面有多大？
三个问题有一个答不上来，就需要写 ADR
```

## 三、动手 B：写第一条 ADR

### 第 1 步：ADR 模板（一页）

```bash
cat > adr/0001-template.md <<'MD'
# ADR-0001 标题（一句话说明决策）

- 状态：提议 / 已接受 / 已废弃 / 被 0005 取代
- 日期：2026-12-13
- 决策人：____（一人负责，不是委员会）
- 相关方：____

## 背景
（3–5 行：现在的痛点、约束、数据量、团队规模）

## 决策
（一句话：我们决定做 X）

## 备选方案与取舍
| 方案 | 优点 | 缺点 | 为什么不选 |
| A | | | |
| B | | | |

## 后果
- 正面：____
- 负面（必须写）：____
- 需要付出的成本：____

## 验证方式
（怎么知道这个决策是对的：指标/时间点）
MD
cat adr/0001-template.md
# 预期：七段，含"负面后果"
```

| 段 | 最容易漏 |
| --- | --- |
| 备选方案 | 只写选了哪个，不写为什么没选别的 |
| 负面后果 | 只写好处，半年后被翻旧账 |
| 验证方式 | 无法判断对错 |

### 第 2 步：填一个真实例子

```bash
cat > adr/0002-order-async.md <<'MD'
# ADR-0002 下单主流程改为异步

- 状态：提议
- 日期：2026-12-13
- 决策人：水野亚美
- 相关方：订单组、支付组、客服

## 背景
大促峰值下单 3000 TPS，同步调用库存+支付+通知，P99 达 4.2s，
超时导致重复下单投诉每周 12 起。团队 6 人，无专职中间件运维。

## 决策
下单主链路只做"落单 + 扣减库存"，通知与积分改为异步消息。

## 备选方案与取舍
| 方案 | 优点 | 缺点 | 为什么不选 |
| 保持同步 + 加机器 | 改动小 | 成本线性涨，P99 仍高 | 峰值不可控 |
| 全链路异步 | 吞吐最高 | 一致性问题多，客服难解释 | 团队经验不足 |
| 半异步（本方案） | 关键路径短、可回退 | 需引入消息中间件 | 选它 |

## 后果
- 正面：P99 预计降到 800ms，重复下单大幅减少
- 负面：通知可能延迟 1–3 秒；消息积压时需要告警
- 成本：引入 MQ（选型另开 ADR），约 5 人天

## 验证方式
上线两周看：P99 <1s、重复下单 <1 起/周、消息积压告警 0 次
MD
cat adr/0002-order-async.md
# 预期：能说服人，也能被反驳
```

### 第 3 步：ADR 质量自检

```bash
cat > adr_check.py <<'PY'
import glob, sys

need = ['状态', '背景', '决策', '备选方案', '后果', '验证方式']
bad = 0
for f in sorted(glob.glob('adr/*.md')):
    if 'template' in f:
        continue
    txt = open(f).read()
    miss = [n for n in need if n not in txt]
    has_neg = '负面' in txt
    if miss or not has_neg:
        bad += 1
        print(f'❌ {f} 缺:{miss} 含负面后果:{has_neg}')
    else:
        print(f'✅ {f}')
sys.exit(1 if bad else 0)
PY
python3 adr_check.py; echo "退出码=$?"
# 预期：0002 通过；若漏"负面"会被标出
```

## 四、动手 C：约束与评审

### 第 1 步：把决策变成"约束清单"

```bash
cat > constraints.md <<'MD'
# 由 ADR-0002 产生的约束（写进代码规范/评审清单）
1 下单接口禁止同步调用通知/积分服务
2 所有异步消息必须有：幂等键、重试上限、死信队列
3 消息积压 >1 万条必须告警
4 客服系统必须能查到"通知延迟中"的状态
MD
cat constraints.md
# 预期：四条，可检查
```

| 约束类型 | 例子 |
| --- | --- |
| 禁止型 | 不允许跨服务直连数据库 |
| 必须型 | 必须有幂等键 |
| 阈值型 | 积压 >1 万告警 |

### 第 2 步：评审会怎么开（架构评审）

```bash
cat > review.md <<'MD'
# 架构评审（45 分钟）
1 背景与约束（5 分钟，提 ADR 的人）
2 方案与备选（10 分钟）
3 关键风险逐条问（15 分钟）
   - 数据一致性怎么保证？
   - 出问题怎么回滚？
   - 容量上限是多少？
   - 谁来运维？
4 结论：接受 / 修改后再审 / 拒绝（5 分钟）
5 记录：ADR 状态更新 + 待办（10 分钟）
MD
cat review.md
# 预期：四问固定
```

### 第 3 步：算"变更成本"，说服别人别乱改结构

```bash
cat > cost.py <<'PY'
# 粗略估算结构性变更成本
def cost(services, teams, data_migration, downtime_hours):
    dev = services * 3          # 每个服务约 3 人天适配
    coord = teams * 2           # 每团队 2 人天协调
    mig = 10 if data_migration else 0
    risk = downtime_hours * 2   # 停机风险折算
    return dev + coord + mig + risk

print('拆分用户表为独立服务:', cost(4, 3, True, 2), '人天')
print('列表页加缓存:', cost(1, 1, False, 0), '人天')
print('\n结论：结构变更的成本是局部改动的 5–10 倍，所以要写 ADR 慢一点想清楚')
PY
python3 cost.py
# 预期：两数量级差
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 半年后同一问题反复讨论 | 没有 ADR | `adr/` 目录 |
| 决策只有好处没有代价 | 没写负面后果 | ADR "后果"段 |
| 改了又改回去 | 没评估可逆性 | `triage.py` |
| 没人遵守约定 | 决策没变成约束 | `constraints.md` |
| 评审变成辩论 | 无固定四问 | `review.md` |

## 六、五个坑

1. **把实现细节当架构**
   现象：什么都要评审，团队被拖慢。
   怎么避免：先过三问筛。

2. **ADR 只写结论**
   现象：后人不知道为什么。
   怎么避免：备选方案 + 取舍。

3. **不写负面后果**
   现象：出问题时被质疑"你当初没说"。
   怎么避免：负面必写。

4. **决策不落成约束**
   现象：代码里照样违规。
   怎么避免：写进评审清单。

5. **架构师替开发写代码**
   现象：两头都做不好。
   怎么避免：管结构与边界。

## 七、本章要点与练习

**要点**

- 架构师管结构性决策，不管实现细节；
- 三问筛：可逆性、跨团队、数据归属；
- ADR 七段，必须有备选与负面后果；
- 决策要落成可检查的约束；
- 结构变更成本是局部改动的数倍，值得慢想。

**练习**

1. 用 `triage.py` 给手上 5 件事分类。
2. 用 `adr/0001-template.md` 写你的第一条 ADR。
3. 跑 `adr_check.py`，补齐缺的段落。
4. 把 ADR 落成 4 条约束清单。
5. 用 `cost.py` 估算一次结构变更的人天，说服一次"别急着拆"。
