---
title: cgroup v2 与资源限制：容器被 OOM 杀掉的真正原因
description: 容器被 OOM 杀掉的原因：cgroup 限额文件怎么读，限流与杀进程如何区分，运行时堆怎样感知限额并隔离复现。
date: 2023-04-28
tags: [Linux,内核,容器,调度]
---

### 起因：进程内存还没爆，却被内核判了 OOM

容器里的服务突然被杀，日志出现 OOM、退出码 137，进程 RSS 看着也不大。这往往不是应用自己崩了，而是所在 cgroup 触达内存限额，内核按 OOM 策略杀掉了进程。理解原因要回到 cgroup：资源怎么分组、限额写在哪、计数怎么读、限流与杀进程有什么区别。这篇讲 v2 层级与控制器，内存文件判读，OOM 事件计数，软上限限流而非杀死，以及 JVM、Go 运行时怎么感知限额。

### v1 与 v2：层级结构与控制器

cgroup 是内核给进程分组并施加资源限制的机制。v1 按控制器分多个独立层级，每个控制器一棵树；v2 统一成一棵层级树，每个节点挂启用的控制器，接口更规整。现代发行版与新容器运行时多用 v2。判断当前版本看挂载点与控制器文件：v2 根目录有 `cgroup.controllers`，列出该层级可用控制器。

```bash
# 查看 cgroup 版本与当前层级可用控制器
mount | grep cgroup
cat /sys/fs/cgroup/cgroup.controllers
```

v2 里每个子目录代表一组进程，资源限制写在该组的控制器文件下。控制器按需要启用，未启用的控制器文件不存在。容器的 cgroup 由运行时创建，路径在 `memory`、`cpu` 等控制器目录下。理解层级是为了找对限额文件：限制作用在哪个组，就看哪个组的文件。

v1 与 v2 接口不通用，排查前先确认系统版本，避免拿 v2 文件路径在 v1 上找。容器运行时把限额写进对应 cgroup，应用看到的内存上限与宿主机物理内存是两回事。

v1 时代不同控制器分散在各自挂载点，cpu、memory、io 各看一棵树，排查要跨多个路径拼接信息；v2 统一后同一个进程组目录下能找到各控制器文件，计数与限额对照更直接。节点上混跑的老服务可能仍挂在 v1 层级，新容器在 v2 层级，读文件前先按进程 cgroup 文件确认归属。控制器不是默认全开，v2 根目录列出的可用控制器要逐级启用，子组继承父组已启用的控制器；某控制器文件缺失时，先确认该控制器是否在这个层级被启用，而不是直接判定限额没生效。

### 内存限额：max、current 与 events

v2 内存控制器三个关键文件：`memory.max` 是硬限额，达到后触发 OOM；`memory.current` 是当前用量；`memory.events` 记录事件计数。读这几个文件就能判断用量离限额多远、是否已经发生过 OOM。

```bash
# 查看某 cgroup 内存限额、当前用量与事件
cat /sys/fs/cgroup/<group>/memory.max
cat /sys/fs/cgroup/<group>/memory.current
cat /sys/fs/cgroup/<group>/memory.events
```

`memory.events` 里 `oom` 是达到限额触发 OOM 的次数，`oom_kill` 是实际被杀进程的次数；两者都可能增长，分别表示事件发生与杀进程动作。`memory.current` 含文件页与内核占用，不只是进程 RSS，所以应用 RSS 看起来没满，组内总用量仍可能触顶。缓存、内核分配、其他同组进程都计入限额。

判读时先看 current 与 max 的比例，再看 events 计数是否在增长。计数增长说明反复触限，只看单次进程内存会误判。限额设置要留余量，把文件页与内核开销算进去。

### memory.high：限流而不是杀进程

除了硬限额 `memory.max`，v2 还有 `memory.high` 软上限。用量超过 high 时内核回收内存、压制该组分配，进程被限流拖慢，但不立即杀死；继续涨到 max 才 OOM 杀进程。high 与 max 之间是缓冲带，用于给突发流量留余地。

| 文件 | 作用 | 超限时行为 |
| --- | --- | --- |
| memory.high | 软上限缓冲带 | 回收与限流，压慢分配，不杀进程 |
| memory.max | 硬限额 | 触发 OOM，杀死组内进程 |
| memory.current | 当前组内存用量 | 只读，含文件页与内核占用 |
| memory.events | oom 与 oom_kill 计数 | 只读，判断是否反复触限 |
| memory.swap.max | swap 限额 | 控制换出，按是否启用 swap |

区分限流与 OOM：性能变慢但进程还在，多是踩到 high；进程被杀、事件计数增长，才是触达 max。配置时 high 设在 max 之下一段距离，让突发先被回收缓冲，而不是直接杀进程。硬限额必须设，否则组内无上限会挤占宿主。

### 运行时堆感知：JVM 与 Go

限额是 cgroup 层的，运行时默认可能按宿主物理内存算堆大小，导致堆申请超过 cgroup 限额被 OOM。JVM 与 Go 都需要感知 cgroup 限额：新版 JVM 支持读取容器内存上限，Go 运行时按 cgroup 限制调整 GOMEMLIMIT。应用堆、元空间、线程栈与本地库开销都要算进限额。

```bash
# 查看进程 cgroup 路径与对应内存文件
cat /proc/<pid>/cgroup
# Go 服务可设 GOMEMLIMIT 配合 cgroup 限额
```

JVM 堆不要配成接近 cgroup max，留出堆外与线程空间；容器限额低于宿主内存时，确认运行时没有按宿主内存预留过大堆。Go 的 GC 目标与内存上限协调，避免运行时认为内存充足而过度增长。排查 OOM 时对比：cgroup 限额、运行时堆配置、实际 current 三者是否匹配。

堆感知是否生效要看运行时版本：旧版 JVM 不读 cgroup 限额，需要显式指定堆大小；Go 在较早版本也可能只认宿主内存，要靠 GOMEMLIMIT 或补丁版本对齐限额。除了堆，线程栈、元空间、直接内存、本地库分配的堆外内存都不受堆上限约束，却同样计入 cgroup current，只压堆大小挡不住堆外增长触顶。压测时让运行时跑满到接近限额，观察是先触发限流还是直接被杀，据此反推堆与堆外各占多少。

### systemd-run 隔离 scope 验证

要复现限额行为而不污染系统，可用 `systemd-run --scope` 起一个带内存限额的临时 scope，在里面跑进程观察 OOM 与限流。scope 是独立 cgroup 组，限额写在该组，结束即清理。这种方法适合在测试环境验证限额值与行为，再搬到容器配置。

```bash
# 以 200M 内存限额起临时 scope 跑命令观察 OOM
systemd-run --scope -p MemoryMax=200M --user bash -c '运行压测命令'
```

验证时观察 `memory.current` 增长到 max 的过程与 events 计数。临时 scope 不影响其他进程，便于对比不同限额值。容器场景下同样的文件在对应容器 cgroup 路径读取。复现后记录限额、用量曲线与被杀现象，作为调参依据。

### 排查顺序与判断

OOM 排查按链路走：先确认进程是否被 cgroup OOM 杀（退出码、events 计数），再读 `memory.current` 与 `max` 看用量构成，区分 RSS、文件页与内核占用；接着检查运行时堆是否按限额配置；最后核对限额值是否留足缓冲。`memory.high` 用于限流缓冲，`memory.max` 是最后红线。

常见误判：把 cgroup OOM 当成应用自身 panic；只看进程 RSS 忽略组内总用量；运行时堆按宿主内存预留导致超限。限额不是越小越安全，过小会频繁限流拖慢业务。结合压测定限额，留出缓冲与故障余量。

### 本章要点

- cgroup v2 统一层级树，控制器在组目录下启用；排查前先确认 v1/v2 版本与 cgroup 路径
- 内存判读看 `memory.max`（硬限额）、`memory.current`（含文件页与内核占用）、`memory.events` 的 oom/oom_kill 计数
- `memory.high` 是软上限，超限时回收限流不杀进程；涨到 `memory.max` 才 OOM，两者之间留缓冲带
- JVM/Go 运行时要感知 cgroup 限额，避免按宿主内存预留过大堆；堆外与线程开销计入限额
- 用 `systemd-run --scope` 带 MemoryMax 起临时 scope 复现限额与 OOM，结束即清理
- 排查先看退出码与事件计数，再读用量构成与运行时配置；限额结合压测定值，留缓冲余量
