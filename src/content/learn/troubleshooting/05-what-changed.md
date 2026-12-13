---
title: 是什么变了：变更关联与时间轴（手把手）
module: 熟练篇
summary: 从"凌晨 2 点自动重启，排查一晚发现是三个月前埋的定时任务"讲起，先讲清变更的五类来源与时间轴方法，再动手搭一个变更记录库，用脚本把故障时刻与最近变更自动对齐并算出可疑度排序。
minutes: 160
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：全章 Python 标准库；命令行查变更用 `git`/`crontab`/`systemctl`，各发行版都有。

| 系统 | git | cron 工具 |
| --- | --- | --- |
| Rocky 9/8 | `dnf install -y git cronie` | `crontab` |
| CentOS 7 | `yum install -y git cronie` | `crontab` |
| Ubuntu/Debian | `apt install -y git cron` | `crontab` |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 分析 |
| 一个 git 仓库 | 本地造 |
| crontab（可选） | 看定时任务 |

```bash
python3 -V; git --version
mkdir -p ~/cn-lab/ts5 && cd ~/cn-lab/ts5
# 预期：Python 3.9+；git 可用
```

## 一、先弄懂：五类变更

### 五类来源

| 类 | 例子 | 记录在哪 |
| --- | --- | --- |
| 应用发布 | 新版本镜像 | CI/CD、git |
| 配置 | 连接池、超时、开关 | 配置中心、git |
| 基础设施 | 扩缩容、证书、DNS | 云平台审计 |
| 数据 | 批量任务、表结构 | 迁移记录 |
| 外部 | 上游变更、活动流量 | 合作方通知 |

### 三类时间偏移

| 类型 | 例子 |
| --- | --- |
| 立即生效 | 重启进程 |
| 延迟生效 | 连接池耗尽、内存泄漏 |
| 定时触发 | cron、证书到期日 |

```text
"故障发生时刻"未必等于"变更时刻"：泄漏类故障可能在变更后 6 小时才爆。
所以时间轴要往"更早"看，而不只是前后 15 分钟。
```

### 时间轴方法

| 步 | 动作 |
| --- | --- |
| 1 | 定故障起点（指标阶跃时刻） |
| 2 | 列最近 72 小时变更 |
| 3 | 按"生效延迟"反向推 |
| 4 | 排序可疑度并验证 |

## 二、动手 A：建一个变更记录库

### 第 1 步：造数据（含真实感的变更）

```bash
cat > seed.py <<'PY'
import json, datetime, random

base = datetime.datetime(2026, 12, 11, 0, 0)
changes = [
    (base + datetime.timedelta(hours=10, minutes=20), 'deploy', 'order-api', 'v2.28 → v2.29', '人：水野亚美'),
    (base + datetime.timedelta(hours=14, minutes=5), 'config', 'order-api', 'timeout 3s → 1s', '人：火野丽'),
    (base + datetime.timedelta(days=1, hours=2, minutes=0), 'infra', 'k8s', '节点 pool-a 扩容 3→5', '人：木野真琴'),
    (base + datetime.timedelta(days=1, hours=9, minutes=30), 'deploy', 'pay-api', 'v1.7 → v1.8', '人：爱野美奈子'),
    (base + datetime.timedelta(days=1, hours=16, minutes=40), 'data', 'mysql', '批量回填 200 万行', '人：土萌萤'),
    (base + datetime.timedelta(days=2, hours=3, minutes=10), 'cert', 'gateway', '证书续期', '人：天王遥'),
    (base + datetime.timedelta(days=2, hours=11, minutes=0), 'config', 'order-api', 'pool 20 → 8', '人：海王满'),
    (base + datetime.timedelta(days=2, hours=15, minutes=25), 'deploy', 'order-api', 'v2.29 → v2.30', '人：水野亚美'),
    (base + datetime.timedelta(days=2, hours=15, minutes=40), 'cron', 'report', '新增每小时报表任务', '人：露娜'),
]
out = [{'ts': t.isoformat(), 'type': ty, 'target': tg, 'what': w, 'who': p} for t, ty, tg, w, p in changes]
json.dump(out, open('changes.json', 'w'), ensure_ascii=False, indent=1)
print('变更', len(out), '条')
PY
python3 seed.py
python3 -c "import json;[print(c['ts'], c['type'], c['what']) for c in json.load(open('changes.json'))]"
# 预期：9 条变更，跨 3 天
```

### 第 2 步：从系统里抓真实变更（三条命令）

```bash
# 1 git 提交（应用/配置若在仓库里）
git -C ~/cn-lab/ts5 init -q 2>/dev/null
git -C ~/cn-lab/ts5 log --since='7 days ago' --pretty='%h %ad %s' --date=iso 2>/dev/null | head -5 || echo "仓库无提交"
# 2 定时任务
crontab -l 2>/dev/null | head -5 || echo "无 crontab"
# 3 服务重启记录
journalctl --since '3 days ago' 2>/dev/null | grep -iE 'Started|Stopped|restart' | tail -5 || echo "无 journald"
# 预期：至少能看到 crontab 或 journald 输出
```

| 来源 | 命令 |
| --- | --- |
| 应用发布 | `git log --since` |
| 定时任务 | `crontab -l` / `/etc/cron.d/*` |
| 服务变动 | `journalctl` / `systemctl show -p ActiveEnterTimestamp` |
| 包变动 | `rpm -qa --last`（RHEL 系）/ `grep upgrade /var/log/dpkg.log`（Debian 系） |

```bash
# 包变更（两系不同）
rpm -qa --last 2>/dev/null | head -3 || grep ' upgrade ' /var/log/dpkg.log 2>/dev/null | tail -3 || echo "无记录"
# 预期：列出最近安装/升级的包
```

## 三、动手 B：把故障与变更对齐

### 第 1 步：定义故障时刻并计算可疑度

```bash
cat > correlate.py <<'PY'
import json, datetime

changes = json.load(open('changes.json'))
FAULT = datetime.datetime(2026, 12, 13, 2, 12)      # 凌晨自动重启导致的故障时刻

# 每类变更的"典型生效延迟"（小时），用于反向推算
LAG = {'deploy': (0, 1), 'config': (0, 6), 'infra': (0, 2),
       'data': (0, 8), 'cert': (0, 0.2), 'cron': (0, 24)}

def score(c):
    t = datetime.datetime.fromisoformat(c['ts'])
    hours = (FAULT - t).total_seconds() / 3600
    lo, hi = LAG.get(c['type'], (0, 2))
    if hours < 0:
        return None, hours                     # 故障后才发生，排除
    if hours <= hi:
        # 越接近生效窗口越可疑
        base = 100 if hours <= hi else 0
        decay = max(0, 1 - hours / (hi + 1))
        return round(base * (0.6 + 0.4 * decay)), hours
    return round(max(0, 30 * (1 - hours / 72))), hours

rows = []
for c in changes:
    s, h = score(c)
    if s is None:
        continue
    rows.append((s, h, c))

rows.sort(reverse=True, key=lambda r: r[0])
print(f"{'可疑度':>6}{'距故障(h)':>10}  {'类型':<8}{'对象':<12}{'内容'}")
for s, h, c in rows:
    print(f'{s:>6}{h:>10.1f}  {c["type"]:<8}{c["target"]:<12}{c["what"]}')
PY
python3 correlate.py
# 预期：cron（24h 窗口）与 config、deploy 排前面；证书类因窗口小被排除
```

### 第 2 步：验证"延迟生效"的假设

```bash
cat > lagcheck.py <<'PY'
import json, datetime

changes = json.load(open('changes.json'))
FAULT = datetime.datetime(2026, 12, 13, 2, 12)

# 人工假设：故障是"每小时报表任务"引发（cron 变更在 38 小时前）
for c in changes:
    if c['type'] == 'cron':
        t = datetime.datetime.fromisoformat(c['ts'])
        delta = (FAULT - t).total_seconds() / 3600
        print(f"cron 变更于 {c['ts']}，距故障 {delta:.1f} 小时")
        print("若任务每小时跑一次，则每次运行都可能触发；这与'凌晨自动重启'的时间点吻合")
        print("验证方式：临时禁用该任务，观察 2 小时是否复发")
PY
python3 lagcheck.py
# 预期：能说清"变更早、故障晚"的机制
```

| 假设 | 验证 |
| --- | --- |
| 立即生效 | 回滚后立刻恢复 |
| 延迟生效 | 回滚后仍持续（已有数据/状态） |
| 定时触发 | 禁用后下个周期不复发 |

### 第 3 步：做一次"变更-故障"对照表

```bash
cat > matrix.md <<'MD'
| 变更 | 时间 | 类型 | 生效方式 | 可疑度 | 验证结果 |
| --- | --- | --- | --- | --- | --- |
| 新增每小时报表任务 | 12-11 15:40 | cron | 定时（每小时） | 高 | 禁用后不再复发 |
| pool 20→8 | 12-12 11:00 | config | 延迟（高并发时） | 中 | 压测复现连接等待 |
| order-api v2.30 | 12-12 15:25 | deploy | 立即 | 中 | 回滚无效，排除 |
| 证书续期 | 12-11 03:10 | cert | 立即 | 低 | 无关联指标 |
MD
cat matrix.md
# 预期：四行，含"验证结果"列（关键）
```

## 四、动手 C：把变更管理变成制度

### 第 1 步：变更记录三原则

| 原则 | 做法 |
| --- | --- |
| 单一入口 | 所有变更走同一张表/系统 |
| 带上下文 | 谁、什么、为什么、怎么回滚 |
| 可检索 | 按服务/时间/人可查 |

```bash
cat > change-schema.md <<'MD'
必填字段：
- ts（变更时间，带时区）
- actor（执行人）
- type（deploy/config/infra/data/cert/cron）
- target（服务/组件）
- diff（改了什么，前后值）
- reason（为什么）
- rollback（怎么回滚，多久生效）
- window（预计生效延迟）
MD
cat change-schema.md
# 预期：八个字段，能支撑关联分析
```

### 第 2 步：变更窗口与冻结期

| 规则 | 场景 |
| --- | --- |
| 避开高峰 | 电商大促前 24h 冻结 |
| 避开周五晚 | 减少无人值守故障 |
| 大批量分批 | 10% → 50% → 100% |
| 必须有回滚 | 无回滚方案不批 |

```bash
cat > policy.py <<'PY'
import datetime
now = datetime.datetime(2026, 12, 13, 2, 0)
rules = [
    ('周末凌晨', now.weekday() >= 5 and now.hour < 6, '需二线在场'),
    ('大促冻结', False, '禁止非修复类变更'),
    ('无回滚', True, '拒绝'),
]
for name, hit, action in rules:
    print(f'{name:<8}{"命中" if hit else "未命中":<6}{action}')
PY
python3 policy.py
# 预期：能输出当前时段的策略判定
```

### 第 3 步：变更后必须验证的三件事

| 验证 | 方式 |
| --- | --- |
| 功能 | 冒烟用例 |
| 指标 | 关键 SLI 观察 30 分钟 |
| 回滚可用 | 演练过一次 |

```bash
cat > verify.md <<'MD'
变更后 30 分钟检查：
- [ ] 错误率与 P99 与变更前同时间窗对比
- [ ] 关键业务链路手动验证一次
- [ ] 日志无新增异常类型
- [ ] 资源（CPU/内存/连接）无异常抬升
- [ ] 回滚脚本/命令已确认可用
MD
cat verify.md
# 预期：五项可勾选
```

### 第 4 步：把"延迟生效"写进值班手册

| 变更类型 | 观察期 |
| --- | --- |
| 应用发布 | 30 分钟 |
| 配置（池/超时） | 到下一个高峰 |
| 数据回填 | 到批量结束 + 1 小时 |
| 定时任务 | 至少 2 个周期 |

```bash
echo "值班交接时必须写：最近 72 小时变更 + 各自观察期是否已过。"
# 预期：打印交接要求
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 故障找不到原因 | 变更未记录 | 变更表/CI 记录 |
| 回滚无效 | 延迟生效类 | 状态/数据 |
| 每晚固定时间故障 | 定时任务 | `crontab` |
| 凌晨重启 | 自动更新/巡检脚本 | `journalctl`、`/etc/cron.d` |
| 同一故障反复 | 未纳入变更流程 | 流程缺口 |

## 六、五个坑

1. **只在前后 15 分钟找变更**
   现象：漏掉延迟生效。
   怎么避免：按类型设观察窗口。

2. **变更不写回滚**
   现象：出事只能硬扛。
   怎么避免：无回滚不批。

3. **多人多处记录**
   现象：查不全。
   怎么避免：单一入口。

4. **忽略第三方变更**
   现象：上游改了没通知。
   怎么避免：把依赖方纳入时间轴。

5. **变更后不看指标**
   现象：问题延后爆发。
   怎么避免：30 分钟观察期。

## 七、本章要点与练习

**要点**

- 五类变更：发布、配置、基础设施、数据、外部；
- 三类生效方式：立即、延迟、定时；
- 时间轴要往"更早"看，不只看前后 15 分钟；
- 可疑度要按类型设不同观察窗；
- 变更必须有回滚与观察期。

**练习**

1. 用 `correlate.py` 把故障时刻改成 12-12 12:00，看排名变化。
2. 给你的环境补一份 `changes.json`（最近 7 天真实变更）。
3. 用 `crontab -l` 找出所有每小时任务并评估风险。
4. 写一份"变更冻结期"规则。
5. 设计一张变更记录表（八个必填字段）。
