---
title: 第 44 章 · 性能与故障定位：CPU、内存、IO、网络四件套（手把手）
module: 进阶篇
summary: 先讲清 load average、available、iowait 这些指标到底在说什么，再用 stress-ng 造压力，一步一步用 top、vmstat、pidstat、iostat、ss、lsof、strace 把"谁在吃资源"钉死；最后用 dmesg 与 OOM 日志复现一次内存打爆，形成一套可复用的排查顺序。
minutes: 110
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker**：全部用系统自带的 `/proc`、`sysstat`、`procps`；压力工具是可选的轻量包。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky / Alma / CentOS 8+） | `sudo dnf install -y sysstat procps-ng lsof stress-ng` | 推荐 |
| yum（CentOS 7） | `sudo yum install -y sysstat procps-ng lsof && sudo yum install -y epel-release && sudo yum install -y stress-ng` | 已 EOL，EPEL 要换 vault |
| apt（Ubuntu / Debian） | `sudo apt update && sudo apt install -y sysstat procps lsof stress-ng` | 推荐 |
| 最小集 | 只装 `sysstat`（`iostat`/`pidstat`/`sar`） | 生产机常这样 |

```bash
iostat -V 2>&1 | head -2; pidstat -V 2>&1 | head -1; command -v stress-ng || echo "无 stress-ng（可用 while 循环替代）"
nproc; free -m | head -2
# 预期：打印 sysstat 版本、pidstat 版本、CPU 核数、内存概况
```

### 四发行版差异

| 项目 | CentOS 7 | Rocky 9 / CentOS 8+ | Ubuntu / Debian |
| --- | --- | --- | --- |
| 性能包 | `sysstat`（含 iostat/pidstat/sar） | 同左 | 同左 |
| `mpstat` | 随 sysstat | 随 sysstat | 随 sysstat |
| 历史采样 | `/etc/cron.d/sysstat` 每 10 分钟 | `sysstat-collect.timer` | `sysstat-collect.timer` |
| OOM 日志 | `dmesg` + `/var/log/messages` | `dmesg` + journald | `dmesg` + `/var/log/kern.log` |
| `ss` 来源 | iproute | iproute | iproute2 |
| 默认文件句柄上限 | 1024（需调） | 1024（systemd 默认更高） | 1024（需调） |

> **EOL 坑**：CentOS 7 的 `sysstat` 是 10.x，`iostat -x` 没有 `%util` 之外的 `aqu-sz` 新字段名（叫 `avgqu-sz`）；写脚本解析时字段名会因版本不同而不一致。另外 CentOS 7 默认不开 sysstat 历史采集，`sar` 无数据，要看历史必须先 `systemctl enable --now sysstat`。Ubuntu 20.04+ 用 timer 采集，`sar -f /var/log/sysstat/saXX` 路径里的日期格式是"日"，跨月要自己换算。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一台 Linux | 能 `sudo`，最好 ≥ 2 核 |
| 压测工具 | `stress-ng`（可选，没有就用 `while :; do :; done`） |
| 观测窗口 | 每项指标至少看 5 个采样点 |

```bash
uptime; cat /proc/loadavg
# 预期：打印 1/5/15 分钟负载与运行中的进程数，作为基线
```

## 一、先弄懂：四个指标到底在说什么

### load average 不是"CPU 使用率"

```text
load = 处于 R（可运行）+ D（不可中断睡眠，通常在等 IO）状态的进程数
1 分钟 load = 8，4 核机器 → 平均每核 2 个在等 → 明显过载
load 高但 CPU 空闲 → 大概率卡在磁盘 IO（D 状态）
```

### 内存：看 available，不看 free

| 字段 | 含义 | 该关注吗 |
| --- | --- | --- |
| `free` | 完全没被用的 | 不用管，Linux 会拿空闲内存做缓存 |
| `buff/cache` | 页缓存/块缓存 | 可回收，不是"被吃掉了" |
| `available` | 估算的"还能给新进程用" | **只看这个** |
| `swap used` 持续增长 | 真在换页 | 是危险信号 |

### CPU 的几个时间片

| 字段 | 含义 | 高了说明 |
| --- | --- | --- |
| `us` | 用户态 | 应用算得凶 |
| `sy` | 内核态 | 系统调用/上下文切换多 |
| `wa` | 等 IO | 磁盘慢（不是 CPU 慢） |
| `st` | 被虚拟化抢占 | 云主机"邻居吵" |

### IO 与网络

```text
iostat: r/s w/s（每秒次数）、rkB/s wkB/s（吞吐）、await（平均等待 ms）、%util（设备忙比例）
ss:     Recv-Q/Send-Q 堆积 → 应用没及时收/发
```

## 二、动手 A：CPU 与内存

### 第 1 步：先看基线，再压

```bash
uptime; vmstat 1 3
# 预期：三次采样，r（可运行）通常 < 核数，si/so 为 0，wa 很低
```

### 第 2 步：造 CPU 压力

```bash
command -v stress-ng >/dev/null && stress-ng --cpu 2 --timeout 60s &
sleep 3; uptime; vmstat 1 3; top -bn1 | head -12
# 预期：load 快速上升；vmstat 的 r 列接近压测进程数；top 里 stress-ng 占满 2 个核
```

没有 `stress-ng` 时用：

```bash
for i in 1 2; do (while :; do :; done) & done; sleep 3; uptime; kill %1 %2 2>/dev/null
# 预期：load 明显上升，kill 后回落
```

### 第 3 步：定位到具体进程与线程

```bash
pidstat -u 1 3 | sort -k8 -rn | head -5
ps -eo pid,comm,%cpu,%mem --sort=-%cpu | head -5
top -H -b -n1 -p $(pgrep -f stress-ng | head -1) 2>/dev/null | head -10
# 预期：pidstat 按 CPU 排序；top -H 显示线程级占用（多线程程序定位到线程才有意义）
```

### 第 4 步：造内存压力并观察 available

```bash
free -m > /tmp/free-before.txt
stress-ng --vm 1 --vm-bytes 70% --timeout 45s & sleep 10
free -m; cat /proc/meminfo | grep -E 'MemAvailable|SwapUsed|Dirty'
# 预期：available 明显下降；若开始用 swap，SwapUsed 增长
wait; free -m; diff <(cat /tmp/free-before.txt) <(free -m) | head -6
# 预期：压测结束后 available 回升
```

### 第 5 步：复现 OOM 并找到证据

```bash
sudo dmesg -C
stress-ng --vm 1 --vm-bytes 150% --vm-keep --timeout 20s 2>/dev/null & sleep 12
dmesg | grep -iE 'out of memory|killed process' | head -4
journalctl -k --since "2 min ago" 2>/dev/null | grep -i oom | head -3
# 预期：出现 "Out of memory: Killed process NNN (stress-ng)" 与 oom_score 相关行
wait 2>/dev/null
```

`--vm-bytes 150%` 故意超卖，触发内核 OOM killer；生产里看到它说明**内存规划已经错了**，不是偶发。

## 三、动手 B：磁盘 IO 与网络

### 第 6 步：造 IO 压力并读 iostat

```bash
iostat -x 1 3 > /tmp/iostat-idle.txt
dd if=/dev/zero of=/tmp/io-probe bs=1M count=1024 oflag=direct status=none &
sleep 2; iostat -x 1 3 | tail -8
# 预期：对应设备的 w/s、wkB/s 明显升高，await 上升，%util 接近 100
wait; rm -f /tmp/io-probe
```

读 `iostat -x` 的顺序：**先看 %util（设备忙不忙）→ 再看 await（一次 IO 等多久）→ 最后看 r/s w/s（次数）**。`%util` 100% 且 `await` 高 = 磁盘是瓶颈。

### 第 7 步：定位到进程级 IO

```bash
dd if=/dev/zero of=/tmp/io-probe2 bs=1M count=512 oflag=direct status=none & sleep 2
sudo pidstat -d 1 2 | tail -5
sudo iotop -b -n 1 2>/dev/null | head -6 || echo "iotop 未装（pidstat -d 足够）"
wait; rm -f /tmp/io-probe2
# 预期：pidstat -d 列出 kB_rd/s、kB_wr/s，能看到 dd 进程在写
```

### 第 8 步：网络：连接状态与队列

```bash
ss -s
ss -lntp | head -6
ss -tan state established | awk '{print $4}' | cut -d: -f2 | sort | uniq -c | sort -rn | head -5
# 预期：打印总连接数；监听端口；按本地端口统计的 established 连接数（找出连接最多的服务）
```

### 第 9 步：抓"连接在但不动"的现场

```bash
python3 -m http.server 18080 --bind 127.0.0.1 >/dev/null 2>&1 &
sleep 1; curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18080/
ss -tnp | grep 18080
ss -tni | grep -A1 18080 | head -4
# 预期：HTTP 200；ss 显示连接及进程；-i 输出拥塞窗口、rtt 等内核信息（排查慢连接用）
```

### 第 10 步：用 strace 看"卡在哪一步系统调用"

```bash
strace -c -f -p $(pgrep -f 'http.server 18080' | head -1) -o /tmp/strace-sum.txt & sleep 1
curl -s -o /dev/null http://127.0.0.1:18080/; sleep 2; kill %1 2>/dev/null
head -12 /tmp/strace-sum.txt
# 预期：按系统调用统计用时与次数（accept4、read、write、sendto 等），可看出时间花在哪类调用
```

生产上 strace 有性能开销（进程会变慢数倍），**只对单进程短时使用**。

## 四、判据表（做完逐条对）

| 判据 | 命令 | 通过标准 |
| --- | --- | --- |
| 基线已记录 | `uptime; vmstat 1 3` | load、r、wa 有数 |
| CPU 定位到进程 | `pidstat -u 1 3` | 能排出 top 进程 |
| 线程级定位 | `top -H -p PID` | 能看到线程占用 |
| 内存看 available | `free -m` | 关注 available 而非 free |
| OOM 有证据 | `dmesg \| grep -i oom` | 有 killed process 行 |
| IO 有判据 | `iostat -x 1 3` | %util/await 可读 |
| 进程级 IO | `pidstat -d 1 2` | 有 kB_wr/s |
| 网络连接可统计 | `ss -tan state established` | 能按端口聚合 |
| 系统调用热点 | `strace -c -f` | 有按调用的耗时汇总 |

## 五、五个坑（现象 → 原因 → 处置）

1. **load 很高但 CPU 空闲**
   现象：`uptime` 显示 load 20，`top` 里 CPU 只有 10%。
   原因：进程卡在 `D` 状态等磁盘/NFS；NFS 服务端无响应最典型。
   处置：`ps -eo stat,pid,comm | grep '^D'` 找出 D 进程；`iostat -x` 看设备；NFS 挂载改 `soft,timeo`。

2. **`free` 看着没内存了，其实还能用**
   现象：`free` 只剩 100M，告警满天飞。
   原因：`buff/cache` 被算进已用，Linux 会主动回收。
   处置：只看 `available`；长期低 available 才升级内存或查泄漏（`pidstat -r`）。

3. **`iostat` 里 `%util` 100% 但吞吐很低**
   现象：设备一直 100% 忙，`wkB/s` 却很小。
   原因：小随机 IO（每次几 KB），设备在"忙但没干多少活"。
   处置：看 `r/s` 与 `await`；应用侧合并小写、加缓存；机械盘换 SSD。

4. **`ss` 显示大量 `CLOSE_WAIT`**
   现象：连接数持续增长，端口耗尽。
   原因：应用收到 FIN 后没 `close()`，是**应用 bug**，不是网络问题。
   处置：找出对应进程（`ss -tnp state close-wait`），推动修复；临时调 `net.ipv4.tcp_fin_timeout` 治不了根。

5. **`strace` 一挂上去业务就变慢甚至超时**
   现象：排查时服务响应从 50ms 变成 500ms。
   原因：strace 每次系统调用都要陷入内核并记录，开销极大。
   处置：只在灰度实例/低峰期用；生产优先 `perf top`、`pidstat`、`/proc/PID/stack`；用 `-c` 汇总而非逐条打印。

## 六、本章要点与练习

要点：

- load 包含 D 状态，load 高不等于 CPU 忙；内存只看 available。
- 定位顺序：整体（vmstat/uptime）→ 进程（pidstat/top）→ 线程/调用（top -H / strace）。
- IO 三看：%util → await → 次数；网络先看队列与状态分布。
- OOM 是"结果"，根因在内存规划或泄漏。

练习：

1. 写一个 10 行的排查脚本：依次采集 uptime、vmstat、iostat、free、ss 摘要，输出到 `/tmp/diag-$(date +%F-%H%M).txt`。
2. 用 `sar -u 1 5` 与 `sar -d 1 5` 回看历史，说明与实时 `vmstat`/`iostat` 的差别。
3. 在 NFS 客户端上复现 `D` 状态堆积（服务端 `kill -STOP` nfsd），用 `ps`+`iostat` 定位。
4. 总结一张自己的"故障速查卡"：CPU 高 / 内存高 / IO 高 / 网络慢，各 3 条第一动作。
