---
title: 端口占用排查：ss、lsof 与 TIME_WAIT 堆积
description: ss、lsof、fuser 查端口占用，区分进程占用与内核保留，解读 TIME_WAIT 堆积成因。
date: 2026-03-16
tags: [工具, 网络, 排障]
---

### 起因：服务起不来，报 address already in use，但 ps 里找不到对应进程

新服务启动时日志反复报 bind: address already in use，ps 里找不到同名进程，旧服务明明已停。端口被占分两种：某进程真在监听，或内核残留连接状态、保留端口段挡住绑定。这篇按顺序讲 ss、lsof、fuser 读法，TIME_WAIT 成因，以及容器端口映射下从哪层看起。

### ss 的三个常用视图：监听、全量连接与汇总

`ss` 是 `iproute2` 套件里的套接字查看工具，替代老式 netstat，输出更快、信息更全。

```bash
# 只看处于 LISTEN 的 TCP 端口，显示进程与 PID
ss -lntp

# 看全部 TCP 连接（含 ESTABLISHED、TIME_WAIT 等）
ss -tanp

# 汇总统计：各状态连接数量
ss -s
```

`-l` 只列监听套接字，`-n` 不做域名解析、直接显示数字地址端口，`-t` 限定 TCP，`-p` 显示占用进程（需要 root 才能看到其他用户进程的名字）。先 `ss -lntp` 定位监听者；再 `ss -tanp` 看该端口上有没有残留连接；`ss -s` 一眼看出 TIME_WAIT 数量是否异常偏高。

### lsof、fuser 与两类端口占用

知道端口号后，用 lsof 反查进程：

```bash
# 谁在占用 8080 端口
lsof -i :8080

# fuser 直接给出 PID，可配合 kill 清理
fuser -v 8080/tcp
```

| 排查视角 | 命令 | 适用场景 |
| --- | --- | --- |
| 监听者定位 | `ss -lntp` | 服务启动报占用，先确认谁在 LISTEN |
| 连接残留 | `ss -tanp` | 端口上有大量非监听连接，判断状态堆积 |
| 按端口反查进程 | `lsof -i :PORT` | ss 看不到进程名时交叉验证 |
| PID 直取 | `fuser -v PORT/tcp` | 脚本化取 PID 并清理残留进程 |

两类占用要分开：第一类是进程占用，进程持有监听套接字，`ss -lntp` 和 lsof 都能看到进程名，停掉对应进程即可。第二类是内核侧占用：端口落在内核保留端口段（`ip_local_reserved_ports`），或旧连接还处于 TIME_WAIT 等状态导致新绑定被拒；这类情况 ps 和 lsof 里看不到业务进程，需要从连接状态和内核参数入手。

排查顺序上先 `ss -lntp` 看有没有监听者，再用 lsof 或 fuser 交叉确认 PID；如果命令行里显示的进程名与预期不符，不要直接 kill，先核对进程启动命令、工作目录和所属用户，避免误停无关服务。一个端口被多个进程通过 SO_REUSEPORT 同时监听也属正常，此时 ss 会列出多条记录，要看清分发方式而不是当成残留。系统重启后端口仍被占，优先检查 systemd 单元或开机自启脚本里是否重复拉起了同名服务。

### TIME_WAIT 堆积：成因与 tcp_tw_reuse

主动关闭连接的一方会进入 TIME_WAIT，等待两个 MSL 时长以保证最后报文到达、避免旧连接的延迟报文混入新连接。短连接业务（HTTP 接口频繁新建关闭）下 TIME_WAIT 数量天然偏多，判断标准不是绝对数字，而是是否持续上涨到影响新连接建立。

```bash
# 统计各状态数量，观察 TIME_WAIT 趋势
ss -s

# 查看相关内核参数（默认值以官方文档与 sysctl 输出为准）
sysctl net.ipv4.tcp_tw_reuse
```

`tcp_tw_reuse` 允许对出站新连接复用处于 TIME_WAIT 的端口，只影响本机主动发起的连接，不是让服务端绕过等待。历史上的 `tcp_tw_recycle` 在现代 Linux 内核中已被移除，不要再按老教程调它。真正要降的是短连接数量：上游做连接池、保持长连接、在网关层复用连接，比反复改内核参数更有效。

判断 TIME_WAIT 是否成问题，要看趋势而不是单次数值：空闲服务上几十条 TIME_WAIT 属正常；如果连接数持续爬升、伴随新连接失败或 `time wait bucket table overflow` 这类内核日志，才说明状态堆积已经影响绑定。统计时按远端地址和端口分组，区分是本机主动短连产生的，还是对端关闭后留在本机的。调参之前先抓一份连接状态快照留存，改完再对比数量变化，避免把正常波动误判成参数生效。

### netstat 缺失与容器端口映射的排查顺序

精简镜像里常常没有 netstat，直接用 ss；ss 也没有时，可以读 `/proc/net/tcp`、`/proc/net/tcp6` 按 inode 对照 `/proc/<pid>/fd` 找进程。容器场景下不要只在容器内看：端口映射由宿主机的 Docker/Containerd 配 iptables 或 proxy 转发，先在宿主机 `ss -lntp` 看映射端口由谁监听（dockerd-proxy 或 kube-proxy），再进容器看进程内部监听端口；容器内 `ss -tanp` 看到的是容器网络命名空间里的连接，宿主机端口占用属于另一层。

### 本章要点

- `ss -lntp` 定位监听者，`ss -tanp` 看残留连接，`ss -s` 汇总各状态数量；lsof、fuser 用于按端口反查 PID
- 端口占用分进程占用与内核侧占用两种，后者在 ps 里看不到业务进程，要查连接状态与保留端口段
- TIME_WAIT 由主动关闭方进入，短连接业务天然偏多；`tcp_tw_reuse` 只对出站连接生效，`tcp_tw_recycle` 已从内核移除
- 降低 TIME_WAIT 的根本手段是连接池与长连接复用，而不是依赖内核参数硬扛
- 容器排查先看宿主机映射端口，再进容器看内部监听；精简镜像没有 netstat 时用 ss 或读 /proc/net 对照 fd
