---
title: 从故障到复盘：一套完整的排障流程（手把手）
module: 熟练篇
summary: 从"故障 40 分钟，前 30 分钟都在互相问是谁的锅"讲起，先讲清发现/定级/止血/定位/恢复/复盘六段与各段产物，再动手在本地模拟一次数据库连接池打满的故障，把六个阶段完整走一遍并产出时间线与复盘单。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：全章用 Python 标准库模拟服务与故障，**不需要真实数据库**。

| 系统 | Python | 说明 |
| --- | --- | --- |
| Rocky 9/8 | 3.9+ | 推荐 |
| CentOS 7 | `yum install -y python3` | 可用 |
| Ubuntu/Debian | 3.10+ | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 模拟服务 |
| curl | 触发 |
| 端口 | 8201 |

```bash
python3 -V; mkdir -p ~/cn-lab/obs6 && cd ~/cn-lab/obs6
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

## 一、先弄懂：六段流程

### 六段与产物

| 阶段 | 目标 | 产物 | 责任人 |
| --- | --- | --- | --- |
| 发现 | 知道坏了 | 告警/工单 | 监控 |
| 定级 | 多大影响 | 级别 + 影响面 | 值班 |
| 止血 | 先恢复 | 操作记录 | 值班 |
| 定位 | 找根因 | 证据链 | 负责人 |
| 恢复 | 回到正常 | 验证清单 | 值班 |
| 复盘 | 不再犯 | 复盘单 + 行动项 | lead |

### 三条铁律

```text
1 先止血，后根因（用户等不起你的好奇心）
2 每个动作都记录时间点（否则复盘靠回忆）
3 一人指挥，避免多头操作
```

### 定级看什么

| 维度 | 问题 |
| --- | --- |
| 范围 | 全部还是部分用户 |
| 严重度 | 不能用还是变慢 |
| 趋势 | 扩散还是收敛 |
| 可绕 | 有无降级方案 |

### 时间线模板

| 时间 | 事件 | 谁 | 证据 |
| --- | --- | --- | --- |
| 14:05 | 错误率告警 | 监控 | 告警截图 |
| 14:08 | 确认影响 | 值班 | 错误率曲线 |
| 14:12 | 扩容连接池 | 值班 | 变更记录 |

## 二、动手 A：制造一次"连接池打满"

### 第 1 步：写一个有连接池上限的服务

```bash
cat > svc.py <<'PY'
import time, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

POOL_MAX = 3
sem = threading.Semaphore(POOL_MAX)
STATS = {'ok': 0, 'timeout': 0, 'inflight': 0}

def fake_db(ms):
    time.sleep(ms / 1000)

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/stats':
            body = f"ok={STATS['ok']} timeout={STATS['timeout']} inflight={STATS['inflight']} pool={POOL_MAX}\n".encode()
            self.send_response(200); self.send_header('Content-Length', str(len(body)))
            self.end_headers(); self.wfile.write(body); return

        STATS['inflight'] += 1
        got = sem.acquire(timeout=1.0)      # 等连接超过 1s 就算失败
        if not got:
            STATS['timeout'] += 1; STATS['inflight'] -= 1
            body = b'pool exhausted\n'
            self.send_response(503); self.send_header('Content-Length', str(len(body)))
            self.end_headers(); self.wfile.write(body); return
        try:
            fake_db(800)                     # 慢查询 800ms
            STATS['ok'] += 1
            body = b'ok'
            self.send_response(200); self.send_header('Content-Length', '2')
            self.end_headers(); self.wfile.write(body)
        finally:
            sem.release(); STATS['inflight'] -= 1
    def log_message(self, *a): pass

ThreadingHTTPServer(('127.0.0.1', 8201), H).serve_forever()
PY
python3 svc.py &
sleep 1
curl -s http://127.0.0.1:8201/stats
# 预期：pool=3，ok=0
```

### 第 2 步：把并发压上去

```bash
cat > load.py <<'PY'
import concurrent.futures, urllib.request, time, collections

def one(i):
    try:
        with urllib.request.urlopen('http://127.0.0.1:8201/', timeout=3) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code
    except Exception:
        return 'ERR'

t0 = time.time()
with concurrent.futures.ThreadPoolExecutor(max_workers=20) as ex:
    codes = list(ex.map(one, range(200)))
print(collections.Counter(codes), f'{time.time()-t0:.1f}s')
PY
python3 load.py
curl -s http://127.0.0.1:8201/stats
# 预期：大量 503；stats 里 timeout 大幅上升
```

| 观察 | 含义 |
| --- | --- |
| 503 上升 | 连接池耗尽 |
| inflight 卡在高位 | 请求堆积 |
| 耗时接近 1s | 都在等连接 |

## 三、动手 B：按六段流程处置

### 第 1 步：发现 + 定级（写进时间线）

```bash
cat > timeline.md <<'MD'
| 时间 | 事件 | 人 | 证据 |
| --- | --- | --- | --- |
| T+0 | 压测开始后 503 增多 | 值班 | load.py 输出 |
| T+1 | 判定：部分请求失败，可重试 | 值班 | /stats timeout 上升 |
| T+2 | 定级 P1（非全量、可降级） | 值班 | 影响面：20 并发 |
MD
cat timeline.md
# 预期：定级有依据（范围 + 严重度 + 可绕）
```

### 第 2 步：止血（先做最稳的）

```bash
cat > mitigate.sh <<'SH'
#!/usr/bin/env bash
echo "止血动作候选："
echo " 1 限流：把入口并发从 20 降到 5（最快、最安全）"
echo " 2 扩容连接池：POOL_MAX 3 → 10（需重启，30s）"
echo " 3 降级：慢查询走缓存（需代码开关）"
echo "选择顺序：限流 > 扩容 > 降级（按恢复速度与风险）"
SH
chmod +x mitigate.sh && ./mitigate.sh
# 预期：三个候选，按"快而稳"排序
```

### 第 3 步：定位（证据链）

| 证据 | 命令 | 结论 |
| --- | --- | --- |
| 失败码分布 | `load.py` 输出 | 503 为主，非 500 |
| 池占用 | `/stats` inflight | 长时间打满 |
| 单次耗时 | 800ms | 慢查询占满连接 |
| 并发 | 20 | 远大于池大小 3 |

```bash
cat > rca.py <<'PY'
print("""根因链：
并发 20 → 每请求占连接 800ms → 需要并发连接 20×(0.8/1.0) ≈ 16
连接池仅 3 → 其余请求等 1s 超时 → 503
放大因素：慢查询 800ms（可优化到 100ms，则需求降到 2 个连接）
""")
PY
python3 rca.py
# 预期：能算清"需要多少连接"和"为什么不够"
```

### 第 4 步：恢复 + 验证

```bash
# 用扩容演示恢复（真实环境应改配置重启）
pkill -f 'python3 svc.py'; sleep 0.5
sed -i 's/POOL_MAX = 3/POOL_MAX = 12/' svc.py
python3 svc.py & sleep 1
python3 load.py
curl -s http://127.0.0.1:8201/stats
# 预期：503 大幅减少或消失；timeout 接近 0
```

| 验证项 | 标准 |
| --- | --- |
| 错误率 | 回到基线 |
| 延迟 | P95 回到 1s 内 |
| 池占用 | 不再长期打满 |
| 观察期 | 至少 30 分钟 |

## 四、动手 C：复盘单与行动项

### 第 1 步：写复盘（不追责）

```bash
cat > postmortem.md <<'MD'
# 复盘：连接池耗尽导致 503
## 影响
20 并发压测下约 60% 请求 503，持续 4 分钟（演练）。

## 时间线
见 timeline.md

## 根因
连接池 3，单请求占连接 800ms，20 并发需求 16 连接 → 排队超时。

## 为什么没早发现
只有错误率告警，没有"池占用率"指标与"等待时长"指标。

## 做对了什么
先限流止血，未直接改代码。

## 行动项
| 项 | 负责人 | 截止 | 验收 |
| --- | --- | --- | --- |
| 池占用率指标 + 80% 告警 | 水野亚美 | 12-20 | 面板可见 |
| 慢查询优化到 200ms | 火野丽 | 12-27 | P95 < 300ms |
| 池大小按并发公式配置 | 木野真琴 | 12-18 | 压测通过 |
| 值班手册补"限流优先" | 爱野美奈子 | 12-16 | 手册更新 |
MD
cat postmortem.md
# 预期：影响/时间线/根因/漏检/行动项齐全
```

### 第 2 步：行动项要可验收

| 差的行動项 | 好的行动项 |
| --- | --- |
| "加强监控" | "池占用 > 80% 持续 5 分钟告警，12-20 前上线" |
| "优化性能" | "慢查询 P95 < 300ms，压测报告为准" |
| "注意容量" | "按并发公式计算池大小并写入配置注释" |

### 第 3 步：把复盘变成资产

```bash
cat > kb.md <<'MD'
# 故障知识库条目
- 症状：503 突增 + inflight 高位
- 一分钟判断：看 /stats 的 timeout 与 inflight
- 止血：入口限流到 1/4 并发
- 根因公式：所需连接 ≈ 并发 × 单请求耗时 / 1s
- 关联：慢查询、连接池配置、压测基线
MD
cat kb.md
# 预期：下次同类故障 1 分钟能对上号
```

### 第 4 步：演练节奏

| 频率 | 内容 |
| --- | --- |
| 每月 | 一次单点故障演练 |
| 每季 | 一次依赖故障（DB/缓存/DNS） |
| 每半年 | 一次区域/机房级 |

```bash
echo "演练要有：脚本、判据、负责人、复盘；没有判据的演练等于聊天。"
# 预期：打印演练要求
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 503 集中爆发 | 池/线程/限流打满 | inflight 与等待时长 |
| 恢复后又复发 | 只扩容未治根因 | 单请求耗时 |
| 排障 30 分钟无进展 | 没有分工与时间线 | 指定指挥 |
| 复盘没有行动项 | 只写"人为失误" | 流程/监控缺口 |
| 同类故障重复 | 知识库未沉淀 | 条目检索 |

## 六、五个坑

1. **一上来查根因**
   现象：用户受影响时间翻倍。
   怎么避免：先止血。

2. **多头操作**
   现象：互相覆盖变更。
   怎么避免：一人指挥。

3. **不记录时间**
   现象：复盘全靠回忆。
   怎么避免：边做边记。

4. **复盘追责**
   现象：下次没人敢报。
   怎么避免：对事不对人。

5. **行动项无验收**
   现象：永远"进行中"。
   怎么避免：负责人 + 截止 + 验收标准。

## 七、本章要点与练习

**要点**

- 六段流程：发现→定级→止血→定位→恢复→复盘；
- 先止血后根因，一人指挥；
- 定级看范围/严重度/趋势/可绕；
- 连接需求 ≈ 并发 × 单请求耗时；
- 复盘产物是行动项，不是检讨书。

**练习**

1. 把 `POOL_MAX` 改成 1，观察 503 比例变化。
2. 把 `fake_db` 从 800ms 降到 100ms，重算所需连接数。
3. 给服务加 `/metrics` 暴露池占用率。
4. 用 timeline.md 格式记录一次真实小故障。
5. 写一份"依赖 DB 全挂"的演练脚本大纲。
