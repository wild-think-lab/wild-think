---
title: 日志治理与成本：分级、采样、保留、脱敏（手把手）
module: 熟练篇
summary: 从"一个月日志账单顶半台服务器"讲起，先讲清采集→处理→存储→查询四段管道与三级保留，再动手用 Python 搭一条带解析、脱敏、压缩、冷热分层和保留策略的小管道，并算清每天到底花多少钱。
minutes: 160
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：全章 Python 标准库 + `gzip`/`sqlite3`，**不需要 Loki/ELK**；D 节给 Filebeat → Loki 的配置对照。

| 系统 | 装 gzip | 说明 |
| --- | --- | --- |
| Rocky 9/8 | 自带 | 推荐 |
| CentOS 7 | 自带 | 可用 |
| Ubuntu/Debian | 自带 | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 管道脚本 |
| 磁盘 | 200MB |
| sqlite3 | Python 内置 |

```bash
python3 -V; gzip --version | head -1; mkdir -p ~/cn-lab/obs7 && cd ~/cn-lab/obs7
# 预期：Python 3.9+；gzip 可用
```

### 装法与发行版差异（Prometheus / Grafana / exporter）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Prometheus | 官方 tarball 解压到 `/usr/local/bin` | 同左（或 `dnf install -y golang-github-prometheus-prometheus`） | `apt install -y prometheus`（版本偏旧）或 tarball | 同 Ubuntu |
| 装 Grafana | 加官方源后 `yum install -y grafana` | `dnf install -y grafana` | `apt install -y grafana` | 同 Ubuntu |
| 装 node_exporter | 官方 tarball，四家同一份二进制 | 同左 | 同左 | 同左 |
| 系统指标工具 | `yum install -y sysstat` | `dnf install -y sysstat` | `apt install -y sysstat` | 同 Ubuntu |

> **EOL 坑**：CentOS 7 仓库里没有 Prometheus 包，必须用 tarball 或二进制；Grafana 官方源要求 systemd，CentOS 7 需 `systemctl daemon-reload` 后再 `enable --now grafana-server`。

## 一、先弄懂：四段管道与三级保留

### 四段管道

| 段 | 做什么 | 常见工具 |
| --- | --- | --- |
| 采集 | 从 stdout/文件拿 | Filebeat/Promtail/Fluent Bit |
| 处理 | 解析、脱敏、打标 | Vector/Fluent Bit/Lua |
| 存储 | 分片 + 索引 | Loki/ES/S3 |
| 查询 | 按字段检索 | Grafana/Kibana |

### 三级保留

| 层 | 时长 | 介质 | 成本 |
| --- | --- | --- | --- |
| 热 | 7 天 | SSD + 索引 | 高 |
| 温 | 30 天 | HDD + 压缩 | 中 |
| 冷 | 180 天+ | 对象存储 | 低 |

### 成本公式

```text
日成本 = 日日志量(GB) × 压缩后系数 × 单价(元/GB/月) / 30 × 保留天数
示例：100GB/天 × 0.15（gzip） × 0.35 元 × 30 天 / 30 ≈ 15.75 元/天
不压缩、全索引：100 × 1.0 × 3 元 ≈ 300 元/天 —— 差 19 倍
```

### 治理四件事

| 事 | 手段 | 效果 |
| --- | --- | --- |
| 减量 | 分级 + 关 DEBUG | 立刻 30%–70% |
| 压缩 | gzip/zstd | 5–10 倍 |
| 分层 | 热温冷 | 60% 成本 |
| 索引裁剪 | 只索引关键字段 | 50% |

## 二、动手 A：造一份"很贵的日志"

### 第 1 步：生成一天的量

```bash
cat > genlog.py <<'PY'
import json, random, datetime, os

os.makedirs('raw', exist_ok=True)
start = datetime.datetime(2026, 12, 13)
users = ['水冰月', '水野亚美', '火野丽', '木野真琴', '爱野美奈子']
paths = ['/api/order', '/api/pay', '/api/user', '/api/search']
levels = ['INFO'] * 90 + ['WARN'] * 7 + ['ERROR'] * 3

n = 0
with open('raw/app.log', 'w', encoding='utf-8') as f:
    for i in range(60000):
        t = start + datetime.timedelta(seconds=i // 2)
        rec = {
            'ts': t.isoformat(),
            'level': random.choice(levels),
            'service': 'order-api',
            'path': random.choice(paths),
            'user': random.choice(users),
            'phone': '138' + ''.join(random.choice('0123456789') for _ in range(8)),
            'token': ''.join(random.choice('abcdef0123456789') for _ in range(24)),
            'msg': 'request handled',
            'latency_ms': random.randint(20, 400),
            'payload': 'x' * random.randint(20, 60),
        }
        f.write(json.dumps(rec, ensure_ascii=False) + '\n'); n += 1
print('生成', n, '行', round(os.path.getsize('raw/app.log') / 1048576, 2), 'MB')
PY
python3 genlog.py
# 预期：6 万行，原始约 15–20MB
```

### 第 2 步：先算"不治理"的账

```bash
python3 - <<'PY'
import os
size_mb = os.path.getsize('raw/app.log') / 1048576
print(f'单日 {size_mb:.1f}MB → 月 {size_mb*30/1024:.2f}GB')
print(f'全量热存 30 天（3 元/GB）：{size_mb*30/1024*3:.2f} 元')
print(f'按 100 台同规模：{size_mb*30/1024*3*100:.0f} 元/月')
PY
# 预期：单机看着不多，乘上机器数就吓人
```

## 三、动手 B：管道四步（解析 → 脱敏 → 压缩 → 分层）

### 第 1 步：处理与脱敏

```bash
cat > pipeline.py <<'PY'
import json, gzip, os, re, datetime, collections

os.makedirs('hot', exist_ok=True)
os.makedirs('cold', exist_ok=True)

PHONE = re.compile(r'^(\d{3})\d{4}(\d{4})$')
def mask_phone(p): 
    m = PHONE.match(p); return f'{m.group(1)}****{m.group(2)}' if m else '***'

stats = collections.Counter()
kept = 0
with open('raw/app.log', encoding='utf-8') as f, \
     gzip.open('hot/app-2026-12-13.jsonl.gz', 'wt', encoding='utf-8', compresslevel=6) as g:
    for line in f:
        r = json.loads(line)
        stats[('level', r['level'])] += 1
        # 1) 正常 INFO 采样 20%，WARN/ERROR 全留
        if r['level'] == 'INFO' and hash(r['ts']) % 5 != 0:
            stats['dropped_sampling'] += 1
            continue
        # 2) 删无价值字段 + 脱敏
        r.pop('payload', None)
        r['phone'] = mask_phone(r['phone'])
        r['token'] = '***'
        # 3) 打标：环境 + 天分区
        r['env'] = 'prod'; r['dt'] = r['ts'][:10]
        g.write(json.dumps(r, ensure_ascii=False) + '\n')
        kept += 1; stats['kept'] += 1

print('保留', kept, '行；采样丢弃', stats['dropped_sampling'])
print('级别分布:', {k[1]: v for k, v in stats.items() if isinstance(k, tuple)})
print('压缩后大小:', round(os.path.getsize('hot/app-2026-12-13.jsonl.gz') / 1048576, 2), 'MB')
PY
python3 pipeline.py
# 预期：保留约 2.4 万行；压缩后 1–3MB（原始 15MB+）
```

| 动作 | 效果 |
| --- | --- |
| INFO 采样 20% | 减 75% |
| 删 payload | 减 20% |
| gzip | 再缩 5–8 倍 |

### 第 2 步：热温冷分层 + 保留

```bash
cat > tiering.py <<'PY'
import gzip, shutil, os, datetime, glob

TODAY = '2026-12-13'
HOT_KEEP_DAYS = 1
WARM_KEEP_DAYS = 7

# 1) 模拟"已过 1 天"：热 → 温（压缩保持），超过 7 天 → 冷（更高压缩）
os.makedirs('warm', exist_ok=True)
for f in glob.glob('hot/*.jsonl.gz'):
    day = f.split('-')[-3:]
    shutil.move(f, os.path.join('warm', os.path.basename(f)))
    print('hot → warm:', os.path.basename(f))

# 2) 温 → 冷：重压缩到 9 级
for f in glob.glob('warm/*.jsonl.gz'):
    dst = os.path.join('cold', os.path.basename(f))
    with gzip.open(f, 'rt', encoding='utf-8') as src, \
         gzip.open(dst, 'wt', encoding='utf-8', compresslevel=9) as out:
        shutil.copyfileobj(src, out)
    print('warm → cold:', os.path.basename(dst),
          round(os.path.getsize(dst) / 1048576, 2), 'MB')

# 3) 保留策略：超期删除
def cleanup(path, keep_days):
    now = datetime.date(2026, 12, 13)
    for f in glob.glob(path):
        d = f.rsplit('-', 3)
        try:
            day = datetime.date(int(d[-3]), int(d[-2]), int(d[-1].split('.')[0]))
        except Exception:
            continue
        if (now - day).days > keep_days:
            os.remove(f); print('expired:', os.path.basename(f))
cleanup('cold/*.jsonl.gz', 180)
PY
python3 tiering.py
ls -lh hot warm cold 2>/dev/null | head -12
# 预期：文件从 hot 移到 warm 再生成 cold；超期文件被删
```

### 第 3 步：算治理后的账

```bash
python3 - <<'PY'
import os, glob
raw = 17.0   # 原始 MB，按 genlog 实际值替换
g = lambda p: sum(os.path.getsize(f) for f in glob.glob(p)) / 1048576
hot, cold = g('hot/*.gz'), g('cold/*.gz')
print(f'原始 {raw:.1f}MB → 冷存 {cold:.2f}MB，压缩比 {raw/cold:.1f}x')
print(f'30 天冷存成本（0.35 元/GB）：{cold*30/1024*0.35:.3f} 元/台')
print(f'若不治理 30 天热存（3 元/GB）：{raw*30/1024*3:.1f} 元/台')
PY
# 预期：压缩比 8–20 倍，成本降一个数量级
```

| 方案 | 相对成本 |
| --- | --- |
| 原样全存 | 100% |
| 采样 + 压缩 | 15% |
| 再分层冷存 | 4% |

## 四、动手 C：查询与真实组件对照

### 第 1 步：给压缩日志建"轻索引"

```bash
cat > index.py <<'PY'
import gzip, glob, sqlite3, json

con = sqlite3.connect('index.db')
con.execute('CREATE TABLE IF NOT EXISTS idx(dt TEXT, level TEXT, path TEXT, ts TEXT, line_no INT)')
con.execute('DELETE FROM idx')
n = 0
for f in glob.glob('cold/*.gz'):
    with gzip.open(f, 'rt', encoding='utf-8') as fh:
        for i, line in enumerate(fh):
            r = json.loads(line)
            con.execute('INSERT INTO idx VALUES(?,?,?,?,?)', (r['dt'], r['level'], r['path'], r['ts'], i))
            n += 1
con.commit()
print('索引行数', n)
for row in con.execute("SELECT level, COUNT(*) FROM idx GROUP BY level"):
    print(row)
print('某接口 ERROR:')
for row in con.execute("SELECT ts FROM idx WHERE level='ERROR' AND path='/api/pay' LIMIT 3"):
    print(' ', row[0])
PY
python3 index.py
# 预期：索引只有元数据（几十 MB → 几 MB），按级别/接口秒查
```

| 索引什么 | 不索引什么 |
| --- | --- |
| 时间、级别、服务、接口 | 完整 msg、大字段 |

### 第 2 步：Filebeat → Loki 对照（生产常用）

```bash
cat > filebeat.yml <<'YAML'
filebeat.inputs:
  - type: container
    paths: ['/var/log/containers/*.log']
    processors:
      - add_kubernetes_metadata: ~
      - drop_event:
          when:
            equals: {log.level: debug}
processors:
  - decode_json_fields: {fields: ['message'], target: '', overwrite_keys: true}
  - drop_fields: {fields: ['payload', 'token'], ignore_missing: true}
output.logstash:
  hosts: ['loki-gateway:5044']
YAML
cat filebeat.yml
# 预期：采集 → 解析 JSON → 丢敏感/无用字段 → 输出
```

> 注意：Filebeat 7.x 在 CentOS 7 用 `rpm -ivh`；Rocky 9 用 `dnf install`；Ubuntu 用 `dpkg -i`。三者配置文件格式一致。

### 第 3 步：保留与合规的边界

| 要求 | 做法 |
| --- | --- |
| 等保/审计 180 天 | 冷层对象存储 + 不可变 |
| 个人信息最小化 | 采集端就脱敏 |
| 删除请求（被遗忘权） | 按 user 主键可定位删除 |
| 排障需要原文 | 热层留 7 天原文 |

```bash
echo "原则：热层保真、冷层保合规；敏感字段在采集端就脱敏，别指望存储端补。"
# 预期：打印原则
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 账单陡增 | 新增 DEBUG/新服务 | 按 service 分账 |
| 查询越来越慢 | 索引过大/分片多 | 索引字段数 |
| 冷数据查不到 | 生命周期已过期 | 保留策略 |
| 日志里有手机号 | 采集端未脱敏 | pipeline 规则 |
| 压缩比很低 | 已是高熵内容/未压缩 | 压缩算法与级别 |

## 六、五个坑

1. **全量索引所有字段**
   现象：索引比数据还大。
   怎么避免：只索引查询维度。

2. **采样把 ERROR 也采掉**
   现象：出事查不到。
   怎么避免：ERROR 全留。

3. **压缩后才脱敏**
   现象：敏感信息进冷存。
   怎么避免：采集端脱敏。

4. **保留策略写在文档里**
   现象：没人执行，磁盘爆。
   怎么避免：定时任务 + 告警。

5. **不按服务分账**
   现象：不知道谁在烧钱。
   怎么避免：标签 + 分账报表。

## 七、本章要点与练习

**要点**

- 日志成本 = 量 × 压缩系数 × 单价 × 天数；
- 减量优先：分级 + 采样 + 砍字段；
- 三级保留：热 7 天、温 30 天、冷 180 天；
- 只索引查询维度，别索引全文；
- 脱敏必须在采集端。

**练习**

1. 把 INFO 采样率从 20% 调到 5%，重算成本。
2. 给 `pipeline.py` 加"按 service 分文件"。
3. 用 `index.py` 查某用户全部 ERROR。
4. 写一份日志保留策略表（热/温/冷 + 合规要求）。
5. 估算你司当前日志月成本并给出三条降本措施。
