---
title: 第 7 章 · 观测工具链：从 top 到 strace 到 eBPF 怎么选
module: 熟练篇
summary: 排障工具不是越多越好，关键是知道每个工具能回答哪一类问题、代价多大、什么时候不该用。
minutes: 45
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「troubleshooting」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

类比看病：先量体温血压（top/ss），再听心肺（strace/pidstat），必要时做影像（eBPF 追踪）。这一章讲工具选型：每个工具回答哪类问题、开销多大、生产可用边界；eBPF 在内核可观测体系里的另一路深挖在 Linux 观测专题，这里不展开。

```
top/pidstat    进程级资源占用：CPU、内存、IO 概览
ss/ip          连接与网络状态：队列、重传、连接数
strace         系统调用追踪：进程卡在哪个 syscall
perf           采样剖析：CPU 热点函数
bpftrace/bcc   内核态追踪：低开销看系统调用、IO、网络细节
```

选型顺序：先用低开销的概览工具定位方向，再用高细节工具深入；不反过来一上来全量追踪。

### 工具能回答的问题与代价

```
top        看谁占 CPU/内存高，秒级刷新，开销极低
pidstat    按进程看 CPU/IO/线程，可分时段统计，开销低
strace     看每条系统调用与返回，逐条记录，开销较大
perf top   采样 CPU 热点函数，按频率采样，开销中等
bpftrace   挂载内核探针，按条件聚合，开销可控但需内核支持
```

判据：问题在"谁占资源"用 top/pidstat；在"进程卡在哪"用 strace；在"函数热点"用 perf；在"内核/IO/网络细节"用 bpftrace。

### eBPF 前提与可用边界

```
内核版本：较新内核（5.x 起能力完整），旧内核探针覆盖有限
BTF：部分特性需要 CONFIG_DEBUG_INFO_BTF 生成的 BTF 信息
权限：通常需要 root 或 CAP_BPF/CAP_PERFMON
开销：探针按条件触发并在内核侧聚合，比 strace 逐条上报低
```

生产可用边界：短时间排障挂载、聚合输出、不做全量无过滤追踪；长期常驻的 eBPF 程序要评估探针数量与内存开销。

### bcc 常用工具

```
execsnoop    追踪新进程创建，看谁 fork 了子进程
biolatency   块设备 IO 延迟分布，看慢 IO 集中在哪
opensnoop    追踪文件打开，看进程访问了哪些文件
```

### 什么时候不该用 eBPF

```
问题在应用层日志或配置 → 先看日志与配置，不必上内核追踪
内核版本/BTF 不满足 → 退回 strace/perf
无法承担追踪开销的高峰时段 → 先采样、加过滤条件
```

一套合格的工具选型与一套不合格的，差别在问题匹配工具、代价有数、边界清楚：

- 合格：概览先定位方向，深入再上细节工具，eBPF 满足前提且短时间聚合，生产开销可控。
- 不合格：一上来全量 strace，strace 与 eBPF 混用不看开销，内核不支持硬上，追踪无过滤条件。

**底线：先概览后深入；工具匹配问题类型；eBPF 先确认内核与 BTF；生产短时间、有过滤、看聚合；不满足前提退回传统工具。**

## 二、动手：从概览到 eBPF 逐层取证

1. 先看进程级资源占用，定位可疑进程：

```
$ pidstat 1 3
10:45:01   UID       PID    %usr %system  %CPU   CPU  Command
10:45:02  1000      8123    12.3    3.1   15.4    2  order-svc
10:45:02  1000      8124     0.8    0.2    1.0    1  nginx
```

预期：CPU/系统占用最高的进程标出；CPU 高先看热点函数，IO 高再看块设备延迟，方向明确后再选深入工具。

2. 核对内核版本与 BTF，判断 eBPF 是否可用：

```
$ uname -r
6.1.0-158.el9.x86_64

$ ls /sys/kernel/btf/vmlinux
/sys/kernel/btf/vmlinux
```

预期：内核版本较新且存在 BTF 文件；缺少 BTF 或内核过旧时，部分 bpftrace 探针不可用，退回 perf/strace。

3. 用 bpftrace 单行脚本按条件追踪系统调用：

```
$ bpftrace -e 'tracepoint:syscalls:sys_enter_openat { printf("%s %s\n", comm, str(args->filename)); }'
Attaching 1 probe to openat
order-svc /etc/resolv.conf
nginx /var/log/nginx/access.log
```

预期：只在 openat 触发时输出进程与文件名；加过滤条件（按 comm 或 pid）减少无关事件；排障结束即退出，不长时间挂全量。

4. 用 bcc 工具看进程创建与 IO 延迟分布：

```
$ execsnoop
PCOMM            PID    PPID  ARGS
cron             1201   1     /usr/sbin/cron
sh               1210   1201  sh -c /opt/cleanup.sh

$ biolatency 1
     usecs               : count     distribution
       0 -> 1            : 120      |******
   100 -> 200           : 18       |*
  1000 -> 2000          : 4        |
```

预期：execsnoop 列出新启动进程与父进程；biolatency 直方图看 IO 延迟集中区间，长尾对应慢 IO；两类工具都是短窗口采样后退出。

**演练要求**：概览工具先定位方向；内核与 BTF 前提核对过；bpftrace 探针带过滤条件；bcc 工具短窗口采样；生产开销评估过；不满足前提退回传统工具。

## 三、判据表

| 问题类型 | 首选工具 | 先看什么 |
| --- | --- | --- |
| 谁占用 CPU 最高 | top / pidstat | 进程 %CPU 与线程分布 |
| 谁占用内存高 | top / pidstat | 进程 RSS 与换页 |
| 进程卡在哪个系统调用 | strace | syscall 名、返回值与阻塞时长 |
| CPU 热点函数在哪 | perf top | 占用最高的符号与调用栈 |
| 谁创建了子进程 | execsnoop / bpftrace | PCOMM、PID、PPID 与参数 |
| 块设备 IO 慢在哪 | biolatency | 延迟直方图长尾区间 |
| 进程访问了哪些文件 | opensnoop / bpftrace | 文件名与触发进程 |
| 内核/网络细节低开销追踪 | bpftrace | 探针条件、聚合方式与内核支持 |

## 四、五个坑

1. **一上来全量 strace**
   现象：进程被逐条系统调用拖慢，日志刷屏。
   原因：strace 逐条上报，开销随调用量放大。
   怎么避免：先用概览定位，strace 限定进程与时长，必要时加 `-e trace=` 过滤。

2. **内核不支持硬上 eBPF**
   现象：bpftrace 探针加载失败，报错缺 BTF 或内核版本低。
   原因：内核能力或 BTF 信息不满足。
   怎么避免：先核对内核版本与 `/sys/kernel/btf/vmlinux`，不满足退回 perf/strace。

3. **eBPF 探针不带过滤条件**
   现象：全系统事件涌入，聚合输出被无关数据淹没。
   原因：探针挂在全局事件上，未按 comm/pid 过滤。
   怎么避免：按进程或条件过滤，内核侧聚合后再输出。

4. **把 eBPF 当长期常驻监控**
   现象：探针长期挂载，内存与 CPU 缓慢上涨。
   原因：排障工具未在窗口结束后移除。
   怎么避免：排障短时间挂载即退出；长期需求改用成熟监控采集组件。

5. **工具混用不看问题类型**
   现象：用 strace 查 CPU 热点，用 perf 查 IO 阻塞。
   原因：工具与问题类型不匹配。
   怎么避免：先判断是资源占用、系统调用、函数热点还是内核细节，再选对应工具。

## 五、检查清单

```
[ ] 先用低开销概览工具定位方向
[ ] 问题类型与工具匹配：资源/调用/热点/内核
[ ] strace 限定进程、时长与 trace 范围
[ ] perf 采样热点函数并保留调用栈
[ ] 上 eBPF 前核对内核版本与 BTF
[ ] bpftrace 探针带过滤条件，内核侧聚合
[ ] bcc 工具短窗口采样后退出
[ ] 生产高峰时段评估追踪开销
[ ] 不满足前提时退回传统工具
[ ] 追踪结束移除探针，不留常驻负担
```
