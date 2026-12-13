---
title: 网络监控与自动化：把"人工巡检"换成"指标 + 告警"（手把手）
module: 进阶篇
summary: 讲清网络监控采哪些指标、SNMP 与流采样怎么接、阈值告警怎么分级。本章用 Python 标准库从零做一个"接口流量 + 延迟 + 丢包"采集器，配套静态看板与分级告警规则，全程不依赖 Prometheus 也能跑通。
minutes: 195
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 不需要 SNMP 设备**：本章读 `/proc/net/dev`、`/sys/class/net`，并用 Python 起一个可控的 HTTP 探针。SNMP 与流采样给出对接方法，不强制。**没有 Docker 也能做完**。

| 系统 | Python 3 | snmp 工具（可选） | 说明 |
| --- | --- | --- | --- |
| Rocky 9/8 | 自带 | `dnf install -y net-snmp-utils` | 推荐 |
| CentOS 7 | `python3` | `yum install -y net-snmp-utils` | 已 EOL |
| Ubuntu/Debian | 自带 | `apt install -y snmp` | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 采集器 |
| `/proc` 可读 | 接口计数 |
| 200MB 空间 | 时序文件 |

```bash
python3 -V; head -3 /proc/net/dev; ls /sys/class/net
mkdir -p ~/cn-lab/net10 && cd ~/cn-lab/net10
# 预期：能读到接口字节数
```

## 一、先弄懂：网络监控采什么

### 四层指标

| 层 | 指标 | 采集方式 |
| --- | --- | --- |
| 设备 | CPU、内存、温度、电源、风扇 | SNMP / 厂商 API |
| 接口 | 收发字节、包数、错包、丢弃、up/down | SNMP IF-MIB / `/proc/net/dev` |
| 链路 | 延迟、丢包、抖动 | ICMP / 主动探测 |
| 流量 | 谁在占用（五元组 Top N） | NetFlow/sFlow/IPFIX |

### 四类告警

| 级别 | 例子 | 处置 |
| --- | --- | --- |
| P1 | 核心链路 down、丢包 > 5% | 立即 |
| P2 | 带宽 > 85% 持续 10 分钟 | 当日 |
| P3 | 错包增长 | 排期 |
| P4 | 配置漂移 | 周报 |

### 告警设计三条原则

```text
1 每个告警都必须"可行动"，否则删掉
2 分级 + 抑制（同一根因只报一次）
3 有恢复通知，不能只报故障
```

## 二、动手 A：从 /proc 采接口指标

### 第 1 步：读接口计数

```bash
cat > ifstat.py <<'PY'
import time, os

def read_dev():
    out = {}
    with open('/proc/net/dev') as f:
        for line in f.readlines()[2:]:
            name, data = line.split(':')
            cols = data.split()
            out[name.strip()] = {
                'rx_bytes': int(cols[0]), 'rx_pkts': int(cols[1]),
                'rx_errs': int(cols[2]), 'rx_drop': int(cols[3]),
                'tx_bytes': int(cols[8]), 'tx_pkts': int(cols[9]),
                'tx_errs': int(cols[10]), 'tx_drop': int(cols[11]),
            }
    return out

a = read_dev(); time.sleep(2); b = read_dev()
print(f"{'iface':<10}{'rx KB/s':>10}{'tx KB/s':>10}{'errs':>6}{'drops':>7}")
for name in b:
    if name == 'lo' or name not in a:
        continue
    dt = 2
    rxk = (b[name]['rx_bytes'] - a[name]['rx_bytes']) / dt / 1024
    txk = (b[name]['tx_bytes'] - a[name]['tx_bytes']) / dt / 1024
    errs = b[name]['rx_errs'] + b[name]['tx_errs']
    drops = b[name]['rx_drop'] + b[name]['tx_drop']
    print(f'{name:<10}{rxk:>10.1f}{txk:>10.1f}{errs:>6}{drops:>7}')
PY
python3 ifstat.py
# 预期：每块网卡 2 秒平均速率
```

| 字段 | 异常含义 |
| --- | --- |
| `rx_errs` 增长 | 物理层问题（线/光模块/双工） |
| `rx_drop` 增长 | 缓冲不足/CPU 处理不过来 |
| 速率长期贴上限 | 需扩带宽或限流 |

### 第 2 步：算带宽利用率

```bash
cat > bw_util.py <<'PY'
import time

def read(name):
    with open('/proc/net/dev') as f:
        for line in f:
            if line.strip().startswith(name + ':'):
                c = line.split(':')[1].split()
                return int(c[0]), int(c[8])
    return 0, 0

IFACE = 'eth0'
LINK_MBPS = 1000   # 按实际改
a = read(IFACE); time.sleep(3); b = read(IFACE)
dt = 3
rx = (b[0] - a[0]) * 8 / dt / 1e6
tx = (b[1] - a[1]) * 8 / dt / 1e6
print(f'{IFACE} rx={rx:.1f} Mbps tx={tx:.1f} Mbps 链路={LINK_MBPS} Mbps')
print(f'入向利用率 {rx/LINK_MBPS:.1%} 出向利用率 {tx/LINK_MBPS:.1%}')
print('告警阈值：>85% 持续 10 分钟 → P2')
PY
python3 bw_util.py
# 预期：给出 Mbps 与百分比
```

### 第 3 步：接口状态与错包趋势

```bash
python3 - <<'PY'
import os
for n in sorted(os.listdir('/sys/class/net')):
    st = open(f'/sys/class/net/{n}/operstate').read().strip()
    sp = open(f'/sys/class/net/{n}/speed').read().strip() if os.path.exists(f'/sys/class/net/{n}/speed') else '-'
    print(f'{n:<10}{st:<8}{sp:>6} Mbps')
PY
# 预期：up/down 一览；down 的物理口要告警
```

## 三、动手 B：主动探测（延迟与丢包）

### 第 1 步：起一个可控探针

```bash
python3 - <<'PY' &
import http.server, socketserver
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.send_header('Content-Length','2'); self.end_headers(); self.wfile.write(b'ok')
    def log_message(self, *a): pass
socketserver.TCPServer.allow_reuse_address = True
socketserver.TCPServer(('127.0.0.1', 18100), H).serve_forever()
PY
sleep 1; curl -sS -m 2 http://127.0.0.1:18100/; echo
# 预期：返回 ok
```

### 第 2 步：探测延迟并算分位

```bash
cat > probe.py <<'PY'
import time, socket, statistics

TARGET = ('127.0.0.1', 18100)
N = 20
lat = []
fail = 0
for _ in range(N):
    t0 = time.perf_counter()
    try:
        s = socket.create_connection(TARGET, timeout=1)
        s.sendall(b'GET / HTTP/1.0\r\n\r\n')
        s.recv(64)
        s.close()
        lat.append((time.perf_counter() - t0) * 1000)
    except Exception:
        fail += 1
    time.sleep(0.05)

if lat:
    lat.sort()
    def p(q):
        return lat[min(len(lat) - 1, int(len(lat) * q))]
    print(f'成功 {len(lat)}/{N}  丢包 {fail/N:.0%}')
    print(f'min {lat[0]:.1f}ms  p50 {p(.5):.1f}  p95 {p(.95):.1f}  max {lat[-1]:.1f}')
else:
    print('全部失败')
PY
python3 probe.py
# 预期：给出 p50/p95/max 与丢包率
```

| 指标 | 告警 |
| --- | --- |
| p95 延迟 > 基线 3 倍 | P2 |
| 丢包 > 1% | P2 |
| 丢包 > 5% | P1 |
| 全部失败 | P1 |

### 第 3 步：把指标写成时序（jsonl）

```bash
cat > collect.py <<'PY'
import json, time, socket, datetime, os

def if_bytes(name='eth0'):
    with open('/proc/net/dev') as f:
        for line in f:
            if line.strip().startswith(name + ':'):
                c = line.split(':')[1].split()
                return int(c[0]), int(c[8])
    return 0, 0

def probe(host='127.0.0.1', port=18100):
    t0 = time.perf_counter()
    try:
        s = socket.create_connection((host, port), timeout=1)
        s.sendall(b'GET / HTTP/1.0\r\n\r\n'); s.recv(64); s.close()
        return (time.perf_counter() - t0) * 1000, True
    except Exception:
        return 0.0, False

os.makedirs('metrics', exist_ok=True)
path = 'metrics/net.jsonl'
prev = if_bytes(); prev_t = time.time()
with open(path, 'a') as f:
    for i in range(5):
        time.sleep(2)
        cur = if_bytes(); now = time.time()
        dt = now - prev_t
        mbps = (cur[0] - prev[0]) * 8 / dt / 1e6
        lat, ok = probe()
        rec = {
            'ts': datetime.datetime.now().isoformat(timespec='seconds'),
            'rx_mbps': round(mbps, 2),
            'lat_ms': round(lat, 2),
            'ok': ok,
        }
        f.write(json.dumps(rec, ensure_ascii=False) + '\n')
        print(rec)
        prev, prev_t = cur, now
print('写入', path)
PY
python3 collect.py
# 预期：5 条记录，含速率/延迟/成功
```

## 四、动手 C：看板与分级告警

### 第 1 步：静态看板（一张 HTML）

```bash
cat > board.py <<'PY'
import json, html

rows = [json.loads(l) for l in open('metrics/net.jsonl') if l.strip()]
trs = ''.join(
    f"<tr><td>{html.escape(r['ts'])}</td><td>{r['rx_mbps']}</td>"
    f"<td>{r['lat_ms']}</td><td>{'✅' if r['ok'] else '❌'}</td></tr>"
    for r in rows
)
page = f"""<!doctype html><meta charset="utf-8"><title>网络指标</title>
<style>
body{{background:#0f1115;color:#e6e6e6;font:14px/1.6 system-ui;margin:0;padding:24px}}
h1{{font-size:18px;color:#ff8a3d}}
table{{border-collapse:collapse;width:100%;max-width:760px}}
th,td{{border-bottom:1px solid #262b33;padding:8px 10px;text-align:left}}
th{{color:#8b949e;font-weight:500}}
</style>
<h1>网络指标（{len(rows)} 条）</h1>
<table><tr><th>时间</th><th>入向 Mbps</th><th>延迟 ms</th><th>可用</th></tr>{trs}</table>
"""
open('board.html', 'w').write(page)
print('生成 board.html')
PY
python3 board.py
ls -l board.html
# 预期：生成可直接打开的看板
```

### 第 2 步：分级告警规则

```bash
cat > alert.py <<'PY'
import json

RULES = [
    ('P1', lambda r: not r['ok'], '探测失败'),
    ('P2', lambda r: r['rx_mbps'] > 850, '入向 > 850Mbps（85% of 1G）'),
    ('P2', lambda r: r['lat_ms'] > 50, '延迟 > 50ms'),
    ('P3', lambda r: r['lat_ms'] > 20, '延迟 > 20ms'),
]

rows = [json.loads(l) for l in open('metrics/net.jsonl') if l.strip()]
alerts = []
for r in rows:
    for level, fn, msg in RULES:
        if fn(r):
            alerts.append((level, r['ts'], msg))
            break   # 只报最高级

seen = set()
for level, ts, msg in alerts:
    key = (level, msg)
    if key in seen:      # 抑制重复
        continue
    seen.add(key)
    print(f'[{level}] {ts} {msg}')
print(f'共 {len(alerts)} 条，抑制后 {len(seen)} 条')
PY
python3 alert.py
# 预期：按 P1>P2>P3 只报最高级，并抑制重复
```

| 设计 | 说明 |
| --- | --- |
| 只报最高级 | 避免同一时刻刷屏 |
| 抑制重复 | 同根因一次 |
| 分级 | 决定通知渠道与时限 |

### 第 3 步：对接真实设备的三种方式

| 方式 | 适合 | 命令/库 |
| --- | --- | --- |
| SNMP | 交换机/防火墙 | `snmpwalk -v2c -c <ro> <ip> 1.3.6.1.2.1.2.2.1.10` |
| sFlow/NetFlow | 流量 Top N | 采集器 + 分析端 |
| 厂商 API | 云/新设备 | REST |

```bash
cat > snmp_map.md <<'MD'
# 常用 OID（IF-MIB）
- 接口描述：1.3.6.1.2.1.2.2.1.2
- 接口状态：1.3.6.1.2.1.2.2.1.8（1=up,2=down）
- 入向字节：1.3.6.1.2.1.2.2.1.10
- 出向字节：1.3.6.1.2.1.2.2.1.16
- 入向错包：1.3.6.1.2.1.2.2.1.14
MD
cat snmp_map.md
# 预期：五个必需 OID
```

### 第 4 步：巡检自动化（替掉人工）

```bash
cat > daily_check.sh <<'SH'
#!/usr/bin/env bash
echo "== $(date) 网络日检 =="
echo "-- 接口状态 --"; ip -br link
echo "-- 默认路由 --"; ip route | grep default || echo "无默认路由"
echo "-- 邻居异常 --"; ip neigh | grep -E 'FAILED|INCOMPLETE' || echo "无异常"
echo "-- 网关连通 --"; ping -c 3 -W 1 $(ip route | awk '/default/{print $3; exit}') 2>&1 | tail -2
echo "-- DNS --"; getent hosts example.com >/dev/null && echo DNS-OK || echo DNS-FAIL
SH
chmod +x daily_check.sh && ./daily_check.sh
# 预期：五段输出，可直接配 cron 每天跑
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 错包持续增长 | 物理层 | `ifstat.py` 的 errs |
| 丢包率高但链路 up | 拥塞/缓冲 | `rx_drop` |
| 延迟突增 | 路径变化/拥塞 | 分段探测 |
| 告警风暴 | 无分级无抑制 | `alert.py` |
| 看板数字和实际不符 | 采样间隔/单位错 | 核对 Mbps 换算 |
| 巡检靠人 | 无自动化 | `daily_check.sh` + cron |

## 六、五个坑

1. **只监控 up/down**
   现象：链路 up 但丢包 30% 不知道。
   怎么避免：加丢包与延迟。

2. **告警不分级**
   现象：所有人被 P4 吵醒。
   怎么避免：分级 + 抑制。

3. **采样间隔太长**
   现象：尖峰被平均掉。
   怎么避免：关键链路 10–30s。

4. **单位混用**
   现象：Mbps 与 MB/s 搞混，差 8 倍。
   怎么避免：统一比特。

5. **只看设备不看业务**
   现象：网络全绿但业务慢。
   怎么避免：加业务探针。

## 七、本章要点与练习

**要点**

- 四层指标：设备、接口、链路、流量；
- 错包看物理层，丢弃看缓冲；
- 主动探测要报 p50/p95 与丢包率；
- 告警必须分级 + 抑制 + 可行动；
- 巡检脚本化，别靠人。

**练习**

1. 用 `ifstat.py` 观察你机器 2 秒的收发速率。
2. 用 `probe.py` 对本地服务做 20 次探测，解读 p95。
3. 跑 `collect.py` 写 5 条时序，再生成 `board.html` 看板。
4. 用 `alert.py` 给你的指标加两条自定义规则。
5. 把 `daily_check.sh` 加进 crontab，每天 8 点跑。
