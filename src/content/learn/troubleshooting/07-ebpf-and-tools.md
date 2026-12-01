---
title: 第 7 章 · 观测工具链：从 top 到 strace 到 eBPF 怎么选
module: 熟练篇
summary: 排障工具不是越多越好，关键是知道每个工具能回答哪一类问题、代价多大、什么时候不该用。
minutes: 45
---

## 一、先弄懂它是什么

工具的价值在于**把"看不见的系统行为"变成可读的数据**。选工具只看两个维度：它回答什么层的问题、它给系统增加多少开销。

| 层级 | 工具 | 回答什么问题 | 开销 | 慎用场景 |
| --- | --- | --- | --- | --- |
| 全局概览 | `top` / `htop`、`vmstat`、`iostat`、`sar` | 谁在吃 CPU/内存/IO，趋势如何 | 极低 | 无需慎用，先跑它 |
| 进程级 | `pidstat`、`ps`、`/proc/<pid>/` | 哪个进程、哪个线程、什么状态 | 低 | — |
| 系统调用级 | `strace`、`ltrace` | 进程卡在哪个 syscall、返回什么错误 | **高**（每次调用都停一次） | 高 QPS 生产进程，可能把延迟放大数倍 |
| 内核函数级 | `perf`、`bpftrace`、`bcc-tools` | 内核里谁慢、谁在丢包、锁竞争 | 中低（采样/聚合） | 老内核（<4.9）支持差 |
| 网络包级 | `tcpdump`、`ss`、`nstat` | 包有没有到、重传、握手失败在哪步 | tcpdump 高（尤其大流量） | 打满带宽的机器上慎抓，先限 `-c` 与过滤表达式 |
| 应用追踪 | 分布式追踪（OpenTelemetry 等） | 一个请求跨服务的时间分布 | 中（采样可控） | 未埋点时不要临时指望它 |

一条实用顺序：**先看趋势（vmstat/sar）→ 再看进程（pidstat/top -H）→ 再下钻 syscall 或内核（strace/bpftrace）→ 最后才抓包**。反过来（一上来就 tcpdump）通常是把时间花在验证"网络没问题"上。

## 二、动手：三个高频场景的命令组合

```bash
# 场景 A：进程很慢，但 CPU 不高 —— 大概率在等 IO 或等锁
pidstat -p <pid> 1 5           # 看 %usr / %system / iowait
cat /proc/<pid>/wchan          # 内核里当前卡在哪个函数（如 futex_wait）
strace -f -p <pid> -T -e trace=file,network -o /tmp/st.txt   # 只跟文件与网络，带耗时

# 场景 B：内核态 CPU 高，用户态正常 —— 找内核热点
perf top -p <pid>              # 实时看热点函数
perf record -F 99 -p <pid> -g -- sleep 10 && perf report --sort=dso,symbol

# 场景 C：连接建立慢/丢包 —— 分清是网络还是应用
ss -s                          # 全局连接状态统计（TIME_WAIT、SYN_RECV 堆积）
nstat -az | grep -Ei 'retrans|drop|overflow'
tcpdump -i eth0 -nn -c 200 'tcp port 8080 and (tcp[tcpflags] & tcp-syn != 0)'
```

eBPF 的典型用法是"不改应用、不改配置，直接看内核视角"，适合回答"到底谁在拖慢我"：

```bash
# 谁在频繁打开文件（追一个莫名的 IO 抖动）
bpftrace -e 'tracepoint:syscalls:sys_enter_openat { @[comm] = count(); }'
# 哪个进程在大量重传（配合 nstat 确认）
bpftrace -e 'kprobe:tcp_retransmit_skb { @[comm] = count(); }'
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `strace` 一挂上去，接口延迟从 30ms 变 300ms | strace 的 ptrace 开销被放大 | 是否是高频 syscall 进程；改用 `-e trace=` 过滤或换 bpftrace |
| `perf record` 出来的栈大量 `[unknown]` | 缺少符号表 / Go 等运行时栈未展开 | 是否装了 debuginfo、是否需要 `--call-graph dwarf` |
| bpftrace 报 "unknown helper" | 内核版本太低或 BTF 缺失 | `uname -r`、`/sys/kernel/btf/vmlinux` 是否存在 |
| tcpdump 抓到包但应用仍超时 | 包到了但应用没处理（连接队列满/线程池满） | `ss -lnt` 的 Recv-Q/Send-Q、应用线程数 |
| `ss` 里 SYN_RECV 一堆 | 半连接队列溢出或 SYN Flood | `netstat -s` 的 listen overflows、`somaxconn` |

## 四、五个坑

1. **在生产上裸跑 `strace -f`**：fork 型服务会被跟出一堆子进程，开销成倍。先用 `-e trace=` 收窄，或直接在预发复现。
2. **把 `perf` 的采样频率开到 1000Hz 以上**：采样越密开销越大，99Hz 通常够了。
3. **忘记 `-c` 限包数**：`tcpdump` 往磁盘写几百 MB，把磁盘写满引发第二个故障。
4. **只看瞬时值不看趋势**：`top` 抓一眼就下结论。至少 `sar` 看 5 分钟趋势或与昨天同时段对比。
5. **工具结论不闭环**：看到 `iowait` 高就说"磁盘慢"，没确认是哪块盘、哪个进程、读还是写。

## 五、检查清单

```text
[ ] 先跑全局趋势（vmstat / sar / iostat），再决定下钻方向
[ ] 下钻前确认目标进程 PID 与线程分布（top -H / pidstat -t）
[ ] strace 类工具只在必要时用，且用 -e trace= 收窄范围
[ ] perf 采样频率控制在 99~200Hz，确认符号表可用
[ ] tcpdump 一定带过滤表达式与 -c 上限，避免写满磁盘
[ ] 每个工具结论都要有第二证据交叉（如 ss + nstat + 应用日志）
[ ] 变更前后各留一次基线，便于对比而不是凭印象
```
