---
title: 日志：结构化、采集与查询（手把手）
module: 入门篇
summary: 从"grep 了半小时还是不知道谁把订单删了"讲起，先讲清日志分级与结构化字段的设计，再动手把一堆杂乱 print 改成 JSON 日志、按 trace_id 关联一条请求，最后用纯 Python 做一个可查询的小日志管道。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：全章用 Python 标准库 + `jq`，**不需要 ELK/Loki**；D 节给 journald 与 Loki 的对照。

| 系统 | 装 jq | 说明 |
| --- | --- | --- |
| Rocky 9/8 | `dnf install -y jq` | 推荐 |
| CentOS 7 | `yum install -y epel-release && yum install -y jq` | 可用 |
| Ubuntu / Debian | `apt install -y jq` | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 生成/处理日志 |
| jq | 命令行查 JSON |
| 磁盘 | 几十 MB |

```bash
python3 -V; jq --version; mkdir -p ~/cn-lab/obs3 && cd ~/cn-lab/obs3
# 预期：Python 3.9+；jq-1.6+
```

## 一、先弄懂：日志的四个要素

### 一条好日志要有

| 要素 | 例子 | 为什么 |
| --- | --- | --- |
| 时间 | ISO8601 带时区 | 跨时区对齐 |
| 级别 | INFO/WARN/ERROR | 过滤 |
| 位置 | service + 文件 | 定位 |
| 上下文 | trace_id/order_id/user | 关联 |

### 级别怎么用

| 级别 | 用途 | 生产是否输出 |
| --- | --- | --- |
| DEBUG | 变量细节 | 默认关 |
| INFO | 业务关键节点 | 是 |
| WARN | 可自愈异常 | 是 |
| ERROR | 需人处理 | 是 |
| FATAL | 进程将退出 | 是 |

### 结构化 vs 文本

| 维度 | 文本日志 | JSON 日志 |
| --- | --- | --- |
| 人看 | 友好 | 一般 |
| 机器查 | 靠正则，脆 | 按字段，稳 |
| 聚合 | 难 | 易 |
| 体积 | 小 | 略大 |

### 打日志的三条纪律

```text
1 不打印密码/token/身份证（脱敏）
2 一个请求一个 trace_id，全链路带上
3 错误日志要包含"做了什么、参数关键字段、期望什么"
```

## 二、动手 A：把杂乱 print 变成结构化日志

### 第 1 步：先看坏的写法

```bash
cat > bad.py <<'PY'
print("start")
print("user=" + "mizuno-ami" + " order=" + str(1024) + " ok")
print("error happened")
PY
python3 bad.py 2>&1 | tee bad.log
grep -c 'error' bad.log
# 预期：能 grep 到，但不知道哪个服务、什么时间、哪个请求
```

| 坏在哪 | 后果 |
| --- | --- |
| 无时间 | 无法排序 |
| 无级别 | 无法过滤 |
| 字符串拼接 | 无法按字段查 |
| 无 ID | 无法关联 |

### 第 2 步：改成 JSON 日志

```bash
cat > good.py <<'PY'
import json, logging, sys, uuid, datetime, os

class JsonFmt(logging.Formatter):
    def format(self, r):
        rec = {
            'ts': datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='milliseconds'),
            'level': r.levelname,
            'service': 'order-api',
            'msg': r.getMessage(),
            'trace_id': getattr(r, 'trace_id', '-'),
        }
        if r.exc_info:
            rec['exc'] = self.formatException(r.exc_info)
        return json.dumps(rec, ensure_ascii=False)

h = logging.StreamHandler(sys.stdout)
h.setFormatter(JsonFmt())
log = logging.getLogger('order'); log.addHandler(h); log.setLevel(logging.DEBUG)

def handle(order_id, user):
    tid = uuid.uuid4().hex[:12]
    log.info('收到下单请求', extra={'trace_id': tid})
    try:
        if order_id <= 0:
            raise ValueError('order_id 非法')
        log.info(f'订单创建成功 order={order_id} user={user}', extra={'trace_id': tid})
    except ValueError as e:
        log.error(f'订单创建失败 order={order_id} reason={e}', extra={'trace_id': tid}, exc_info=True)

handle(1024, '水野亚美')
handle(-1, '火野丽')
PY
python3 good.py 2>&1 | tee good.log
jq -c '{level,msg,trace_id}' good.log | head -5
# 预期：每行是合法 JSON；ERROR 行带 trace 与异常堆栈
```

### 第 3 步：按字段查询

```bash
jq -r 'select(.level=="ERROR") | "\(.ts) \(.service) \(.trace_id) \(.msg)"' good.log
jq -r 'select(.trace_id=="'$(jq -r 'select(.level=="ERROR")|.trace_id' good.log | head -1)'") | .msg' good.log
# 预期：先列出错误，再用 trace_id 拿到同一请求的全部日志
```

| 查询 | 命令 |
| --- | --- |
| 只看错误 | `jq 'select(.level=="ERROR")'` |
| 按 trace | `jq 'select(.trace_id=="xxx")'` |
| 统计各级别 | `jq -r .level good.log \| sort \| uniq -c` |
| 时间窗 | `jq 'select(.ts>"2026-12-13T00:00:00")'` |

## 三、动手 B：脱敏与采样

### 第 1 步：加脱敏

```bash
cat > mask.py <<'PY'
import re, json

RULES = [
    (re.compile(r'(\d{11})'), lambda m: m.group(1)[:3] + '****' + m.group(1)[-4:]),
    (re.compile(r'(token=)([A-Za-z0-9\-_]{8,})'), lambda m: m.group(1) + '***'),
    (re.compile(r'([\w.\-]+)@([\w.\-]+)'), lambda m: m.group(1)[:2] + '***@' + m.group(2)),
]

def mask(s):
    for pat, rep in RULES:
        s = pat.sub(rep, s)
    return s

for line in open('good.log', encoding='utf-8'):
    rec = json.loads(line)
    rec['msg'] = mask(rec['msg'])
    print(json.dumps(rec, ensure_ascii=False))
PY
echo '{"msg":"手机 13812345678 token=abcdEFGH1234 mail mizuno@ami.jp"}' > pii.log
python3 -c "
import json
from mask import mask
print(mask(json.loads(open('pii.log').read())['msg']))
" 2>/dev/null || python3 - <<'PY'
import re, json
s = json.loads(open('pii.log').read())['msg']
s = re.sub(r'(\d{11})', lambda m: m.group(1)[:3]+'****'+m.group(1)[-4:], s)
s = re.sub(r'(token=)([A-Za-z0-9\-_]{8,})', r'\1***', s)
s = re.sub(r'([\w.\-]+)@([\w.\-]+)', lambda m: m.group(1)[:2]+'***@'+m.group(2), s)
print(s)
PY
# 预期：手机中间打码、token 打码、邮箱前缀打码
```

### 第 2 步：按级别采样

```bash
cat > sample.py <<'PY'
import json, random

kept = 0; total = 0
with open('good.log', encoding='utf-8') as f, open('sampled.log', 'w', encoding='utf-8') as o:
    for line in f:
        total += 1
        rec = json.loads(line)
        # ERROR 全留，INFO 留 20%
        if rec['level'] != 'INFO' or random.random() < 0.2:
            o.write(line); kept += 1
print(f'输入 {total} 行，保留 {kept} 行（{kept/total:.0%}）')
PY
python3 sample.py
# 预期：ERROR 全部保留，INFO 抽样
```

| 策略 | 适用 |
| --- | --- |
| ERROR 全留 | 永远 |
| 高频 INFO 抽样 | 高 QPS |
| DEBUG 开窗口 | 排障期临时 |

### 第 3 步：日志轮转（不撑爆磁盘）

```bash
cat > rot.py <<'PY'
import os, glob

MAX_SIZE = 20 * 1024      # 演示用 20KB，生产 100MB
KEEP = 3

def rotate(path):
    if not os.path.exists(path) or os.path.getsize(path) < MAX_SIZE:
        return
    for i in range(KEEP - 1, 0, -1):
        src, dst = f'{path}.{i}', f'{path}.{i+1}'
        if os.path.exists(src): os.replace(src, dst)
    os.replace(path, path + '.1')
    print('rotated', path)

with open('big.log', 'a') as f:
    for i in range(2000):
        f.write('{"level":"INFO","msg":"' + 'x'*50 + '"}\n')
for _ in range(3):
    rotate('big.log')
    with open('big.log', 'a') as f:
        f.write('{"level":"INFO","msg":"after"}\n')
print(sorted(os.path.basename(p) for p in glob.glob('big.log*')))
PY
python3 rot.py
# 预期：big.log / .1 / .2 / .3，总量受控
```

## 四、动手 C：日志管道与系统日志

### 第 1 步：一个最小"采集-存储-查询"管道

```bash
cat > pipeline.py <<'PY'
import json, os, sqlite3, datetime

os.makedirs('store', exist_ok=True)
con = sqlite3.connect('store/logs.db')
con.execute('CREATE TABLE IF NOT EXISTS logs(ts TEXT, level TEXT, service TEXT, msg TEXT, trace_id TEXT)')
con.execute('CREATE INDEX IF NOT EXISTS idx_trace ON logs(trace_id)')

n = 0
for line in open('good.log', encoding='utf-8'):
    r = json.loads(line)
    con.execute('INSERT INTO logs VALUES(?,?,?,?,?)',
                (r['ts'], r['level'], r['service'], r['msg'], r['trace_id'])); n += 1
con.commit()
print('写入', n)

for row in con.execute("SELECT level, COUNT(*) FROM logs GROUP BY level"):
    print(row)
print('--- 按 trace 查 ---')
for row in con.execute("SELECT ts,msg FROM logs WHERE trace_id=(SELECT trace_id FROM logs WHERE level='ERROR' LIMIT 1)"):
    print(row)
PY
python3 pipeline.py
# 预期：写入行数、级别统计、按 trace 还原一条请求
```

### 第 2 步：journald（系统层日志）

```bash
journalctl -n 5 --no-pager 2>/dev/null || echo "无 systemd（容器内常见），用 /var/log 下的文件"
journalctl -u k3s -n 5 --no-pager 2>/dev/null || echo "本机无 k3s"
# 预期：能看到最近几条系统日志
```

| 系统 | 日志位置 | 命令 |
| --- | --- | --- |
| Rocky/Ubuntu/Debian（systemd） | journald | `journalctl -u x` |
| CentOS 7 | journald + `/var/log/messages` | 两者都可 |
| 容器 | stdout | `docker logs` / `kubectl logs` |

### 第 3 步：容器日志的三个注意点

| 问题 | 处置 |
| --- | --- |
| 日志写文件不写 stdout | 改为 stdout，交采集器 |
| 多行堆栈被拆行 | 用 multiline 规则 |
| 日志无轮转撑爆磁盘 | 配 max-size/max-file |

```bash
echo 'docker run --log-opt max-size=50m --log-opt max-file=3 ...'
# 预期：打印轮转参数（CentOS 7 的 Docker 同样支持）
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 查不到某请求日志 | 没有 trace_id | 是否注入 |
| 日志量暴涨 | DEBUG 未关/循环打日志 | 级别配置 |
| 磁盘满 | 无轮转 | `du -sh /var/log` |
| 多行堆栈断开 | 未配 multiline | 采集器配置 |
| 时间对不上 | 本地时区/无时区 | 统一 UTC |

## 六、五个坑

1. **打日志不带 ID**
   现象：出问题只能按时间猜。
   怎么避免：trace_id 贯穿。

2. **把密码打进日志**
   现象：合规事故。
   怎么避免：统一脱敏函数。

3. **ERROR 里只有"失败"**
   现象：无法定位。
   怎么避免：带关键参数与原因。

4. **生产开 DEBUG**
   现象：IO 打满、磁盘爆。
   怎么避免：默认 INFO，临时开窗。

5. **日志只留本地**
   现象：节点挂了两手空空。
   怎么避免：集中采集 + 保留策略。

## 七、本章要点与练习

**要点**

- 好日志四要素：时间、级别、位置、上下文；
- 结构化日志让"查"从正则变成字段；
- 脱敏、采样、轮转是上线三件套；
- trace_id 是关联全链路的钥匙；
- 日志量大时要靠采样与保留策略控成本。

**练习**

1. 给 `good.py` 增加 `duration_ms` 字段并统计 P95。
2. 把 `mask.py` 扩展到身份证与银行卡。
3. 用 `jq` 统计每小时的 ERROR 数。
4. 给 `pipeline.py` 加一个按时间范围查询的函数。
5. 说明为什么容器里日志应该写 stdout。
