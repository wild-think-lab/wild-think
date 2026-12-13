---
title: 系统层排错：CPU、内存、磁盘、进程（手把手）
module: 入门篇
summary: 从"机器卡到 SSH 都登不上"讲起，先讲清四类资源各自的典型症状与判读依据，再动手复现四类问题：CPU 跑满、内存被吃、磁盘写满、进程僵死，每个都用一条命令定位并给出处置。
minutes: 170
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：`top`/`free`/`df`/`ps` 各发行版都有；`iostat`/`pidstat` 需装 sysstat；`fallocate` 在 CentOS 7 与 Ubuntu 都可用。

| 系统 | 装 sysstat |
| --- | --- |
| Rocky 9/8 | `dnf install -y sysstat` |
| CentOS 7 | `yum install -y sysstat` |
| Ubuntu/Debian | `apt install -y sysstat` |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Linux（可用云主机） | 2C2G 即可 |
| sysstat（可选） | iostat/pidstat |
| 磁盘空间 | 至少 1GB 空闲（会造大文件，注意清理） |

```bash
python3 -V; free -m | head -2; df -h / | tail -1
mkdir -p ~/cn-lab/ts2 && cd ~/cn-lab/ts2
# 预期：能看到内存与根分区使用率
```

> ⚠️ 本章会故意占 CPU/内存/磁盘，**请在自己可控的机器上做**，做完按每节的清理步骤删除。

## 一、先弄懂：四类资源与判读

### 四类资源

| 资源 | 满了会怎样 | 第一命令 |
| --- | --- | --- |
| CPU | 响应变慢、负载高 | `top` / `uptime` |
| 内存 | OOM Killer 杀进程 | `free -m` |
| 磁盘 | 写失败、日志中断 | `df -h` / `df -i` |
| 进程 | 僵死/僵尸/卡 D 状态 | `ps` / `top` |

### 关键判读

| 指标 | 正常 | 异常含义 |
| --- | --- | --- |
| load average | ≤ 核数 | 远大于核数 = 排队严重 |
| `si/so` | 接近 0 | 非 0 = 在用 swap，性能骤降 |
| `%wa` | < 5% | 高 = 磁盘 IO 慢 |
| `available` | 有余量 | 接近 0 = 即将 OOM |
| inode 使用率 | < 80% | 满 = 无法创建新文件 |
| D 状态进程 | 无 | 有 = 卡在 IO |

### 一条判断链

```text
感觉卡 → uptime 看 load → top 看 %wa 与 %us
  %us 高：应用算得多（查进程）
  %wa 高：磁盘慢（iostat）
  内存不足：free + dmesg 看 OOM
```

## 二、动手 A：CPU 跑满

### 第 1 步：制造单核 100%

```bash
cat > burn_cpu.py <<'PY'
import time
t0 = time.time()
x = 0
while time.time() - t0 < 60:
    x = (x * 1103515245 + 12345) % (2**31)
PY
python3 burn_cpu.py &
sleep 5
uptime
top -b -n1 | head -12
# 预期：load 上升到接近核数；top 里 python3 占 ~100% 单核
```

### 第 2 步：定位到进程与线程

```bash
ps -eo pid,ppid,pcpu,pmem,etime,cmd --sort=-pcpu | head -5
top -b -H -n1 -p $(pgrep -f burn_cpu.py | head -1) | head -12
# 预期：能找到具体 PID；-H 显示线程级占用
```

| 现象 | 结论 |
| --- | --- |
| 单进程 100% 单核 | 单线程瓶颈 |
| 多进程各 100% | 并发模型正常，需扩容 |
| %sy 高 | 系统调用多（锁/网络） |
| %wa 高 | 不是 CPU 问题，查磁盘 |

### 第 3 步：处置与清理

```bash
kill %1 2>/dev/null; pkill -f burn_cpu.py
sleep 1; uptime
# 预期：负载回落
```

| 处置 | 场景 |
| --- | --- |
| 限流/降级 | 流量型 |
| 调线程数 | 线程过多上下文切换 |
| 加核/扩容 | 长期高 |
| 查死循环 | 单核持续 100% |

## 三、动手 B：内存被吃与 OOM

### 第 1 步：看清内存构成

```bash
free -m
cat /proc/meminfo | grep -E 'MemTotal|MemAvailable|Cached|SwapTotal|SwapFree'
# 预期：available 才是"真能用"；cached 大不算问题
```

| 字段 | 含义 |
| --- | --- |
| total | 总内存 |
| available | 应用还能拿到的 |
| cached | 页缓存，可回收 |
| swap used | 已换出，性能敏感 |

### 第 2 步：制造内存压力并观察

```bash
cat > eat_mem.py <<'PY'
import time
chunks = []
try:
    for i in range(400):
        chunks.append(bytearray(5 * 1024 * 1024))   # 每块 5MB，目标约 2GB
        if i % 40 == 0:
            print(f'已占 {(i+1)*5}MB', flush=True)
        time.sleep(0.02)
    time.sleep(30)
except MemoryError:
    print('MemoryError')
PY
python3 eat_mem.py &
sleep 6
free -m
ps -eo pid,rss,cmd --sort=-rss | head -4
# 预期：available 快速下降；RSS 最大的就是 eat_mem
```

### 第 3 步：看 OOM 记录（关键证据）

```bash
dmesg -T 2>/dev/null | grep -i -E 'out of memory|killed process' | tail -5 || echo "无 OOM（内存够）"
journalctl -k --since '10 min ago' 2>/dev/null | grep -i oom | tail -5 || true
# 预期：内存不足时能看到被杀进程名与 RSS
```

| 现象 | 结论 |
| --- | --- |
| 有 OOM 记录 | 内存真不够或被泄漏吃光 |
| 无 OOM 但慢 | 可能在 swap 抖动（看 si/so） |
| RSS 持续涨不回落 | 泄漏 |

### 第 4 步：清理

```bash
pkill -f eat_mem.py; sleep 1; free -m | head -2
# 预期：available 恢复
```

## 四、动手 C：磁盘写满与进程僵死

### 第 1 步：分清"空间满"还是"inode 满"

```bash
df -h / | tail -1
df -i / | tail -1
# 预期：两个使用率都要看；inode 满时 df -h 可能还有空间
```

### 第 2 步：造一个 500MB 文件

```bash
fallocate -l 500M big.bin 2>/dev/null || dd if=/dev/zero of=big.bin bs=1M count=500 status=none
ls -lh big.bin; df -h / | tail -1
# 预期：可用空间减少约 500MB
```

### 第 3 步：找"谁在吃磁盘"

```bash
du -xh --max-depth=1 / 2>/dev/null | sort -rh | head -6
du -xh --max-depth=1 ~ 2>/dev/null | sort -rh | head -6
# 预期：能定位到具体目录；/var/log 常见
```

| 常见位置 | 说明 |
| --- | --- |
| `/var/log` | 日志未轮转 |
| `/var/lib/docker` | 镜像/容器层 |
| `/tmp` | 临时文件未清 |
| 已删除但被占用 | `lsof +L1` |

```bash
lsof +L1 2>/dev/null | head -5 || echo "无 lsof 或没有已删除占用文件"
# 预期：能发现"删了但空间没释放"的文件
```

### 第 4 步：进程僵死三态

```bash
ps -eo pid,stat,etime,cmd | awk '$2 ~ /Z|D/ {print}' | head -5
# 预期：无输出说明正常；Z=僵尸，D=不可中断睡眠
```

| 状态 | 含义 | 处置 |
| --- | --- | --- |
| Z | 僵尸，父进程未回收 | 处理父进程 |
| D | 卡在 IO | 查磁盘/NFS |
| T | 被暂停 | `kill -CONT` |
| R 但无 CPU | 等锁 | 看线程栈 |

```bash
# 造一个僵尸进程观察（父进程不 wait）
cat > zombie.py <<'PY'
import os, time
pid = os.fork()
if pid == 0:
    os._exit(0)
print('子进程', pid, '已退出，父进程不回收，观察 20 秒')
time.sleep(20)
PY
python3 zombie.py &
sleep 2
ps -eo pid,ppid,stat,cmd | awk '$3 ~ /Z/ {print}'
# 预期：能看到 stat=Z 的子进程；父进程退出后消失
```

### 第 5 步：清理

```bash
rm -f big.bin; pkill -f zombie.py; df -h / | tail -1
# 预期：空间恢复
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| load 高但 CPU 闲 | 大量 D 状态/IO 等待 | `%wa`、`iostat -x 1` |
| 内存 available 骤降 | 泄漏/大对象 | RSS Top、OOM 日志 |
| si/so 非 0 | 内存不足在用 swap | `vmstat 1` |
| df -h 有空间但写失败 | inode 满 | `df -i` |
| 删文件空间不释放 | 被进程持有 | `lsof +L1` |
| 进程杀不掉 | D 状态 | 查挂载点/NFS |

## 六、五个坑

1. **看到 cached 高就清缓存**
   现象：误判内存不足。
   怎么避免：看 available。

2. **只看 df -h**
   现象：inode 满了还在找空间。
   怎么避免：`df -i` 一起看。

3. **load 高就加 CPU**
   现象：IO 瓶颈加核无效。
   怎么避免：先看 `%wa`。

4. **直接 `kill -9`**
   现象：数据未落盘、锁未释放。
   怎么避免：先 TERM，观察再 KILL。

5. **不清理实验文件**
   现象：磁盘被自己占满。
   怎么避免：每节带清理。

## 七、本章要点与练习

**要点**

- 四类资源四种判据，别混着看；
- `available` 才是可用内存，cached 不是问题；
- `%wa` 高说明是磁盘不是 CPU；
- inode 满与空间满是两件事；
- D 状态杀不掉，要先查挂载。

**练习**

1. 用 `pidstat -p <pid> 1 5` 观察 CPU 密集型进程的上下文切换。
2. 把 `eat_mem.py` 改成"缓慢泄漏"，用监控发现拐点。
3. 制造 10 万个空文件耗 inode，再用 `df -i` 观察。
4. 用 `vmstat 1 5` 判断机器是否在 swap。
5. 写出你机器上"磁盘满"的三步应急流程。
