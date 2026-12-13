---
title: 性能问题排查：CPU / 内存 / IO / 网络（手把手）
module: 进阶篇
summary: 从"扩容三倍还是慢"讲起，先讲清利用率、饱和度、尾延迟三个视角，再动手用 Python 分别造出 CPU 饱和、内存抖动、IO 排队、网络延迟四类瓶颈，各用一套指标判读，并算出"扩到哪里才够"。
minutes: 180
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：`sysstat`（iostat/pidstat）与 `stress-ng` 需自行安装；CentOS 7 的 stress-ng 需 EPEL。

| 系统 | 装 sysstat | 装 stress-ng（可选） |
| --- | --- | --- |
| Rocky 9/8 | `dnf install -y sysstat` | `dnf install -y stress-ng` |
| CentOS 7 | `yum install -y sysstat` | `yum install -y epel-release && yum install -y stress-ng` |
| Ubuntu/Debian | `apt install -y sysstat` | `apt install -y stress-ng` |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Linux 2C2G+ | 实验 |
| Python 3.9+ | 造负载 |
| 磁盘 200MB 空闲 | IO 实验 |

```bash
nproc; free -m | head -2; df -h / | tail -1
mkdir -p ~/cn-lab/ts8 && cd ~/cn-lab/ts8
# 预期：核数、内存、磁盘使用率
```

## 一、先弄懂：三个视角

### 三个视角

| 视角 | 问题 | 指标 |
| --- | --- | --- |
| 利用率 | 资源用了多少 | %usr、内存 used、%util |
| 饱和度 | 有多少在排队 | load、run queue、await |
| 尾延迟 | 最慢的那批多慢 | P95/P99 |

### 关键认知

```text
利用率 70% 且无排队 = 健康
利用率 50% 但排队严重 = 有问题（锁、单线程、连接池）
所以：饱和度比利用率更能说明"够不够"。
```

### 四类瓶颈的指纹

| 类型 | 指纹 |
| --- | --- |
| CPU | %us 高、run queue 长、load > 核数 |
| 内存 | available 低、si/so 非 0、GC 频繁 |
| IO | %wa 高、await 高、%util 近 100 |
| 网络 | 重传、RTT 抬升、带宽打满 |

## 二、动手 A：CPU 与内存

### 第 1 步：CPU 饱和

```bash
cat > cpu_load.py <<'PY'
import multiprocessing as mp, time

def burn(_):
    t0 = time.time()
    while time.time() - t0 < 30:
        pass

if __name__ == '__main__':
    n = mp.cpu_count()
    print('启动', n + 2, '个进程（故意超过核数，制造排队）')
    with mp.Pool(n + 2) as p:
        p.map(burn, range(n + 2))
PY
python3 cpu_load.py & sleep 8
uptime; vmstat 1 3
# 预期：load 超过核数；vmstat 的 r 列 > 核数
```

| 指标 | 判读 |
| --- | --- |
| load > 核数 | 有排队 |
| `r` 持续 > 核数 | 可运行队列堆积 |
| `%us` 接近 100×核数 | CPU 打满 |
| `%sy` 高 | 系统调用/上下文切换 |

### 第 2 步：算"需要多少核"

```bash
cat > capacity.py <<'PY'
def need_cores(peak_qps, cpu_ms_per_req, target_util=0.7):
    # 每秒需要的 CPU 秒数 = QPS × 单请求 CPU 毫秒 / 1000
    cpu_seconds = peak_qps * cpu_ms_per_req / 1000
    return cpu_seconds / target_util

for qps, ms in ((500, 8), (500, 20), (2000, 8)):
    print(f'峰值 {qps} QPS、单请求 {ms}ms CPU → 需 {need_cores(qps, ms):.1f} 核（70% 利用率）')
PY
python3 capacity.py
# 预期：单请求 CPU 时间才是扩缩容的决定因素
```

### 第 3 步：内存抖动

```bash
cat > mem_load.py <<'PY'
import time
data = []
for r in range(12):
    data.append(bytearray(40 * 1024 * 1024))   # 每次 40MB
    time.sleep(0.5)
    print(f'{(r+1)*40}MB', flush=True)
time.sleep(3)
data.clear()
print('释放')
PY
python3 mem_load.py & sleep 4
free -m; vmstat 1 3
# 预期：available 下降；若触发 swap，si/so 非 0
```

| 指标 | 判读 |
| --- | --- |
| `available` 下降 | 真实占用 |
| `si/so` 非 0 | 在用 swap，性能骤降 |
| `pgmajfault` 高 | 频繁缺页 |
| RSS 不回落 | 可能泄漏 |

## 三、动手 B：IO 与网络

### 第 1 步：IO 排队

```bash
cat > io_load.py <<'PY'
import os, time
path = '/tmp/ts8_io.bin'
t0 = time.time()
with open(path, 'wb') as f:
    for i in range(300):
        f.write(os.urandom(256 * 1024))    # 每块 256KB 随机数据（不可压缩）
        f.flush()
        os.fsync(f.fileno())
print(f'写入 75MB 同步落盘耗时 {time.time()-t0:.1f}s')
PY
python3 io_load.py & sleep 4
iostat -x 1 2 2>/dev/null | tail -6 || vmstat 1 3
# 预期：%util 接近 100，await 上升
```

| iostat 列 | 判读 |
| --- | --- |
| `%util` | ≈100 表示饱和 |
| `await` | 单次 IO 平均耗时 |
| `aqu-sz`/`avgqu-sz` | 排队长度 |
| `r/s` `w/s` | IOPS |

### 第 2 步：换成"批量写 + 一次 fsync"

```bash
python3 - <<'PY'
import os, time
path = '/tmp/ts8_io2.bin'
t0 = time.time()
with open(path, 'wb') as f:
    for i in range(300):
        f.write(os.urandom(256 * 1024))
    f.flush(); os.fsync(f.fileno())
print(f'批量写 75MB 一次落盘 {time.time()-t0:.1f}s')
PY
rm -f /tmp/ts8_io*.bin
# 预期：耗时显著下降 —— 瓶颈是 fsync 次数而非数据量
```

### 第 3 步：网络延迟与带宽

```bash
python3 - <<'PY' &
import socket, time
s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(('127.0.0.1', 8701)); s.listen(5)
conn, _ = s.accept()
conn.sendall(b'x' * (16 * 1024 * 1024))   # 16MB
conn.close()
PY
sleep 0.5
python3 - <<'PY'
import socket, time
t0 = time.time()
s = socket.create_connection(('127.0.0.1', 8701))
total = 0
while True:
    b = s.recv(64 * 1024)
    if not b: break
    total += len(b)
dt = time.time() - t0
print(f'接收 {total/1048576:.1f}MB 用时 {dt:.2f}s → {total/1048576/dt:.1f} MB/s')
PY
# 预期：回环带宽很高（数百 MB/s 到 GB/s）
```

| 指标 | 判读 |
| --- | --- |
| 带宽 = 数据量/时间 | 是否接近网卡上限 |
| 重传率 | `ss -ti` 的 retrans |
| RTT | `ping`/`ss -ti` 的 rtt |
| 窗口受限 | 带宽延迟积不足 |

```bash
ss -ti 2>/dev/null | head -6
# 预期：能看到 rtt 与 retrans 字段（有连接时）
```

## 四、动手 C：尾延迟与扩容判断

### 第 1 步：造长尾

```bash
cat > tail.py <<'PY'
import random, statistics

# 模拟 1000 次请求：95% 快，5% 慢
lat = [random.uniform(20, 40) for _ in range(950)] + [random.uniform(400, 1200) for _ in range(50)]
lat.sort()
def p(q): return lat[int(len(lat) * q) - 1]
print(f'平均 {statistics.mean(lat):.0f}ms  P50 {p(0.5):.0f}ms  P95 {p(0.95):.0f}ms  P99 {p(0.99):.0f}ms')
print('结论：平均看着健康，P99 已超 1s —— 扩容前先看长尾来源')
PY
python3 tail.py
# 预期：平均 ~50ms，P99 上千 ms
```

### 第 2 步：判断"加机器有没有用"

| 长尾来源 | 加机器有效 | 说明 |
| --- | --- | --- |
| CPU 排队 | 有效 | 线性分摊 |
| 单点锁/单线程 | 无效 | 需改架构 |
| 下游慢 | 无效 | 需优化下游 |
| GC 停顿 | 部分 | 调堆/换 GC |
| 连接池小 | 无效 | 调池 |

```bash
cat > expand.py <<'PY'
def works(cause):
    m = {'cpu_queue': '有效', 'global_lock': '无效', 'slow_downstream': '无效',
         'gc_pause': '部分有效', 'small_pool': '无效'}
    return m.get(cause, '未知')

for c in ['cpu_queue', 'global_lock', 'slow_downstream', 'gc_pause', 'small_pool']:
    print(f'{c:<18}加机器：{works(c)}')
PY
python3 expand.py
# 预期：三项目标明确指出扩容无效
```

### 第 3 步：压测找拐点

```bash
cat > knee.py <<'PY'
import random

# 模拟：并发上升 → 吞吐上升，直到某点排队导致吞吐下降
def throughput(conc):
    if conc <= 32:
        return conc * 100 / (1 + conc * 0.01)          # 近似线性
    return 3200 / (1 + (conc - 32) * 0.05)             # 过载后下降

best = max(((c, throughput(c)) for c in range(1, 200)), key=lambda x: x[1])
print(f'吞吐拐点在并发 {best[0]}，峰值 {best[1]:.0f} req/s')
print('超过拐点继续加压：吞吐下降、延迟暴涨 —— 说明这里就是容量上限')
PY
python3 knee.py
# 预期：给出拐点并发与峰值吞吐
```

| 现象 | 结论 |
| --- | --- |
| 并发↑ 吞吐↑ 延迟平 | 还有余量 |
| 并发↑ 吞吐平 延迟↑ | 接近拐点 |
| 并发↑ 吞吐↓ 延迟暴涨 | 已过载，需限流 |

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| CPU 50% 但很慢 | 锁/单线程/等下游 | 线程栈、run queue |
| 扩容无效 | 瓶颈不在本服务 | 依赖与锁 |
| 磁盘 %util 100 | IO 饱和 | 减少 fsync/换盘 |
| 内存不回落 | 泄漏/缓存无上限 | RSS 趋势 |
| P99 高平均正常 | 长尾（GC/重试/慢依赖） | P99 分解 |
| 过载后吞吐下降 | 排队反噬 | 限流 |

## 六、五个坑

1. **用平均判断性能**
   现象：用户仍抱怨。
   怎么避免：P95/P99。

2. **只看利用率不看排队**
   现象：50% 利用率却超时。
   怎么避免：看 run queue 与 await。

3. **盲目扩容**
   现象：成本翻倍无效。
   怎么避免：先定位瓶颈类型。

4. **压测不找拐点**
   现象：不知道上限在哪。
   怎么避免：阶梯加压。

5. **忽略 swap**
   现象：偶发卡顿无解释。
   怎么避免：`vmstat` 看 si/so。

## 七、本章要点与练习

**要点**

- 三视角：利用率、饱和度、尾延迟；
- 饱和度比利用率更能说明够不够；
- 四类瓶颈有各自指纹，先分类再优化；
- 扩容只对"可分摊"的瓶颈有效；
- 压测要找拐点，不是找最大值。

**练习**

1. 用 `cpu_load.py` 把进程数改成 1，对比 load 变化。
2. 让 `mem_load.py` 超过物理内存，观察 si/so。
3. 用 `iostat` 对比"逐次 fsync"与"批量 fsync"。
4. 用 `knee.py` 的模型算出你服务的容量上限。
5. 列出你系统里 P99 最可能高的三个原因。
