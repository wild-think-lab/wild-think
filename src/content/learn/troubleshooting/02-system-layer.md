---
title: 系统层排错：CPU、内存、磁盘、进程
module: 入门篇
summary: 系统层四类资源各给一条入门命令与异常判读依据，看清 CPU、内存、磁盘、进程分别卡在哪一类问题上。
minutes: 24
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「troubleshooting」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

给服务器做体检，就像看体检报告：心率、血项、胸片、步态各看一项。CPU、内存、磁盘、进程是四个科室，各自有一项基础指标，异常再去对应科室深查。这一章站在**主机资源视角**，看四类资源各自的典型证据；主机视角的网络连通性在网络层排错那一章，应用与依赖在应用与依赖层那一章，这里不复述。

- **CPU 负载**：等待 CPU 运行的任务数量，负载高不等于 CPU 忙，还要区分是在计算还是在等 IO。
- **内存可用量**：除去程序占用，内核与缓存可回收后实际还能分配给新程序的大小。
- **磁盘容量**：既看字节占用，也看 inode，也就是文件系统给每个文件分配的编号表是否耗尽。
- **进程状态**：进程是程序运行的实例；进程存在不代表能正常处理请求，线程可能全部卡住。

配合判断：负载高加计算占比低加 IO 等待高，查磁盘；负载高加计算占比高，查进程；负载高加换页频繁，查内存。

### 四类资源的典型证据

| 资源 | 看什么指标 | 典型异常证据 | 先怀疑 |
| --- | --- | --- | --- |
| CPU | 运行队列、us/wa 占比 | r 列大于核数且 us 高 | CPU 真不够 |
| 内存 | available、换页 si/so | available 低且持续换出 | 内存不足 |
| 磁盘 | 字节、inode、await/%util | 写盘排队、inode 打满 | IO 饱和或文件耗尽 |
| 进程 | 线程栈、系统调用 | 线程卡在同一等待点 | 锁竞争或依赖不响应 |

### 压力感知（PSI）

除了传统指标，`/proc/pressure` 提供压力感知：任务在等待 CPU、内存或 IO 的时间占比。它比单一计数器更早反映"资源已经在拖慢整体"，适合判断是不是资源瓶颈引发的连锁卡顿。

一套合格的系统层排查与一套不合格的，差别在指标对照完整、不靠单一数字定性：

- 合格：CPU 分清 us/wa，内存看 available，磁盘同时查字节与 inode，进程抓线程栈。
- 不合格：负载高就扩 CPU，free 剩一点就重启，只删大日志不查 inode。

**底线：负载高先区分 us 还是 wa；内存以 available 为准；字节与 inode 同时查；进程在运行也要确认线程没卡死。**

## 二、动手：四类资源各跑一遍体检命令

第一组：CPU，先分清是在算还是在等。

```
$ vmstat 1 5
procs -----------memory---------- ---swap-- -----io---- -system-- ------cpu-----
 r  b   swpd   free  buff  cache   si   so    bi    bo   in   cs us sy id wa st
 2  0      0 1824320 31204 4921104    0    0    12   180  312  841 28  6  62  4  0
 4  1      0 1819904 31204 4921220    0    0   180  2400  521 1204 41  9  31 19  0
```

预期：`r` 列大于核数且 `us` 偏高，说明 CPU 真不够；`b` 列大于 0 且 `wa` 偏高，说明在等 IO，不是 CPU 不够。

```
$ pidstat -u 1 5
10:22:01   UID       PID    %usr %system  %guest   %wait    %CPU   CPU  Command
10:22:02  1000      8123    21.4    3.1    0.0    1.2   24.5    1  order-svc
```

预期：按进程看 CPU 占用，前列进程对应到具体服务；再用 `-r` 看内存、`-d` 看写盘。

第二组：内存，先看还能用多少。

```
$ free -m
               total        used        free      shared  buff/cache   available
Mem:          15867        7214         412         280        8241        7903
Swap:          2047           0        2047
```

预期：`available` 列才是当前还能分配的内存；available 很低且换出持续，说明内存不足；available 充足但应用报内存错误，问题在应用自身堆或容器配额。

第三组：磁盘，容量、inode、占用大小一起看。

```
$ df -i /var
Filesystem     Inodes  IUsed  IFree IUse% Mounted on
/dev/sdb1      5.2M    4.9M   312K   94% /var

$ df -h /var
Filesystem      Size  Used Avail Use% Mounted on
/dev/sdb1       200G   121G   79G  61% /var
```

预期：`df -h` 看字节占用是否接近满；`df -i` 看 inode 是否打满；本例字节有余量但 inode 已用 94%，大量小文件会耗尽编号表。

```
$ pidstat -d 1 5
10:22:05   UID       PID   kB_rd/s   kB_wr/s kB_ccwr/s  Command
10:22:06  1000      8123      0.0    1824.0      12.0  order-svc
```

预期：写盘最多的进程定位到具体服务；再结合 iostat 的 await 与 %util 判断磁盘是否饱和。

第四组：进程与内核事件，确认活着的进程是否真在干活。

```
$ dmesg -T | tail -50
[Wed Dec  3 10:18:41 2026] oom-kill: constraint: UID 1000, order-svc invoked oom-killer
[Wed Dec  3 10:18:41 2026] Memory cgroup out of memory: Killed process 8123 (order-svc)
```

预期：内核日志里有 OOM、磁盘错误、硬件告警等事件；进程被回收要回到内存占用曲线定位。

```
$ cat /proc/pressure/cpu
some avg10=12.34 avg60=8.71 avg300=6.02 total=482103
$ cat /proc/pressure/memory
some avg10=2.10 avg60=1.44 avg300=0.88 total=91204
$ cat /proc/pressure/io
some avg10=38.92 avg60=21.05 avg300=12.33 total=221087
```

预期：某类压力近 10 秒均值持续偏高，说明该资源在拖慢整体；io 压力高再回到磁盘 IO 那一组命令定位。

**演练要求**：CPU 看过占用与等待分布；负载高时区分 us 还是 wa；内存以 available 为准；磁盘同时检查字节与 inode；进程存在时抓线程栈确认没卡死。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 负载很高但 us 低、wa 偏高 | 磁盘 IO 等待拖慢进程 | iostat 的 await 与 %util |
| free 剩余不多但 buff/cache 很大 | 缓存可回收，并非真缺内存 | `free -m` 的 available 列 |
| df 已满但 du 汇总很小 | 已删除文件仍被占用或 inode 耗尽 | `df -i` 与已删除占用清单 |
| 进程存在但请求无响应 | 线程卡死、死锁或全部等待下游 | 线程状态分布与等待点 |
| 内存占用持续上涨不回落 | 内存泄漏或缓存未释放 | 间隔观察进程 RSS 变化 |
| 磁盘写入缓慢、请求排队 | 磁盘饱和或大量小文件刷盘 | `pidstat -d` 写盘最多的进程 |
| 内核日志出现 oom-killer | 内存超限被回收 | cgroup 内存上限与进程 RSS |
| 整体变慢但单项指标不高 | 资源压力在累积 | `/proc/pressure` 三类压力均值 |

## 四、五个坑

1. **拿负载数字直接判断 CPU 不够**
   现象：负载十几就认定要扩容，实际 us 不高、wa 很高。
   原因：等待 IO 的任务同样计入负载。
   怎么避免：先看 us 与 wa 的比例，再决定扩 CPU 还是查磁盘。

2. **只看 free 剩余总量判断内存危险**
   现象：free 剩几百兆就准备重启，其实缓存占大头可回收。
   原因：buff/cache 是内核保留的读写缓存，紧张时可回收。
   怎么避免：以 available 列为准，结合换页 si/so 列判断。

3. **磁盘满了只删大日志，不查 inode**
   现象：字节还有余量却报写盘失败，大量小文件耗尽编号表。
   原因：inode 与字节数是两套计数，前者满了同样无法新建文件。
   怎么避免：同时跑 `df -h` 与 `df -i` 核对。

4. **进程在运行就认为服务正常**
   现象：进程列表能看到主进程，端口却不响应请求。
   原因：线程可能全部阻塞在锁、下游连接或死循环上。
   怎么避免：抓线程栈看状态分布，再用系统调用跟踪看在等什么。

5. **重启恢复后不追内存与泄漏**
   现象：重启后内存回落，过几天又涨上来，每次靠重启顶住。
   原因：泄漏点或未释放缓存还在，重启只是清空占用。
   怎么避免：间隔采样进程 RSS，确认是否持续上涨再定位代码路径。

## 五、检查清单

```
[ ] 已用 vmstat、pidstat 看过 CPU 占用与等待分布
[ ] 负载高时已区分 us 偏高还是 wa 偏高
[ ] 内存判断以 available 为准，并核对过换页列
[ ] 磁盘已同时检查字节占用与 inode 占用
[ ] 已用 pidstat -d 定位写盘最多的进程
[ ] IO 压力看过 await 与 %util
[ ] dmesg 内核事件已核对，排查过 OOM 与硬件告警
[ ] /proc/pressure 三类压力均值看过趋势
[ ] 进程存在时已抓线程栈确认没有卡死
[ ] 内存持续上涨时已做间隔采样而非直接重启
```
