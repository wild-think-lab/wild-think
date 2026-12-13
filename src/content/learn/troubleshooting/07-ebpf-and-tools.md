---
title: 观测工具链：从 top 到 strace 到 eBPF 怎么选（手把手）
module: 熟练篇
summary: 从"装了 20 个工具，出事还是不知道用哪个"讲起，先讲清工具按"回答什么问题、代价多大"分成四层，再动手用 top/pidstat/strace/ss/bpftrace(可选) 依次回答同一个问题的四层细节，并给出选型表与禁用场景。
minutes: 170
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 部分工具需 root 或内核支持**：`strace`/`bpftrace` 在容器内常被限制；CentOS 7 内核 3.10 对 eBPF 支持有限，建议用 BCC 工具集。

| 系统 | 装 strace | sysstat | eBPF |
| --- | --- | --- | --- |
| Rocky 9 | `dnf install -y strace` | `dnf install -y sysstat` | `bpftrace`/bcc |
| Rocky 8 | 同上 | 同上 | 可用（内核 4.18） |
| CentOS 7 | `yum install -y strace` | `yum install -y sysstat` | 内核 3.10，仅部分 BCC |
| Ubuntu/Debian | `apt install -y strace` | `apt install -y sysstat` | 可用 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Linux（可 root） | 实验 |
| Python 3.9+ | 造负载 |
| 一个可 strace 的进程 | 自己起 |

```bash
id -u; which strace pidstat ss 2>/dev/null; uname -r
mkdir -p ~/cn-lab/ts7 && cd ~/cn-lab/ts7
# 预期：root；工具路径；内核版本
```

## 一、先弄懂：工具四层

### 四层

| 层 | 回答 | 工具 | 代价 |
| --- | --- | --- | --- |
| 全局 | 现在谁在吃资源 | top/vmstat/iostat | 极低 |
| 进程 | 哪个进程、哪个线程 | pidstat/top -H | 低 |
| 系统调用 | 它在等什么/失败在哪 | strace/perf | 中高（会拖慢） |
| 内核态 | 无侵入看全链路 | bpftrace/BCC | 中 |

### 选型口诀

```text
先看全局（1 分钟）→ 锁定进程（2 分钟）→ 再上 strace（5 分钟）→ 最后 eBPF（特殊场景）
不要一上来 strace：它会放大延迟，生产慎用。
```

### 代价与风险

| 工具 | 风险 |
| --- | --- |
| strace -f | 拖慢数倍，可能引发超时 |
| perf record | 采样开销小，但符号缺失难读 |
| bpftrace | 需要内核支持与权限 |
| tcpdump 全量 | 磁盘与 CPU 双杀 |

## 二、动手 A：四层回答同一个问题

### 第 1 步：造一个"时快时慢"的进程

```bash
cat > work.py <<'PY'
import time, os, random

def busy(ms):
    t0 = time.time()
    while (time.time() - t0) * 1000 < ms:
        pass

for i in range(40):
    busy(random.randint(20, 120))     # CPU
    time.sleep(random.uniform(0.05, 0.3))   # 等 IO/睡眠
    with open('/tmp/ts7_io.txt', 'a') as f:
        f.write('x' * 2048 + '\n')    # 磁盘写
print('pid', os.getpid(), 'done')
PY
python3 work.py & PID=$!
echo "PID=$PID"; sleep 2
# 预期：拿到 PID，进程在跑
```

### 第 2 步：第一层——全局

```bash
top -b -n1 | head -12
vmstat 1 3
# 预期：能看到 %us 与 %wa；vmstat 的 r/b 列显示运行与阻塞队列
```

| 列 | 看什么 |
| --- | --- |
| `%us` | 用户态计算 |
| `%wa` | 等磁盘 |
| `r` | 可运行队列（> 核数=排队） |
| `b` | 阻塞（IO） |

### 第 3 步：第二层——进程/线程

```bash
pidstat -p $PID 1 3 2>/dev/null || echo "无 pidstat，用 top -H"
top -b -H -n1 -p $PID | head -10
# 预期：pidstat 给出 %usr/%system；top -H 看到单线程为主
```

### 第 4 步：第三层——系统调用

```bash
timeout 3 strace -c -p $PID 2>&1 | tail -12 || echo "strace 不可用（容器/权限）"
timeout 3 strace -f -e trace=openat,write -p $PID 2>&1 | head -10 || true
# 预期：-c 给出调用耗时排行；能看到 write 到 /tmp/ts7_io.txt
```

| strace 输出 | 含义 |
| --- | --- |
| `% time` 最高 | 该调用最耗时 |
| 大量 `EAGAIN` | 非阻塞轮询 |
| `ETIMEDOUT` | 下游/网络 |
| `ENOENT` | 文件/配置缺失 |

### 第 5 步：第四层——eBPF（可选）

```bash
which bpftrace >/dev/null 2>&1 && echo "bpftrace 可用" || echo "无 bpftrace，可跳过（不影响结论）"
sudo timeout 5 bpftrace -e 'tracepoint:syscalls:sys_enter_write { @[comm] = count(); }' 2>/dev/null | tail -8 || echo "内核不支持或权限不足"
# 预期：能看到按进程统计的 write 次数
```

## 三、动手 B：用工具链定位一个真实症状

### 第 1 步：制造"看起来 CPU 不高但很慢"

```bash
cat > slowio.py <<'PY'
import time
for i in range(200):
    with open('/tmp/ts7_big.bin', 'a') as f:
        f.write('y' * 1024 * 512)      # 每次 512KB，同步写
        f.flush()
        import os
        os.fsync(f.fileno())           # 强制落盘
    time.sleep(0.01)
print('done')
PY
python3 slowio.py & PID2=$!
sleep 3
top -b -n1 | head -8
# 预期：%us 不高，%wa 明显上升
```

### 第 2 步：按四层确认

```bash
echo "--- 1 全局 ---"; vmstat 1 2 | tail -1
echo "--- 2 进程 ---"; pidstat -d -p $PID2 1 2 2>/dev/null | tail -3 || echo "用 iostat 替代"
echo "--- 3 调用 ---"; timeout 2 strace -c -p $PID2 2>&1 | grep -E 'fsync|write' | head -3 || true
echo "--- 4 磁盘 ---"; iostat -x 1 2 2>/dev/null | tail -5 || echo "无 iostat"
# 预期：瓶颈指向 fsync/磁盘，而不是 CPU
```

| 证据 | 结论 |
| --- | --- |
| `%wa` 高 + `fsync` 多 | 同步写盘 |
| `iostat` 的 `%util` 接近 100 | 盘饱和 |
| `await` 高 | 单次 IO 慢 |

### 第 3 步：处置验证

```bash
kill $PID2 2>/dev/null; rm -f /tmp/ts7_big.bin
# 改批量写 + 不每次 fsync
python3 - <<'PY'
import time
t0 = time.time()
with open('/tmp/ts7_big2.bin', 'w') as f:
    for i in range(200):
        f.write('y' * 1024 * 512)
    f.flush()
    import os; os.fsync(f.fileno())    # 只 fsync 一次
print(f'批量写 200 次耗时 {time.time()-t0:.2f}s')
PY
rm -f /tmp/ts7_big2.bin
# 预期：耗时显著低于逐次 fsync
```

## 四、动手 C：选型表与禁用场景

### 第 1 步：按问题选工具

| 问题 | 首选 | 备选 |
| --- | --- | --- |
| 谁在吃 CPU | top/pidstat | perf top |
| 内存去哪了 | free/ps RSS | smem |
| 磁盘慢 | iostat | iotop |
| 网络慢/丢包 | ss/ping | tcpdump |
| 进程卡住 | strace | /proc/PID/stack |
| 偶发长尾 | bpftrace | perf |
| 容器内不可见 | nsenter | crictl |

```bash
cat > picker.py <<'PY'
table = [
    ('CPU 高', 'top → pidstat -u → perf top'),
    ('内存涨', 'free → ps --sort=-rss → /proc/PID/smaps'),
    ('IO 慢', 'iostat -x → pidstat -d → strace fsync'),
    ('网络', 'ss -s → ping -c → tcpdump'),
    ('卡死', 'ps stat → strace -p → /proc/PID/stack'),
    ('偶发', 'bpftrace/perf（低采样）'),
]
for sym, path in table:
    print(f'{sym:<8}{path}')
PY
python3 picker.py
# 预期：六类症状对应工具链
```

### 第 2 步：什么时候不该用

| 场景 | 原因 | 替代 |
| --- | --- | --- |
| 生产高峰期 strace -f | 拖慢数倍 | 先采样/perf |
| 全量 tcpdump | 磁盘爆 | 过滤 + 限包数 |
| 容器内 bpftrace | 权限/内核限制 | 宿主机 nsenter |
| CentOS 7 强上 BCC 新工具 | 内核 3.10 不支持 | 用 sysstat/strace |

```bash
cat > danger.md <<'MD'
# 高危用法清单
- strace -f 长时间挂在高 QPS 进程上（延迟放大 2–10 倍）
- tcpdump 不加 -c 与过滤（磁盘写满）
- perf record 全系统高频率采样（CPU 开销）
- 在业务容器内执行需要 CAP_SYS_ADMIN 的工具（失败或影响）
MD
cat danger.md
# 预期：四条高危可对照
```

### 第 3 步：把工具链写进排查单

```bash
cat > runbook-tools.md <<'MD'
## 症状 → 工具 → 判据
| 症状 | 命令 | 判据 |
| --- | --- | --- |
| 整体卡 | `uptime; vmstat 1 3` | load > 核数 或 %wa > 20% |
| 单进程高 | `pidstat -p PID 1 3` | %usr 持续 > 80% |
| 线程级 | `top -H -p PID` | 单线程占满 |
| 等什么 | `strace -c -p PID`（短时） | 某调用占 %time 大头 |
| 写盘慢 | `iostat -x 1` | %util≈100 或 await 高 |
| 网络 | `ss -s; ss -lnt` | Send-Q 堆积 |
MD
cat runbook-tools.md
# 预期：六行可直接用
```

### 第 4 步：容器场景补充

| 场景 | 做法 |
| --- | --- |
| 容器内无工具 | 宿主机 `nsenter -t <pid> -n -p` |
| 看不到其他容器进程 | `crictl ps` / `docker ps` + 宿主 PID |
| 内核限制 | 用 `/proc` 与 `ss` 这类轻量工具 |

```bash
echo "容器排查口诀：先上宿主机，用 PID 命名空间切入，再跑工具。"
# 预期：打印口诀
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| CPU 不高但慢 | IO/锁/网络 | `%wa`、strace |
| strace 后更慢 | 工具开销 | 缩短时间/换 perf |
| 工具都装了但不会用 | 无选型表 | 按症状查 |
| 容器内工具报权限 | 缺 capability | nsenter 到宿主 |
| 抓包文件巨大 | 未过滤 | `-c` + 表达式 |

## 六、五个坑

1. **一上来 strace**
   现象：把慢变成更慢。
   怎么避免：先看全局。

2. **top 只看第一屏**
   现象：漏掉线程与子进程。
   怎么避免：`-H`、`pidstat`。

3. **tcpdump 不限量**
   现象：磁盘满引发二次故障。
   怎么避免：`-c 1000` + 过滤。

4. **迷信新工具**
   现象：CentOS 7 上跑不起来。
   怎么避免：先看内核版本。

5. **不留证据**
   现象：事后无法复盘。
   怎么避免：把关键输出存文件。

## 七、本章要点与练习

**要点**

- 工具四层：全局 → 进程 → 系统调用 → 内核态；
- 顺序不能倒，先低代价后高代价；
- strace 会放大延迟，生产短时使用；
- 容器排查先上宿主机再 nsenter；
- 工具选择按"症状"查表，不按"流行度"。

**练习**

1. 用 `pidstat -w` 观察上下文切换，判断是否线程过多。
2. 用 `strace -c` 找出某进程最耗时的三个系统调用。
3. 用 `iostat -x 1` 判断磁盘是否饱和。
4. 在容器里尝试 bpftrace 并记录失败原因。
5. 写出你环境里"CPU 高/IO 慢/网络慢"三条工具链。
