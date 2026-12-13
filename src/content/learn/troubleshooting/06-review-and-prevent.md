---
title: 故障之后：复盘、防再发与知识沉淀（手把手）
module: 熟练篇
summary: 从"复盘会开成追责会，下次照样犯"讲起，先讲清无责复盘的结构与"三问法"，再动手用一份真实故障数据写出完整复盘单、把改进项拆成可验收任务、建立故障知识库条目并用脚本做一次"防再发自检"。
minutes: 160
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：全章 Python 标准库 + Markdown 文件，**不需要任何协作工具**。

| 系统 | Python | 说明 |
| --- | --- | --- |
| Rocky 9/8 | 3.9+ | 推荐 |
| CentOS 7 | `yum install -y python3` | 可用 |
| Ubuntu/Debian | 3.10+ | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 生成与自检 |
| 编辑器 | 写复盘单 |

```bash
python3 -V; mkdir -p ~/cn-lab/ts6 && cd ~/cn-lab/ts6
# 预期：Python 3.9+
```

### 装法与发行版差异（排查工具集）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 系统指标 | `yum install -y sysstat`（`sar`/`iostat`） | `dnf install -y sysstat` | `apt install -y sysstat` | 同 Ubuntu |
| IO/进程 | `yum install -y iotop` | `dnf install -y iotop` | `apt install -y iotop` | 同 Ubuntu |
| 系统调用 | `yum install -y strace` | `dnf install -y strace` | `apt install -y strace` | 同 Ubuntu |
| 性能分析 | `yum install -y perf` | `dnf install -y perf` | `apt install -y linux-tools-common linux-tools-generic` | `apt install -y linux-perf` |

> **EOL 坑**：Ubuntu/Debian 的 `perf` 包名与内核版本绑定，装不上时用 `linux-tools-$(uname -r)`；CentOS 7 的 `sar` 默认只保留 7 天数据，要改 `/etc/sysconfig/sysstat` 里的 `HISTORY`。

## 一、先弄懂：复盘的三层价值

### 三层

| 层 | 产出 | 谁看 |
| --- | --- | --- |
| 事实层 | 时间线、影响面 | 当事团队 |
| 机制层 | 为什么系统允许它发生 | 技术 lead |
| 资产层 | 知识库、检查项、自动化 | 全团队 |

### 无责复盘的四条

| 规则 | 说明 |
| --- | --- |
| 对事不对人 | 不问"谁干的"，问"什么让它可能发生" |
| 假设善意 | 当时的信息下，决定是合理的 |
| 聚焦系统 | 流程、监控、默认值 |
| 可行动 | 每条结论对应一条改进项 |

### 三问法

```text
1 为什么没提前发现？（监控/巡检缺口）
2 为什么没能更快止损？（流程/预案缺口）
3 为什么系统允许这个错误发生？（设计/默认值缺口）
```

### 改进项的四要素

| 要素 | 例子 |
| --- | --- |
| 动作 | 加"证书剩余 30 天"告警 |
| 责任人 | 水野亚美 |
| 截止 | 12-20 |
| 验收 | 告警在测试环境触发一次 |

## 二、动手 A：先有一份可靠的事实

### 第 1 步：造一次故障的原始记录

```bash
cat > incident.json <<'JSON'
{
  "id": "INC-2026-1213-01",
  "title": "证书过期导致网关 502",
  "start": "2026-12-13T02:10:00+08:00",
  "detected": "2026-12-13T02:26:00+08:00",
  "mitigated": "2026-12-13T02:41:00+08:00",
  "resolved": "2026-12-13T03:05:00+08:00",
  "severity": "P1",
  "impact": {"users": 18000, "requests": 420000, "revenue_loss": 0},
  "events": [
    {"ts": "2026-12-13T02:10:00+08:00", "who": "监控", "what": "网关 502 比例从 0.1% 升至 37%"},
    {"ts": "2026-12-13T02:26:00+08:00", "who": "值班", "what": "告警触发，开始排查"},
    {"ts": "2026-12-13T02:31:00+08:00", "who": "值班", "what": "curl 网关报 x509 expired"},
    {"ts": "2026-12-13T02:36:00+08:00", "who": "值班", "what": "确认网关证书 02:08 过期"},
    {"ts": "2026-12-13T02:41:00+08:00", "who": "值班", "what": "热更新证书，502 回落"},
    {"ts": "2026-12-13T03:05:00+08:00", "who": "值班", "what": "全链路验证通过，解除"}
  ]
}
JSON
python3 -c "
import json
d=json.load(open('incident.json'))
print(d['title'], d['severity'], '影响用户', d['impact']['users'])
"
# 预期：能读出标题、级别、影响
```

### 第 2 步：算三个关键时长

```bash
cat > durations.py <<'PY'
import json, datetime

d = json.load(open('incident.json'))
f = lambda s: datetime.datetime.fromisoformat(s)
start, det, mit, res = f(d['start']), f(d['detected']), f(d['mitigated']), f(d['resolved'])

def mins(a, b): return (b - a).total_seconds() / 60

print(f'发现延迟（MTTD）: {mins(start, det):.0f} 分钟')
print(f'止血时长（MTTM）: {mins(det, mit):.0f} 分钟')
print(f'总恢复时长（MTTR）: {mins(start, res):.0f} 分钟')
print(f'影响窗口: {mins(start, res):.0f} 分钟，涉及 {d["impact"]["requests"]:,} 请求')
PY
python3 durations.py
# 预期：MTTD 16 分钟，MTTM 15 分钟，MTTR 55 分钟
```

| 指标 | 本次 | 目标 |
| --- | --- | --- |
| MTTD | 16min | < 5min |
| MTTM | 15min | < 10min |
| MTTR | 55min | < 30min |

## 三、动手 B：写一份能落地的复盘单

### 第 1 步：按结构填写

```bash
cat > postmortem.md <<'MD'
# INC-2026-1213-01 证书过期导致网关 502

## 一句话
网关证书在 02:08 到期，02:10 起 502 升至 37%，02:41 热更新恢复。

## 影响
- 用户：约 1.8 万，持续 55 分钟
- 请求：42 万次失败
- 收入：无直接损失（夜间低峰）

## 时间线
| 时间 | 事件 |
| --- | --- |
| 02:08 | 证书到期（无人知晓） |
| 02:10 | 502 开始上升 |
| 02:26 | 告警触发（延迟 16 分钟） |
| 02:31 | 定位到 x509 expired |
| 02:41 | 热更新完成 |
| 03:05 | 全链路验证通过 |

## 三问
1 为什么没提前发现？
   - 无"证书剩余天数"指标；到期前无提醒。
2 为什么没能更快止血？
   - 值班手册没写"证书热更新"步骤，现场查文档花了 5 分钟。
3 为什么系统允许它发生？
   - 证书由人工年度续期，无自动化；默认有效期 1 年，无到期看板。

## 做对了什么
- 值班先 curl 复现，未盲目重启
- 热更新而非重启，缩短恢复时间

## 改进项
| # | 动作 | 责任人 | 截止 | 验收 |
| --- | --- | --- | --- | --- |
| 1 | 证书剩余天数指标 + 30 天告警 | 水野亚美 | 12-20 | 测试环境触发一次 |
| 2 | 值班手册补"证书热更新"三步 | 火野丽 | 12-16 | 手册评审通过 |
| 3 | 证书自动续期（ACME/脚本） | 木野真琴 | 12-31 | 续期演练成功 |
| 4 | 网关证书纳入变更记录 | 爱野美奈子 | 12-18 | 变更表可查 |
MD
cat postmortem.md
# 预期：八段齐全，改进项四要素完整
```

### 第 2 步：检查复盘质量（自查脚本）

```bash
cat > review_check.py <<'PY'
import re, sys

text = open('postmortem.md', encoding='utf-8').read()
checks = {
    '有时间线': '## 时间线' in text,
    '有影响量化': bool(re.search(r'\d+\s*万|\d{3,}', text)),
    '有三问': text.count('为什么') >= 3,
    '改进项有责任人': text.count('|') > 20,
    '改进项有截止': bool(re.search(r'12-\d{2}', text)),
    '改进项有验收': '验收' in text,
    '没有追责表述': not re.search(r'疏忽|不负责任|失误导致', text),
}
for k, v in checks.items():
    print(('✅' if v else '❌'), k)
print('通过', sum(checks.values()), '/', len(checks))
sys.exit(0 if all(checks.values()) else 1)
PY
python3 review_check.py; echo "退出码=$?"
# 预期：7 项全通过
```

| 不合格信号 | 说明 |
| --- | --- |
| 时间线只有三个点 | 事实不足 |
| 改进项写"加强意识" | 不可验收 |
| 出现人名+失误 | 追责化 |
| 没有"做对了什么" | 只否定，团队抵触 |

### 第 3 步：把改进项变成可跟踪任务

```bash
cat > actions.json <<'JSON'
[
  {"id": 1, "action": "证书剩余天数告警", "owner": "水野亚美", "due": "2026-12-20", "status": "doing", "verify": "测试环境触发"},
  {"id": 2, "action": "值班手册补热更新", "owner": "火野丽", "due": "2026-12-16", "status": "done", "verify": "评审通过"},
  {"id": 3, "action": "证书自动续期", "owner": "木野真琴", "due": "2026-12-31", "status": "todo", "verify": "续期演练"},
  {"id": 4, "action": "证书纳入变更记录", "owner": "爱野美奈子", "due": "2026-12-18", "status": "todo", "verify": "变更表可查"}
]
JSON
cat > track.py <<'PY'
import json, datetime

acts = json.load(open('actions.json'))
today = datetime.date(2026, 12, 13)
for a in acts:
    due = datetime.date.fromisoformat(a['due'])
    overdue = due < today and a['status'] != 'done'
    print(f"#{a['id']} {a['action']:<16}{a['owner']:<8}{a['due']} {a['status']:<6}"
          f"{'⚠️ 逾期' if overdue else ''}")
done = sum(1 for a in acts if a['status'] == 'done')
print(f'完成 {done}/{len(acts)}')
PY
python3 track.py
# 预期：能看出逾期与完成率
```

## 四、动手 C：知识沉淀与防再发

### 第 1 步：写一条可检索的知识库条目

```bash
mkdir -p kb
cat > kb/INC-2026-1213-01.md <<'MD'
# 症状：网关 502 骤升，curl 报 x509 expired

## 一分钟判断
1 curl -Iv https://gateway/ 看是否 x509
2 openssl s_client -connect gateway:443 2>/dev/null | openssl x509 -noout -dates
3 对比当前时间

## 处置
- 热更新：替换证书文件 + reload（不要重启整个网关）
- 验证：curl 200 + 502 比例回落

## 根因模式
证书人工续期 + 无到期监控 + 无到期提醒

## 关联
- 同类：kubelet 证书、etcd 证书、内部 mTLS
- 预防：所有证书纳入同一张到期看板
MD
cat kb/INC-2026-1213-01.md | head -5
# 预期：条目含症状/判断/处置/根因/关联五段
```

### 第 2 步：把单次教训升级为检查项

```bash
cat > checklist.md <<'MD'
# 上线前证书检查（新增）
- [ ] 证书剩余有效期 > 90 天
- [ ] 到期告警已配置（30 天/7 天两级）
- [ ] 续期方式已写入值班手册
- [ ] 续期演练至少一次
- [ ] 证书变更纳入变更记录
MD
cat checklist.md
# 预期：五条可直接进发布检查单
```

### 第 3 步：防再发的四个层次

| 层 | 手段 | 例子 |
| --- | --- | --- |
| 检测 | 监控告警 | 剩余 30 天告警 |
| 阻止 | 流水线卡点 | 证书 < 30 天禁止发布 |
| 自动化 | 自动续期 | ACME |
| 设计 | 默认安全 | 短周期证书 + 自动轮换 |

```bash
cat > layers.py <<'PY'
layers = [
    ('检测', '剩余 30 天告警', '1 天'),
    ('阻止', 'CI 检查证书有效期', '3 天'),
    ('自动化', 'ACME 自动续期', '1 周'),
    ('设计', '短周期证书 + 自动轮换', '1 月'),
]
for name, how, effort in layers:
    print(f'{name:<6}{how:<24}投入 {effort}')
print('建议：先做检测（当天），再做自动化（一周），设计层随架构演进。')
PY
python3 layers.py
# 预期：四层与投入排序清晰
```

### 第 4 步：复盘的复利——季度回看

| 回看项 | 问题 |
| --- | --- |
| 改进项闭环率 | 是否 > 80% |
| 同类故障 | 是否复发 |
| MTTD/MTTR 趋势 | 是否下降 |
| 知识库命中 | 排障是否先查库 |

```bash
cat > quarterly.py <<'PY'
incidents = [
    {'id': 'INC-01', 'type': 'cert', 'mttd': 16, 'mttm': 15, 'actions_done': 2, 'actions_total': 4},
    {'id': 'INC-02', 'type': 'pool', 'mttd': 8, 'mttm': 12, 'actions_done': 3, 'actions_total': 3},
    {'id': 'INC-03', 'type': 'cert', 'mttd': 4, 'mttm': 6, 'actions_done': 2, 'actions_total': 2},
]
print('同类复发:', len([i for i in incidents if i['type'] == 'cert']) - 1, '次（cert）')
print('平均 MTTD: %.1f 分钟' % (sum(i['mttd'] for i in incidents)/len(incidents)))
print('改进闭环率: %.0f%%' % (sum(i['actions_done'] for i in incidents)
                             / sum(i['actions_total'] for i in incidents) * 100))
PY
python3 quarterly.py
# 预期：能看出"同类第二次 MTTD 明显下降"= 沉淀有效
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 复盘会吵架 | 追责化 | 是否出现人名+失误 |
| 改进项永远进行中 | 无验收标准 | 四要素是否齐 |
| 同类故障复发 | 只做检测层 | 是否到自动化/设计层 |
| 排障仍从零开始 | 知识库无条目 | 症状能否检索到 |
| MTTD 不降 | 告警覆盖不足 | 关键指标缺口 |

## 六、五个坑

1. **复盘写成检讨**
   现象：隐瞒信息。
   怎么避免：对事不对人。

2. **改进项写"加强监控"**
   现象：无法验收。
   怎么避免：具体指标 + 阈值 + 时间。

3. **只做检测不做自动化**
   现象：同类问题反复。
   怎么避免：往阻止/自动化走。

4. **知识库写成流水账**
   现象：查不到。
   怎么避免：以"症状"为标题。

5. **不回头看**
   现象：改进项烂尾。
   怎么避免：季度回看闭环率。

## 七、本章要点与练习

**要点**

- 复盘三层：事实、机制、资产；
- 三问法找系统缺口，不找人的错；
- 改进项四要素：动作、责任人、截止、验收；
- 知识库以症状为入口；
- 防再发四层：检测 → 阻止 → 自动化 → 设计。

**练习**

1. 用 `review_check.py` 检查你写过的一份复盘。
2. 把 `actions.json` 加一个"逾期自动升级"规则。
3. 为你的系统写 3 条以症状为标题的知识库条目。
4. 给一个已完成的改进项补"验收证据"。
5. 算一次你团队的 MTTD/MTTM/MTTR 并定目标。
