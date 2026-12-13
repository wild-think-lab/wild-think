---
title: 排障时的指标组合：从"哪里坏了"到"为什么坏"（手把手）
module: 进阶篇
summary: 从"错误率涨了，但四个服务看起来都正常"讲起，先讲清三组画面（黄金信号、依赖链、变更线）怎么交叉，再动手用一份带故障的数据集做三步排查：圈范围、找断点、对变更，最后把过程写成可复用的排查单。
minutes: 170
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：全章 Python 标准库，数据脚本生成，**不需要任何监控系统**。

| 系统 | Python | 说明 |
| --- | --- | --- |
| Rocky 9/8 | 3.9+ | 推荐 |
| CentOS 7 | `yum install -y python3` | 可用 |
| Ubuntu/Debian | 3.10+ | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 分析 |
| 一份多维度数据 | 脚本生成 |

```bash
python3 -V; mkdir -p ~/cn-lab/obs12 && cd ~/cn-lab/obs12
# 预期：Python 3.9+
```

### 装法与发行版差异（Prometheus / Grafana / exporter）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Prometheus | 官方 tarball 解压到 `/usr/local/bin` | 同左（或 `dnf install -y golang-github-prometheus-prometheus`） | `apt install -y prometheus`（版本偏旧）或 tarball | 同 Ubuntu |
| 装 Grafana | 加官方源后 `yum install -y grafana` | `dnf install -y grafana` | `apt install -y grafana` | 同 Ubuntu |
| 装 node_exporter | 官方 tarball，四家同一份二进制 | 同左 | 同左 | 同左 |
| 系统指标工具 | `yum install -y sysstat` | `dnf install -y sysstat` | `apt install -y sysstat` | 同 Ubuntu |

> **EOL 坑**：CentOS 7 仓库里没有 Prometheus 包，必须用 tarball 或二进制；Grafana 官方源要求 systemd，CentOS 7 需 `systemctl daemon-reload` 后再 `enable --now grafana-server`。

## 一、先弄懂：三组画面

### 三组画面

| 画面 | 回答 | 数据 |
| --- | --- | --- |
| 黄金信号 | 哪类症状（慢/错/满） | 延迟、错误率、饱和度、流量 |
| 依赖链 | 断在哪一跳 | 各依赖的错误率与延迟 |
| 变更线 | 什么时候开始 | 发布、配置、证书、流量变化 |

### 交叉的价值

```text
单看错误率：知道坏了，不知道怎么坏
加依赖链：知道是 DB 慢还是下游超时
加变更线：知道是不是 14:02 那次发布
三者交叉才能给出"可执行的下一步"
```

### 断点的四种形态

| 形态 | 特征 | 含义 |
| --- | --- | --- |
| 阶跃 | 某分钟突然抬高并保持 | 变更/开关 |
| 尖峰 | 短时冲高即回落 | 抖动/重试风暴 |
| 缓慢爬升 | 逐分钟上升 | 泄漏/容量 |
| 周期性 | 每天同点 | 批处理/定时任务 |

### 排查三步

| 步 | 目标 | 时限 |
| --- | --- | --- |
| 1 圈范围 | 哪些服务/接口/实例 | 3 分钟 |
| 2 找断点 | 哪一跳开始异常 | 10 分钟 |
| 3 对变更 | 是否与变更同时间 | 5 分钟 |

## 二、动手 A：造一份"看起来都正常"的故障

### 第 1 步：生成多维数据

```bash
cat > gendata.py <<'PY'
import json, random, datetime

start = datetime.datetime(2026, 12, 13, 13, 0)
rows = []
deps = ['mysql', 'redis', 'pay-gateway', 'sms']

for i in range(120):                       # 2 小时
    t = start + datetime.timedelta(minutes=i)
    for d in deps:
        err = 0.001 + random.uniform(0, 0.002)
        p99 = 30 + random.uniform(-5, 5)
        # 14:10 起 mysql 慢（但错误率不高）
        if d == 'mysql' and i >= 70:
            p99 = 220 + random.uniform(-20, 60)
            err += 0.004
        rows.append({'ts': t.isoformat(), 'dep': d,
                     'err': round(err, 4), 'p99': round(p99, 1),
                     'qps': round(60 + random.uniform(-8, 8), 1)})

# 服务侧：order 的错误率被 mysql 拖起来，但幅度不大
svc = []
for i in range(120):
    t = start + datetime.timedelta(minutes=i)
    base_err = 0.004 + random.uniform(0, 0.002)
    if i >= 72:
        base_err += 0.012          # 只涨 1.2 个点，很容易被当成"正常波动"
    svc.append({'ts': t.isoformat(), 'svc': 'order',
                'err': round(base_err, 4), 'p99': round(180 + (i >= 72) * 400 + random.uniform(-30, 30), 1)})

# 变更线
changes = [
    {'ts': (start + datetime.timedelta(minutes=68)).isoformat(), 'type': 'deploy', 'what': 'order-api v2.31'},
    {'ts': (start + datetime.timedelta(minutes=85)).isoformat(), 'type': 'config', 'what': 'mysql 连接池 20→8'},
]
json.dump({'deps': rows, 'svc': svc, 'changes': changes}, open('fault.json', 'w'), ensure_ascii=False)
print('生成 deps', len(rows), 'svc', len(svc), 'changes', len(changes))
PY
python3 gendata.py
# 预期：mysql 在 14:10 后 p99 抬升；order 错误率小涨
```

### 第 2 步：先做一个"粗看"的错误判断

```bash
cat > naive.py <<'PY'
import json
d = json.load(open('fault.json'))
svc = d['svc']
max_err = max(s['err'] for s in svc)
avg_err = sum(s['err'] for s in svc) / len(svc)
print(f'order 错误率 平均 {avg_err:.2%} 最高 {max_err:.2%}')
print('粗看结论：', '看起来还在可接受范围（<3%）' if max_err < 0.03 else '异常')
PY
python3 naive.py
# 预期：最高约 1.8%，很容易被放过 —— 这正是问题
```

| 粗看的陷阱 | 说明 |
| --- | --- |
| 只看平均值 | 掩盖后段抬升 |
| 只看错误率 | 忽略延迟 |
| 只设粗阈值 | 2% 以下全放过 |

## 三、动手 B：三步交叉定位

### 第 1 步：圈范围（按维度拆）

```bash
cat > scope.py <<'PY'
import json, collections
d = json.load(open('fault.json'))

by_dep = collections.defaultdict(list)
for r in d['deps']:
    by_dep[r['dep']].append(r)

print(f"{'依赖':<14}{'P99前':>8}{'P99后':>8}{'变化':>8}{'错误率后':>10}")
for dep, rows in by_dep.items():
    half = len(rows) // 2
    before = sum(r['p99'] for r in rows[:half]) / half
    after = sum(r['p99'] for r in rows[half:]) / (len(rows) - half)
    err_after = sum(r['err'] for r in rows[half:]) / (len(rows) - half)
    print(f'{dep:<14}{before:>8.0f}{after:>8.0f}{after/before:>7.1f}x{err_after:>9.2%}')
PY
python3 scope.py
# 预期：mysql 的 P99 后段 5–7 倍，其它依赖无明显变化 → 范围锁定 mysql
```

### 第 2 步：找断点（找阶跃时刻）

```bash
cat > breakpoint.py <<'PY'
import json

d = json.load(open('fault.json'))
rows = [r for r in d['deps'] if r['dep'] == 'mysql']
# 用滑动均值找首次超过基线 3 倍的分钟
base = sorted(r['p99'] for r in rows[:30])[15]
for i in range(5, len(rows)):
    recent = sum(r['p99'] for r in rows[i-4:i+1]) / 5
    if recent > base * 3:
        print(f'P99 基线 {base:.0f}ms，{rows[i]["ts"][11:16]} 起 5 分钟均值 {recent:.0f}ms → 断点')
        break

# 服务侧断点
svc = d['svc']
for i in range(3, len(svc)):
    if svc[i]['err'] > 0.012 and svc[i-1]['err'] <= 0.012:
        print(f'order 错误率在 {svc[i]["ts"][11:16]} 越过 1.2%')
        break
PY
python3 breakpoint.py
# 预期：断点约 14:10–14:11，服务侧约 14:12
```

| 断点顺序 | 含义 |
| --- | --- |
| 依赖先坏、服务后坏 | 依赖是根因 |
| 服务先坏、依赖后坏 | 服务自己产生的压力 |
| 同时坏 | 上游流量或变更 |

### 第 3 步：对变更（时间对齐）

```bash
cat > changes.py <<'PY'
import json, datetime

d = json.load(open('fault.json'))
bp = datetime.datetime.fromisoformat('2026-12-13T14:10:00')

print('变更与断点时间差：')
for c in d['changes']:
    t = datetime.datetime.fromisoformat(c['ts'])
    delta = (t - bp).total_seconds() / 60
    verdict = '高度相关' if abs(delta) <= 4 else ('需评估' if abs(delta) <= 15 else '无关')
    print(f"  {c['ts'][11:16]} {c['type']:<7}{c['what']:<24}差 {delta:+.0f} 分钟 → {verdict}")
PY
python3 changes.py
# 预期：14:08 发布、14:25 改连接池；发布与断点接近，连接池变更在断点后
```

### 第 4 步：拼出结论

```bash
cat > conclude.py <<'PY'
print("""交叉结论：
1 范围：仅 mysql 依赖 P99 从 30ms → 220ms，其它依赖正常
2 断点：14:10（早于 order 错误率抬升 2 分钟）
3 变更：14:08 有 order-api 发布，14:25 改连接池（晚于断点，非诱因）

判定：14:08 发布引入了新的查询方式（或索引缺失），导致 mysql 慢查询增多；
      order 错误率因超时重试小幅上升，容易被平均掩盖。

下一步（按证据）：
a 查发布 diff 里的 SQL 变更
b 看 mysql 慢日志 Top1 语句
c 对比发布前后 EXPLAIN
d 若确认，回滚或加索引
""")
PY
python3 conclude.py
# 预期：结论明确指向发布，并给出四步验证
```

## 四、动手 C：把方法写成排查单

### 第 1 步：通用排查单

```bash
cat > runbook.md <<'MD'
# 指标异常排查单

## 0 症状分类
- [ ] 慢（P99 抬高）
- [ ] 错（错误率抬高）
- [ ] 满（饱和度抬高）
- [ ] 少（流量骤降）

## 1 圈范围（3 分钟）
- [ ] 按服务：全部 or 单个
- [ ] 按接口：全部 or 单接口
- [ ] 按实例：全部 or 单机
- [ ] 按依赖：DB / 缓存 / 下游 / DNS

## 2 找断点（10 分钟）
- [ ] 阶跃 / 尖峰 / 爬升 / 周期
- [ ] 首次越阈时间
- [ ] 依赖与服务的先后顺序

## 3 对变更（5 分钟）
- [ ] 发布（±15 分钟）
- [ ] 配置/开关
- [ ] 证书/密钥
- [ ] 流量（活动/爬虫/重试）
- [ ] 容量（扩容/缩容/批量任务）

## 4 产出
- [ ] 一句话结论
- [ ] 三条待验证证据
- [ ] 止血动作与回滚点
MD
cat runbook.md
# 预期：四段、可勾选
```

### 第 2 步：常见组合速查

| 组合 | 结论倾向 |
| --- | --- |
| 延迟↑ + 饱和度↑ + 流量↑ | 容量不足 |
| 延迟↑ + 流量平 + 依赖延迟↑ | 依赖退化 |
| 错误率↑ + 延迟平 + 变更近 | 变更引入 bug |
| 错误率↑ + 连接数满 | 池/连接泄漏 |
| 延迟↑ 仅单实例 | 单机问题（磁盘/网络） |
| 周期性强 | 定时任务/备份 |

```bash
cat > matrix.py <<'PY'
cases = [
    ('延迟↑ 饱和↑ 流量↑', '容量不足 → 扩容/限流'),
    ('延迟↑ 流量平 依赖延迟↑', '依赖退化 → 查依赖慢日志'),
    ('错误率↑ 延迟平 变更近', '变更 bug → 回滚/灰度对比'),
    ('错误率↑ 连接数满', '连接泄漏 → 查未释放路径'),
    ('仅单实例异常', '单机 → 查磁盘/网络/内核'),
]
for sig, guess in cases:
    print(f'{sig:<26} → {guess}')
PY
python3 matrix.py
# 预期：速查表可直接对照
```

### 第 3 步：把"平均掩盖"变成规则

| 规则 | 做法 |
| --- | --- |
| 不用平均值做判定 | 一律 P95/P99 |
| 看分位差 | P50 与 P99 差距拉大 = 长尾 |
| 看同环比 | 与昨日同时段对比 |
| 看分段 | 按分钟切片而非整小时 |

```bash
cat > tail.py <<'PY'
import json
d = json.load(open('fault.json'))
svc = d['svc']
half = len(svc) // 2
for label, part in (('前 1 小时', svc[:half]), ('后 1 小时', svc[half:])):
    p99 = sum(p['p99'] for p in part) / len(part)
    err = sum(p['err'] for p in part) / len(part)
    print(f'{label}: 平均 P99 {p99:.0f}ms  平均错误率 {err:.2%}')
print('注意：若只报"全时段平均"，故障被前 1 小时稀释 50%')
PY
python3 tail.py
# 预期：分段后差异明显
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 都说自己正常 | 只看自身平均 | 分段 + P99 |
| 找不到起点 | 只有聚合数据 | 分钟级原数据 |
| 怀疑发布但没证据 | 未对齐时间 | 变更线 |
| 修完又复发 | 只治症状 | 依赖侧根因 |
| 多团队扯皮 | 无共同数据 | 统一看板 |

## 六、五个坑

1. **用平均值判断**
   现象：故障被稀释。
   怎么避免：P99 + 分段。

2. **只看自己服务**
   现象：互相甩锅。
   怎么避免：依赖链同看。

3. **忽略变更线**
   现象：查了三小时，其实是发布。
   怎么避免：先对时间。

4. **把周期性当故障**
   现象：每晚告警。
   怎么避免：同比昨日。

5. **结论没有下一步**
   现象：会议开完没人动。
   怎么避免：三条待验证证据。

## 七、本章要点与练习

**要点**

- 三组画面：黄金信号、依赖链、变更线；
- 三步：圈范围、找断点、对变更；
- 断点的四种形态决定调查方向；
- 平均会掩盖故障，必须分段看 P99；
- 结论必须带"下一步验证"。

**练习**

1. 把 `gendata.py` 的故障改成"缓慢爬升"，用 `breakpoint.py` 找出起点。
2. 给 `scope.py` 增加"按接口"维度。
3. 用 `matrix.py` 为你遇到过的一次故障对号。
4. 把 `runbook.md` 改成你团队的服务专用版。
5. 写一条规则：什么情况下必须看分段数据。
