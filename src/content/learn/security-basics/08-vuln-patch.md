---
title: 漏洞与补丁管理：从"知道"到"修完"（手把手）
module: 进阶篇
summary: 从"扫描报告 200 页，修了三个月还剩 180 页"讲起，先讲清漏洞管理的闭环与四种评级口径，再动手把一份扫描结果做成可执行清单：去重、按资产重要性加权、分批排期、验证销项，并算出你的修复率与平均修复时长。
minutes: 170
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：补丁命令两系不同；本章的漏洞清单用脚本模拟，**不需要真实扫描器**。EOL 提示：CentOS 7 已停止维护（2024-06-30），不再有官方补丁，只能靠迁移或第三方源（慎用）。

| 系统 | 查安全更新 | 装补丁 |
| --- | --- | --- |
| Rocky 9/8 | `dnf updateinfo list security` | `dnf update --security` |
| CentOS 7 | `yum updateinfo list security`（需 plugin） | `yum update --security` |
| Ubuntu | `apt list --upgradable` | `apt upgrade`（含安全源） |
| Debian 12 | 同上 | 同上 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 处理清单 |
| 一份扫描结果 | 脚本造 |
| 30 分钟 | 排期与验证 |

```bash
python3 -V; mkdir -p ~/cn-lab/sec8 && cd ~/cn-lab/sec8
# 预期：Python 3.9+
```

## 一、先弄懂：闭环与四种评级

### 闭环五步

| 步 | 动作 | 产物 |
| --- | --- | --- |
| 1 发现 | 扫描/情报/公告 | 原始清单 |
| 2 评级 | 按口径排序 | 优先级 |
| 3 修复 | 补丁/配置/下线 | 变更记录 |
| 4 验证 | 复扫/复现 | 验证证据 |
| 5 销项 | 更新台账 | 关闭记录 |

### 四种评级口径

| 口径 | 依据 | 问题 |
| --- | --- | --- |
| CVSS 分 | 通用严重度 | 不看你的资产 |
| EPSS | 被利用概率 | 新洞数据少 |
| 是否在野利用 | 情报 | 需要订阅 |
| 资产加权 | 你的实际影响 | 需要资产分级 |

```text
推荐：CVSS 做底 + 资产重要性加权 + 在野利用一票否决
优先级 = 严重度 × 资产等级 × 暴露程度
```

### 四个时间窗（参考）

| 级别 | 修复时限 |
| --- | --- |
| 紧急（在野利用/公网高危） | 24–72 小时 |
| 高 | 7 天 |
| 中 | 30 天 |
| 低 | 90 天或接受 |

## 二、动手 A：把扫描结果变干净

### 第 1 步：造一份"脏"清单

```bash
cat > scan.json <<'JSON'
[
  {"host":"web-01","ip":"10.0.1.11","cve":"CVE-2026-1111","cvss":9.8,"svc":"nginx 1.18","port":443,"public":true},
  {"host":"web-01","ip":"10.0.1.11","cve":"CVE-2026-1111","cvss":9.8,"svc":"nginx 1.18","port":443,"public":true},
  {"host":"db-01","ip":"10.0.2.21","cve":"CVE-2026-2222","cvss":7.5,"svc":"mysql 5.7","port":3306,"public":false},
  {"host":"app-01","ip":"10.0.1.31","cve":"CVE-2026-3333","cvss":6.1,"svc":"spring 5.2","port":8080,"public":true},
  {"host":"app-01","ip":"10.0.1.31","cve":"CVE-2024-9999","cvss":9.1,"svc":"openssl 1.0.2","port":443,"public":true},
  {"host":"ops-01","ip":"10.0.3.41","cve":"CVE-2026-4444","cvss":5.3,"svc":"openssh 8.0","port":22,"public":false},
  {"host":"web-02","ip":"10.0.1.12","cve":"CVE-2026-5555","cvss":4.3,"svc":"node 14","port":3000,"public":false}
]
JSON
python3 -c "import json;d=json.load(open('scan.json'));print('记录',len(d));print('去重后',len({(x['host'],x['cve']) for x in d}))"
# 预期：7 条记录，去重后 6 条
```

### 第 2 步：去重 + 资产加权

```bash
cat > triage.py <<'PY'
import json

rows = json.load(open('scan.json'))

# 1 去重（同一主机同一 CVE 只算一次）
uniq = {}
for r in rows:
    uniq[(r['host'], r['cve'])] = r

# 2 资产等级（示例：数据库 L4，公网应用 L3，内网运维 L2）
ASSET_LEVEL = {'db-01': 4, 'web-01': 3, 'web-02': 3, 'app-01': 3, 'ops-01': 2}

def priority(r):
    lvl = ASSET_LEVEL.get(r['host'], 2)
    exposed = 1.3 if r['public'] else 1.0
    score = r['cvss'] * lvl * exposed
    if r['cve'] in ('CVE-2026-1111', 'CVE-2024-9999'):   # 假设情报显示在野利用
        score *= 1.5
    return round(score, 1)

items = list(uniq.values())
for r in items:
    r['prio'] = priority(r)
items.sort(key=lambda x: -x['prio'])

print(f"{'优先级':>6}{'CVE':<16}{'CVSS':>5}{'主机':<10}{'服务':<16}{'公网'}")
for r in items:
    print(f"{r['prio']:>6}{r['cve']:<16}{r['cvss']:>5}{r['host']:<10}{r['svc']:<16}{'是' if r['public'] else '否'}")

json.dump(items, open('triage.json', 'w'), ensure_ascii=False, indent=1)
PY
python3 triage.py
# 预期：9.8 公网 + 在野利用的排最前
```

| 加权项 | 影响 |
| --- | --- |
| 资产等级 | 数据库 > 内网机 |
| 公网暴露 | ×1.3 |
| 在野利用 | ×1.5 或直接最高 |

### 第 3 步：分成分批计划

```bash
cat > plan.py <<'PY'
import json, datetime

items = json.load(open('triage.json'))
today = datetime.date(2026, 12, 13)

def bucket(prio, public):
    if prio >= 25: return 'P0', 1
    if prio >= 15: return 'P1', 7
    if prio >= 8:  return 'P2', 30
    return 'P3', 90

plan = []
for r in items:
    level, days = bucket(r['prio'], r['public'])
    due = today + datetime.timedelta(days=days)
    plan.append((level, r['cve'], r['host'], due.isoformat()))

for level in ('P0', 'P1', 'P2', 'P3'):
    rows = [p for p in plan if p[0] == level]
    if not rows: continue
    print(f'== {level}（{len(rows)} 项）==')
    for _, cve, host, due in rows:
        print(f'  {cve:<16}{host:<10}截止 {due}')
PY
python3 plan.py
# 预期：分为 P0–P3 并给出截止日
```

## 三、动手 B：修复与验证

### 第 1 步：补丁类修复（含 EOL 分支处理）

```bash
cat > patch_flow.md <<'MD'
# 补丁修复流程
1 预发环境验证（同版本 OS + 同应用）
2 灰度：单台 → 10% → 全量
3 观察：错误率、延迟、关键功能
4 回滚预案：快照/旧包/配置回退
5 记录：装了哪些包、何时、谁

# EOL 系统（CentOS 7）分支
- 优先：迁移到 Rocky/Alma/Ubuntu LTS
- 过渡：仅高危项用上游源码编译或厂商背板（需评估）
- 禁止：长期依赖非官方源且无审计
MD
cat patch_flow.md
# 预期：流程 + EOL 分支
```

```bash
# 实际查看本机安全更新（不会安装）
if command -v dnf >/dev/null; then dnf -q updateinfo list security 2>/dev/null | head -5
elif command -v yum >/dev/null; then yum -q updateinfo list security 2>/dev/null | head -5
elif command -v apt >/dev/null; then apt list --upgradable 2>/dev/null | grep -i security | head -5
fi
# 预期：列出安全类更新（可能为空）
```

### 第 2 步：非补丁类（配置/下线）

| 漏洞类型 | 无法打补丁时 |
| --- | --- |
| 组件版本过旧 | 升级/替换组件 |
| 不必要服务 | 关闭或下线 |
| 弱配置 | 改配置 |
| 无补丁（EOL） | 网络隔离 + WAF + 迁移 |

```bash
cat > mitigation.md <<'MD'
# 补偿措施（无补丁时）
- 网络层：仅白名单可达
- 应用层：WAF 规则拦截已知利用特征
- 主机层：最小权限 + 审计 + 只读挂载
- 监控层：异常请求特征告警
- 期限：补偿措施必须带"到期日"，到期前必须迁移
MD
cat mitigation.md
# 预期：五条补偿措施 + 到期约束
```

### 第 3 步：验证与销项

```bash
cat > verify.py <<'PY'
import json, datetime

items = json.load(open('triage.json'))
# 模拟修复结果
fixed = {'CVE-2026-1111': True, 'CVE-2026-2222': False,
         'CVE-2026-3333': True, 'CVE-2024-9999': False,
         'CVE-2026-4444': True, 'CVE-2026-5555': False}

records = []
for r in items:
    done = fixed.get(r['cve'], False)
    records.append({
        'cve': r['cve'], 'host': r['host'], 'prio': r['prio'],
        'status': 'closed' if done else 'open',
        'evidence': '复扫无此项' if done else '',
    })

closed = sum(1 for x in records if x['status'] == 'closed')
print(f'闭环 {closed}/{len(records)}（{closed/len(records):.0%}）')
for x in records:
    if x['status'] == 'open' and x['prio'] >= 25:
        print(f"  ⚠️ 高优未闭环: {x['cve']} @ {x['host']}")
json.dump(records, open('ledger.json', 'w'), ensure_ascii=False, indent=1)
PY
python3 verify.py
# 预期：给出闭环率与高优未闭环项
```

| 销项条件 | 说明 |
| --- | --- |
| 复扫通过 | 最直接 |
| 版本确认 | 包版本/文件哈希 |
| 补偿措施有到期 | 临时方案必须限期 |

## 四、动手 C：指标与治理

### 第 1 步：三个核心指标

| 指标 | 算法 | 目标 |
| --- | --- | --- |
| 修复率 | 已闭环/总数 | > 90% |
| 平均修复时长 | Σ(关闭−发现)/关闭数 | P0 < 3 天 |
| 逾期率 | 超期未修/应修 | < 10% |

```bash
cat > metrics.py <<'PY'
import datetime

items = [
    {'cve': 'A', 'level': 'P0', 'found': '2026-12-01', 'closed': '2026-12-02'},
    {'cve': 'B', 'level': 'P1', 'found': '2026-12-01', 'closed': '2026-12-10'},
    {'cve': 'C', 'level': 'P0', 'found': '2026-12-05', 'closed': None},
    {'cve': 'D', 'level': 'P2', 'found': '2026-12-08', 'closed': '2026-12-12'},
]
today = datetime.date(2026, 12, 13)
SLA = {'P0': 3, 'P1': 7, 'P2': 30, 'P3': 90}

d = lambda s: datetime.date.fromisoformat(s)
closed = [i for i in items if i['closed']]
mttr = sum((d(i['closed']) - d(i['found'])).days for i in closed) / len(closed)
overdue = [i for i in items if not i['closed'] and (today - d(i['found'])).days > SLA[i['level']]]

print(f'修复率 {len(closed)}/{len(items)} = {len(closed)/len(items):.0%}')
print(f'平均修复时长 {mttr:.1f} 天')
print(f'逾期 {len(overdue)} 项:', [i['cve'] for i in overdue])
PY
python3 metrics.py
# 预期：算出三个指标并标出逾期
```

### 第 2 步：把"修不完"变成"可解释"

| 情况 | 处理 |
| --- | --- |
| 补丁会导致业务中断 | 排窗口 + 灰度 + 回滚 |
| 组件已 EOL | 迁移计划（带日期） |
| 供应商不提供补丁 | 补偿措施 + 到期日 |
| 风险可接受 | 书面接受（谁批准、多久复评） |

```bash
cat > risk_accept.md <<'MD'
# 风险接受单
- 漏洞：
- 资产与影响：
- 不修原因：
- 补偿措施：
- 批准人：
- 复评日期：
MD
cat risk_accept.md
# 预期：七项，避免"默认不修"
```

### 第 3 步：让扫描结果自动进流程

| 环节 | 自动化 |
| --- | --- |
| 发现 | 定时扫描 → 生成清单 |
| 去重 | 脚本（host+cve） |
| 建单 | 按优先级自动建工单 |
| 提醒 | 到期前 3 天提醒 |
| 销项 | 复扫结果自动关闭 |

```bash
cat > pipeline.py <<'PY'
steps = [
    ('扫描', '每周一 02:00'),
    ('去重', 'host + cve'),
    ('加权', 'cvss × 资产等级 × 暴露'),
    ('建单', 'P0/P1 自动建工单'),
    ('提醒', '到期前 3 天'),
    ('复扫', '修复后 24 小时内'),
    ('销项', '复扫通过自动关闭'),
]
for i, (s, d) in enumerate(steps, 1):
    print(f'{i} {s:<6}{d}')
PY
python3 pipeline.py
# 预期：七步自动化链路
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 清单越修越多 | 只修新增不看存量 | 去重与存量排期 |
| 高危长期挂着 | 无时限/无责任人 | SLA 与建单 |
| 修了又扫出来 | 未复扫/多实例漏修 | 全量复扫 |
| 补丁引发故障 | 未灰度 | 预发+分批 |
| EOL 系统堆着 | 无迁移计划 | 迁移排期 |

## 六、五个坑

1. **按 CVSS 排序**
   现象：修了一堆不重要的。
   怎么避免：资产加权。

2. **扫描报告当成果**
   现象：闭环率为 0。
   怎么避免：建单 + 销项。

3. **一次全量升级**
   现象：大面积故障。
   怎么避免：灰度。

4. **补偿措施无期限**
   现象：永久"临时方案"。
   怎么避免：到期日 + 复评。

5. **CentOS 7 硬撑**
   现象：无补丁可用。
   怎么避免：迁移。

## 七、本章要点与练习

**要点**

- 闭环五步：发现、评级、修复、验证、销项；
- 优先级 = 严重度 × 资产等级 × 暴露；
- 四个时间窗：24–72h / 7d / 30d / 90d；
- 无补丁时必须补偿措施 + 到期日；
- 三个指标：修复率、MTTR、逾期率。

**练习**

1. 用 `triage.py` 给你自己的扫描结果加权排序。
2. 把 `plan.py` 的时限改成你团队 SLA 并重新排期。
3. 给一个 EOL 组件写补偿措施（含到期日）。
4. 用 `metrics.py` 算你团队的修复率与逾期率。
5. 设计一条"扫描 → 建单 → 销项"的自动化链路。
