---
title: 排障命令速查：从"哪里慢"到"为什么慢"
summary: CPU、内存、IO、网络、进程五类问题的第一命令与判读数字，含全局快照、定位到进程的组合链路和排障顺序五个坑。
group: Linux 系统
order: 3
tags: [linux, 排障, 性能]
---

### 先看全局

登机器先跑一组全局快照，判断是真的慢还是个别进程问题，再决定深入哪个维度。下面三条给出负载、内存与整体队列的第一印象。

```bash
uptime                       # load average 1/5/15 分钟，对比核数判断是否排队
top                          # 交互视图，按 1 展开每核，按 M 按内存排序
vmstat 1 5                   # 每秒一行共 5 行，看 r/b/si/so/us/sy/wa/id 趋势
```

`load average` 要和 CPU 核数比：长期高于核数说明有任务在排队。`vmstat` 第一行是自开机以来的平均值，结论从第二行往后看。全局快照先留证据，再下钻具体维度，不要刚登机器就盯着单个进程。

| vmstat 字段 | 含义 | 判读 |
| --- | --- | --- |
| `r` | 等待运行的进程数 | 持续大于核数 → CPU 排队 |
| `b` | 不可中断睡眠（等 IO）进程 | 大于 0 且 `wa` 高 → IO 阻塞 |
| `si/so` | swap 换入换出 | 大于 0 说明在用 swap，性能受损 |
| `us` / `sy` | 用户态 / 内核态占比 | us 高是计算密集，sy 高是系统调用多 |
| `wa` | IO 等待占比 | 高不是 CPU 问题，方向转磁盘 |
| `id` | 空闲占比 | 配合上面几项一起看，别只看空闲 |

### CPU 定位

全局判断偏 CPU 后，先定位到进程，再下钻到线程与热点函数。

```bash
pidstat -u 1 5               # 每进程 CPU，每秒一行共 5 次
top -H -p <pid>              # 查看某进程内的线程
perf top -p <pid>            # 实时看热点函数（需 perf 支持）
perf record -F 99 -p <pid> -g -- sleep 10 && perf report
```

判据：`us` 高是计算密集型负载，往代码算法方向查；`sy` 高是系统调用或内核路径开销大，用 strace 或 eBPF 看调用；`wa` 高不属于 CPU，应转到磁盘 IO 维度。`perf record` 采样留一段时间再出报告，`perf report` 里按调用栈找占比最高的函数。容器环境注意 cgroup 限额，宿主核数不等于进程可用核数。

多进程混部时，先用 `pidstat -u` 找出占比最高的一两个进程，再决定是否进线程视角；多个低占比进程叠加也会把负载顶高，单看第一名会漏掉集体效应。`top -H` 看到的线程名常是进程名，配合 PID 与 TID 对应到代码模块。CPU 瓶颈确认后再区分是死循环、频繁锁竞争还是批量计算，采样数据足以支撑判断前不要急着改代码或扩容。

### 内存定位

内存先看可用量，再找占用最高的进程，最后确认有没有被 OOM 杀掉过。

```bash
free -m                      # 重点看 available 列，不是 free 列
ps aux --sort=-%mem | head   # 按内存占用排序的前几名
smem -r 2>/dev/null | head   # 按实际占用（共享内存去重），无 smem 可跳过
dmesg -T | grep -i 'killed process'   # 内核 OOM 记录
cat /proc/<pid>/status | grep -E 'VmRSS|VmSwap'
```

判据：`available` 才是当前真正能用的内存，`free` 小多为页缓存，不代表内存紧张。`VmRSS` 是常驻物理内存，`VmSwap` 大于 0 说明该进程被换出。判断内存泄漏看 RSS 是否随时间单调上涨；`smem` 把共享库按比例分摊，比 RSS 更贴近真实占用。看到 `killed process` 记录说明发生过 OOM，要结合当时内存水位判断是真泄漏还是突发峰值。

### IO 定位

IO 问题看磁盘饱和程度与哪个进程在写，区分是磁盘本身慢还是访问模式问题。

```bash
iostat -x 1 5                # %util、await、r/s、w/s 等扩展指标
iotop -oP                    # 按进程看磁盘读写
pidstat -d 1 5               # 每进程 IO 统计
lsof +L1                     # 已删除但仍被进程占用的文件
```

判据：`await` 高（SSD 上超过 20ms 就值得警惕）且 `%util` 接近 100，说明磁盘饱和；`r/s`、`w/s` 看 IOPS，`w/s` 高但带宽不大多是小块随机写。`lsof +L1` 找"文件删了空间没释放"的经典元凶。磁盘满先区分是块空间还是 inode 耗尽：`df -h` 看容量，`df -i` 看 inode，小文件海量时 inode 先满。

### 网络定位

网络问题先看连接总览与监听端口，再按状态分类判断瓶颈位置。

```bash
ss -s                                # 连接总览汇总
ss -lntp                             # 监听端口与对应进程
ss -ant state established | wc -l    # 已建立连接数
ss -ant state time-wait | wc -l      # TIME_WAIT 数量
sar -n DEV 1 5                       # 每网卡流量吞吐
iftop -n                             # 实时看谁在占带宽
```

判据：`TIME_WAIT` 多说明短连接频繁；`SYN_RECV` 多可能是 backlog 不足或遭受 SYN 攻击。连接数异常时先分清是出方向还是入方向，再对到具体网卡与进程。跨机网络慢要结合对端同时观察，本机单向流量证明不了回程质量。网卡错误计数（丢包、溢出）在 `sar -n DEV` 与 `ip -s link` 里看。

### 常用组合

```bash
# ① 服务变慢：全局快照 → 区分 CPU/IO/内存 → 定位到进程
uptime
vmstat 1 5
pidstat -u 1 5
pidstat -d 1 5

# ② 怀疑内存泄漏：先看 available，再盯 RSS 趋势，查 OOM 记录
free -m
ps aux --sort=-%mem | head
dmesg -T | grep -i 'killed process'

# ③ 磁盘写满：先分空间还是 inode，再找大文件与被占用的已删文件
df -hT; df -i
du -shx /* 2>/dev/null | sort -rh | tail -5
lsof +L1 | sort -k7 -n | tail

# ④ 网络不通或变慢：监听端口 → 连接状态 → 网卡流量
ss -lntp
ss -ant state established | wc -l
sar -n DEV 1 5

# ⑤ 进程行为异常：看打开的文件、句柄数、限制与系统调用
lsof -p <pid>
ls -l /proc/<pid>/fd | head
cat /proc/<pid>/limits
strace -f -p <pid> -c          # 系统调用统计，有开销，短时使用
```

组合链路遵循"全局 → 维度 → 进程 → 证据"：先用全局命令定位方向，再进对应维度工具，最后落到具体进程并保留截图与日志切片。`strace`、`perf` 这类有开销的工具只在确认目标进程后短时挂载，不要在生产长时间跟踪。

### 输出怎么读与判据

内核与参数侧辅助判断：`sysctl -a | grep <key>` 看内核参数，`ulimit -a` 看进程限制，`dmesg -T | tail -30` 看硬件、驱动与内核报错。

| 现象 | 先看什么 | 结论方向 |
| --- | --- | --- |
| load 高但 CPU 不忙 | `b` 列与 `wa` | IO 阻塞拖住了负载，转磁盘维度 |
| available 持续走低 | RSS 排序与 OOM 记录 | 找占用进程，区分泄漏与峰值 |
| await 高、%util 满 | iostat 与 iotop | 磁盘饱和或访问模式差 |
| TIME_WAIT 堆积 | ss 连接状态 | 短连接过多，考虑连接复用 |
| 删文件空间不回 | lsof +L1 | 进程持有已删文件句柄，重启或截断 |

`/proc/<pid>/limits` 里的打开文件数、进程数上限撞到墙时，进程会在运行中打开失败；这类问题表现为偶发报错而非持续慢。内核报错与硬件异常优先看 `dmesg`，不要只在应用日志里翻。

### 五个坑

1. **只看 `free` 列判断内存**：`free` 小是页缓存，真正能用的是 `available`；拿 free 当结论会把正常缓存误判成内存不足。
2. **把 `wa` 高当 CPU 问题**：`wa` 是等磁盘，CPU 实际空闲；继续加 CPU 无效，应去查磁盘与 IO 模式。
3. **`strace`/`perf` 长时间挂生产**：两者有可观开销，长期跟踪会把目标进程拖慢；定位到后短时采集，拿到证据就撤。
4. **容器内按宿主核数判断负载**：cgroup 限额下进程可用核数少于宿主，`r` 与 load 要对照限额核数，避免误判排队。
5. **删文件后不查句柄直接重启全盘**：`lsof +L1` 先定位持有句柄的进程，只处理该进程；盲目重启业务会扩大影响面，证据也可能随进程退出丢失。
