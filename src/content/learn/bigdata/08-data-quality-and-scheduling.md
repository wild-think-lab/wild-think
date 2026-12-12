---
title: 数据质量与调度：校验、对账与任务依赖（手把手）
module: 进阶篇
summary: 从"老板早上 9 点看到昨天的报表是 0，群里已经炸了"讲起，先讲清质量规则有哪几类、调度 DAG 的依赖怎么画、失败重跑为什么必须幂等，再动手写一套可落地的质量门禁、一份分层对账脚本，以及一个带依赖与重试的最小调度器。
minutes: 140
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：只依赖 Python 标准库 + DuckDB（质量校验用）。调度用系统 `cron`/`systemd timer` 或 Python 内置调度，**不需要装 Airflow**。

| 系统 | Python | 定时任务 |
| --- | --- | --- |
| Rocky 9 / Rocky 8 | 自带 3.9+ | `systemctl` + `systemd timer` 或 `crontab` |
| CentOS 7 | 需装 `python3` | `crontab`（systemd 版本较老） |
| Ubuntu / Debian | 自带 3.10+ | `cron` / `systemd timer` |
| 装 cron | Rocky: `dnf install -y cronie && systemctl enable --now crond`；Ubuntu: `apt install -y cron` | — |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 已有 venv 更好 |
| DuckDB | 上一章已装 |

```bash
source ~/bd-venv/bin/activate 2>/dev/null || true
python3 -c "import duckdb; print('duckdb', duckdb.__version__)"
mkdir -p ~/bd-lab/dq && cd ~/bd-lab/dq
# 预期：duckdb 1.x
```

## 一、先弄懂：质量、对账、调度三件事

### 质量规则的六类

| 类别 | 例子 | 失败意味着 |
| --- | --- | --- |
| 完整性 | 主键不为空、行数 > 0 | 上游没产出 |
| 唯一性 | order_id 不重复 | 重复投递 |
| 有效性 | 金额 > 0、枚举在集合内 | 脏数据 |
| 一致性 | 明细汇总 = 汇总表 | 口径/漏算 |
| 及时性 | 9 点前表已就绪 | 任务延迟 |
| 新鲜度 | 最新分区是昨天 | 任务没跑 |

### 调度的三个必备能力

| 能力 | 说明 |
| --- | --- |
| 依赖 | B 必须在 A 成功后跑 |
| 重试 | 失败自动重试 N 次，退避 |
| 幂等 | 重跑不产生重复数据 |

### 失败重跑为什么必须幂等

```text
任务写 dt=2026-12-11 分区 → 失败 → 重跑
若用 append：分区里两份数据 → 报表翻倍
若用 overwrite 分区：结果正确
```

## 二、动手 A：写一套质量门禁

### 第 1 步：造一份"有毛病"的数据

```bash
cat > seed.py <<'PY'
import duckdb
con = duckdb.connect('dq.duckdb')
con.execute("DROP TABLE IF EXISTS ods_orders")
con.execute("""
CREATE TABLE ods_orders(order_id VARCHAR, user_id VARCHAR, amount DOUBLE, status VARCHAR, dt DATE)
""")
rows = [
    ('o1','u1', 99.0,'paid',  '2026-12-10'),
    ('o2','u2', 50.0,'paid',  '2026-12-10'),
    ('o2','u2', 50.0,'paid',  '2026-12-10'),   # 重复主键
    ('o3','u3', -5.0,'paid',  '2026-12-10'),   # 负金额
    ('o4',None, 20.0,'paid',  '2026-12-10'),   # user_id 为空
    ('o5','u5', 10.0,'unknow','2026-12-10'),   # 非法枚举
    ('o6','u6', 30.0,'paid',  '2026-12-09'),   # 昨天数据
]
con.executemany("INSERT INTO ods_orders VALUES (?,?,?,?,?)", rows)
print('行数:', con.execute("SELECT count(*) FROM ods_orders").fetchone()[0])
PY
python3 seed.py
# 预期：行数 7
```

### 第 2 步：写规则引擎（每条规则一个 SQL）

```bash
cat > quality.py <<'PY'
import duckdb, sys, json
from datetime import date, timedelta

con = duckdb.connect('dq.duckdb')
TARGET_DT = date(2026, 12, 10)

RULES = [
    ('完整性:行数>0', "SELECT count(*) FROM ods_orders WHERE dt = ?", lambda v: v > 0),
    ('唯一性:主键不重', "SELECT count(*) FROM (SELECT order_id FROM ods_orders WHERE dt=? GROUP BY 1 HAVING count(*)>1)", lambda v: v == 0),
    ('有效性:金额>0', "SELECT count(*) FROM ods_orders WHERE dt=? AND amount <= 0", lambda v: v == 0),
    ('完整性:user_id非空', "SELECT count(*) FROM ods_orders WHERE dt=? AND user_id IS NULL", lambda v: v == 0),
    ('有效性:状态枚举', "SELECT count(*) FROM ods_orders WHERE dt=? AND status NOT IN ('paid','refund','created')", lambda v: v == 0),
]

results = []
for name, sql, ok in RULES:
    v = con.execute(sql, [TARGET_DT]).fetchone()[0]
    passed = ok(v)
    results.append({'rule': name, 'value': v, 'passed': passed})
    print(('✔' if passed else '✘'), name, '值=', v)

failed = [r for r in results if not r['passed']]
print('\n汇总:', len(results)-len(failed), '通过 /', len(failed), '失败')
if failed:
    print('门禁未通过，阻断下游任务')
    sys.exit(1)
print('门禁通过，放行')
PY
python3 quality.py; echo "退出码: $?"
# 预期：唯一性/金额/空值/枚举各报 ✘，退出码 1（这就是"质量门禁"）
```

### 第 3 步：拿门禁接进管道（失败就不写下游）

```bash
cat > pipeline.py <<'PY'
import subprocess, duckdb, sys

r = subprocess.run([sys.executable, 'quality.py'], capture_output=True, text=True)
print(r.stdout[-400:])
if r.returncode != 0:
    print('质量门禁失败 → 不写 DWS，直接告警')
    sys.exit(2)

con = duckdb.connect('dq.duckdb')
con.execute("""
CREATE OR REPLACE TABLE dws_daily AS
SELECT dt, count(*) AS orders, round(sum(amount),2) AS gmv
FROM ods_orders WHERE status='paid' GROUP BY dt
""")
print(con.execute("SELECT * FROM dws_daily ORDER BY dt").fetchdf().to_string(index=False))
PY
python3 pipeline.py; echo "退出码: $?"
# 预期：门禁失败 → 退出码 2，dws_daily 不被写入
```

| 门禁级别 | 动作 |
| --- | --- |
| 阻断（error） | 主键重复、行数为 0 |
| 告警（warn） | 空值率升高、枚举新增 |
| 记录（info） | 数据分布偏移 |

## 三、动手 B：分层对账 + 带依赖的调度

### 第 1 步：分层对账（三个数必须相等）

```bash
cat > reconcile.py <<'PY'
import duckdb
con = duckdb.connect('dq.duckdb')

q = """
WITH
ods AS (SELECT round(sum(amount),2) amt, count(*) cnt FROM ods_orders WHERE status='paid'),
dwd AS (SELECT round(sum(amount),2) amt, count(*) cnt FROM ods_orders WHERE status='paid' AND amount>0),
dws AS (SELECT round(sum(gmv),2) amt, sum(orders) cnt FROM dws_daily)
SELECT o.amt ods_amt, d.amt dwd_amt, w.amt dws_amt,
       o.cnt ods_cnt, d.cnt dwd_cnt, w.cnt dws_cnt
FROM ods o, dwd d, dws w
"""
row = con.execute(q).fetchdf().iloc[0]
print(row.to_string())
same = row['ods_amt'] == row['dwd_amt'] == row['dws_amt'] and row['ods_cnt'] == row['dwd_cnt'] == row['dws_cnt']
print('对账结果:', '一致' if same else '不一致（先查清洗条件是否同步）')
PY
python3 reconcile.py
# 预期：因种子数据有负金额，三处不一致 → 暴露"清洗条件没同步"的真实问题
```

**对齐后再对账**：把 `dws_daily` 的过滤条件与 DWD 对齐，再跑一次即一致。

### 第 2 步：最小调度器（依赖 + 重试 + 幂等）

```bash
cat > scheduler.py <<'PY'
import subprocess, sys, time, json, os
from datetime import datetime

TASKS = [
    {'name': 'quality',  'cmd': [sys.executable, 'quality.py'],   'deps': [],          'retries': 1},
    {'name': 'build_dws','cmd': [sys.executable, 'pipeline.py'],  'deps': ['quality'], 'retries': 1},
    {'name': 'reconcile','cmd': [sys.executable, 'reconcile.py'], 'deps': ['build_dws'],'retries': 0},
]

state = {}
def run_task(t):
    for attempt in range(t['retries'] + 1):
        print(f"[{datetime.now():%H:%M:%S}] 跑 {t['name']} 第 {attempt+1} 次")
        r = subprocess.run(t['cmd'], capture_output=True, text=True)
        tail = (r.stdout or r.stderr).strip().splitlines()[-1:] or ['']
        print('   ->', tail[0][:120], 'code=', r.returncode)
        if r.returncode == 0:
            return True
        time.sleep(2 ** attempt)     # 退避
    return False

for t in TASKS:
    if any(not state.get(d) for d in t['deps']):
        print(f"跳过 {t['name']}（依赖未成功）")
        state[t['name']] = False
        continue
    state[t['name']] = run_task(t)

print('\n最终状态:', json.dumps(state, ensure_ascii=False))
# 按依赖顺序执行；任何一个失败，下游自动跳过（这就是 DAG 的最小语义）
PY
python3 scheduler.py; echo "退出码: $?"
# 预期：quality 失败 → build_dws 与 reconcile 被跳过
```

### 第 3 步：把幂等写进任务里

```bash
cat > idempotent_write.py <<'PY'
import duckdb
con = duckdb.connect('dq.duckdb')

dt = '2026-12-10'
# 反例：append 会重复
con.execute("CREATE TABLE IF NOT EXISTS dws_bad(dt DATE, orders INT, gmv DOUBLE)")
con.execute("DELETE FROM dws_bad WHERE dt = ?", [dt])
con.execute("INSERT INTO dws_bad SELECT dt, count(*), round(sum(amount),2) FROM ods_orders WHERE dt=? AND status='paid' GROUP BY dt", [dt])
con.execute("INSERT INTO dws_bad SELECT dt, count(*), round(sum(amount),2) FROM ods_orders WHERE dt=? AND status='paid' GROUP BY dt", [dt])
print('append 两次后行数:', con.execute("SELECT count(*) FROM dws_bad WHERE dt=?", [dt]).fetchone()[0])

# 正例：先删后插（或 MERGE/overwrite），重跑多少次都只有一份
con.execute("CREATE TABLE IF NOT EXISTS dws_good(dt DATE, orders INT, gmv DOUBLE)")
for _ in range(2):
    con.execute("BEGIN")
    con.execute("DELETE FROM dws_good WHERE dt=?", [dt])
    con.execute("INSERT INTO dws_good SELECT dt, count(*), round(sum(amount),2) FROM ods_orders WHERE dt=? AND status='paid' GROUP BY dt", [dt])
    con.execute("COMMIT")
print('幂等两次后行数:', con.execute("SELECT count(*) FROM dws_good WHERE dt=?", [dt]).fetchone()[0])
PY
python3 idempotent_write.py
# 预期：append 两次 = 2 行；幂等写 = 1 行
```

### 第 4 步：用 cron 定时

```bash
crontab -l 2>/dev/null | head -3
# 添加（示例）：每天 03:10 跑调度器
# (crontab -l 2>/dev/null; echo "10 3 * * * cd $HOME/bd-lab/dq && $HOME/bd-venv/bin/python scheduler.py >> sched.log 2>&1") | crontab -
# 验证：crontab -l | grep scheduler
echo "提示：Rocky 需 systemctl enable --now crond；系统时区用 timedatectl 确认"
# 预期：打印提示
```

| 调度方式 | 适合 |
| --- | --- |
| cron | 单机、简单依赖 |
| systemd timer | 需要日志/依赖管理 |
| Airflow / DolphinScheduler | 多任务 DAG、可视化 |
| 云上托管 | 不想运维 |

## 四、动手 C：告警分级与值班手册

### 第 1 步：告警分级

| 级别 | 触发 | 通知方式 | 响应时限 |
| --- | --- | --- | --- |
| P0 | 核心表 0 行 / 门禁阻断 | 电话 + 群 | 15 分钟 |
| P1 | 延迟 > SLA / 对账不一致 | 群 @值班 | 1 小时 |
| P2 | 空值率上升 / 枚举新增 | 日报 | 次日 |
| P3 | 分布偏移 | 周报 | 观察 |

### 第 2 步：值班手册模板（可复制）

```bash
cat > runbook.md <<'MD'
# 报表 0 行 排查手册
1. 看调度：任务是否成功 / 是否跳过
2. 看上游：源表当天是否有分区（SELECT max(dt)）
3. 看门禁：quality.py 输出哪条规则失败
4. 看权限：账号是否可读源表
5. 修完重跑：必须是幂等写（先删分区再插）
6. 复盘：把这次原因补进规则库
MD
cat runbook.md | head -6
# 预期：打印手册前 6 行
```

### 第 3 步：把"及时性"也做成规则

```bash
cat > freshness.py <<'PY'
import duckdb
from datetime import date, timedelta
con = duckdb.connect('dq.duckdb')
latest = con.execute("SELECT max(dt) FROM ods_orders").fetchone()[0]
expect = date(2026, 12, 10)
print('最新分区:', latest, '期望:', expect)
print('新鲜度:', '正常' if latest >= expect else '过期，触发 P1 告警')
PY
python3 freshness.py
# 预期：正常（种子数据含 12-10）
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 报表 0 行 | 上游没产出/任务失败 | 源表 `max(dt)` |
| 报表翻倍 | 重跑用了 append | 写入模式 |
| 对账差一点 | 清洗条件不同步 | 两边 where 子句 |
| 每天都要人手动修 | 缺门禁 | 加规则 |
| 告警没人管 | 没有分级 | 定 P0–P3 |
| 任务链断在中间 | 依赖没声明 | DAG 定义 |

## 六、五个坑

1. **把校验放在下游**
   现象：脏数据已经进 DWS 才发现。
   怎么避免：门禁放在 ODS→DWD 之间。

2. **重跑不清分区**
   现象：数据翻倍。
   怎么避免：先删分区再插，或 `MERGE`。

3. **所有失败都告警到同一个人**
   现象：告警疲劳，P0 被淹。
   怎么避免：分级 + 分路由。

4. **只看行数不看业务指标**
   现象：行数正常但 GMV 少了 30%。
   怎么避免：加金额/比率类规则。

5. **cron 环境变量与交互式不同**
   现象：手动能跑，cron 跑失败。
   怎么避免：cron 里写绝对路径 + 显式 `cd`。

## 七、本章要点与练习

**要点**

- 质量规则分六类，每条规则一条 SQL，可自动判定；
- 门禁放在分层交界处，失败就阻断下游；
- 分层对账是发现"口径不同步"的最快手段；
- 调度三要素：依赖、重试、幂等；
- 告警必须分级，否则等于没有告警。

**练习**

1. 给 `quality.py` 加一条"空值率 < 5%"的规则并说明阈值依据。
2. 把 `build_dws` 改成"先删分区再插"，重跑 `reconcile.py` 验证一致。
3. 给 `scheduler.py` 加"失败重试 3 次 + 指数退避"，记录日志。
4. 用 `systemd timer` 替代 cron，写出 unit 文件。
5. 写一条 P0 告警的判定条件与通知路径。
