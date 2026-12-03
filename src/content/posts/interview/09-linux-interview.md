---
title: Linux 运维面试题：25 个问题的答案骨架
description: 从"负载高怎么查"到"删了文件空间不释放"，每题给出答题顺序与判断依据，附面试官最常追问的那一句。
date: 2023-03-29
tags: [面试,Linux,运维,求职]
---

### 起因：面试前临阵磨枪，先把每题的答题顺序和判断依据捋一遍

25 个运维高频问题，每题给答题顺序、判据和追问；先记顺序再背命令。

| 题型 | 考察点 | 答法骨架 |
| --- | --- | --- |
| 性能与故障（负载、内存、磁盘、CPU） | 会不会看指标分层定位，而不是先猜服务 | 看核数与队列 → 区分 CPU/IO/锁 → 定位进程，给出判据 |
| 网络与连接（打不开、TIME_WAIT、握手） | 排查顺序与连接状态理解 | DNS → 连通 → 端口 → TLS → 应用，说清状态与处置 |
| 系统服务与存储（服务起不来、定时任务、链接、RAID） | 故障分层与基础概念边界 | 配置/端口/权限/资源逐层查；概念按 inode、空间利用率对比 |
| 脚本自动化与容器（统计、巡检、set -e、namespace/cgroup） | 脚本严谨性与容器隔离理解 | 免密与默认值处理；讲清共享内核、PID 1、分层镜像 |

### 性能、故障与网络

**1. 负载（load average）飙高，你怎么查？**

顺序：看核数 → us/sy/wa → 区分 CPU/IO 型 → 定位进程。

```bash
nproc; uptime
top            # 1 键看每核
vmstat 1 5     # r 队列、b 阻塞、si/so
pidstat -u -d 1
```

`load > 核数` 且 `r` 长是 CPU 不足，`wa` 高是 IO 瓶颈，`b` 多而 CPU 空闲是 IO/锁；load 高 CPU 不高多为 IO 阻塞。

**2. 内存还剩多少？**

```bash
free -m        # 看 available，不是 free
```

`available` 才是新进程可用量；OOM 看 `dmesg -T | grep -i 'killed process'`，退出码 137。

**3. 磁盘满了怎么查？**

```bash
df -h; df -i               # 空间 vs inode
du -sh /* | sort -h | tail
lsof +L1 | head            # 已删除但仍被占用的文件
```

三类：写满、inode 用尽、删文件句柄未释放；删大文件 df 没降多为进程持有 fd，重启或 `:>file` 截断。

**4. CPU 100%，怎么定位到代码？**

```bash
top -H -p <pid>       # 找线程
perf top -p <pid>
perf record -F 99 -p <pid> -g -- sleep 10 && perf report
```

Java 用 `jstack` 抓栈，对上 top -H 线程 ID。

**5. "网站打不开"，你的排查顺序？**

```
① DNS：dig / nslookup
② 连通：ping 网关 → ping 目标 IP
③ 端口：telnet / nc -zv
④ TLS：openssl s_client
⑤ 应用：curl -v 看状态码与响应头
```

ping 通端口不通 → 防火墙、安全组、服务没监听（`ss -lntp`）。

**6. TIME_WAIT 很多，有影响吗？**

```bash
ss -ant state time-wait | wc -l
```

主动关闭方才有，60 秒后消失，占本地端口；解法连接池或 `tcp_tw_reuse`；`tcp_tw_recycle` 在 NAT 误丢连接。

**7. 一个 TCP 连接的完整过程？**

握手（SYN/SYN-ACK/ACK）→ 传输 → 四次挥手 → 主动关闭方进 TIME_WAIT；半连接队列溢出丢新连接，`netstat -s | grep -i listen` 查 overflow。

### 系统服务与存储文件

**8. 服务起不来，怎么查？**

```bash
systemctl status <svc> -l
journalctl -u <svc> -n 50 --no-pager
```

四层：配置语法 → 端口占用 → 权限/依赖 → 资源限制；起成功即退多为 `Type`/`forking` 混用或无前台进程。

**9. 定时任务没执行，怎么查？**

```
① crontab 是否在正确的用户下
② cron 服务是否在跑
③ 环境变量（cron 的 PATH 很短）
④ 脚本权限与 shebang
⑤ 看 /var/log/cron 或 journalctl -u cron
```

手动能跑 cron 不行，多是环境变量或相对路径。

**10. 一台机器要上线，你会做哪些加固？**

```
□ 关闭不必要服务与端口
□ SSH 禁密码、禁 root 登录、限源 IP
□ 防火墙默认拒绝
□ 时间同步（chrony）
□ 内核参数（somaxconn、文件句柄）
□ 日志与审计（auditd/journald 保留）
□ 自动安全更新策略
□ 监控 agent 与备份
```

**11. 软链接和硬链接的区别？**

硬链接是同一 inode 别名，不跨文件系统、不连目录；软链接是路径指针，可跨文件系统，原文件删失效。

**12. RAID5 与 RAID10 怎么选？**

RAID5 利用率 n-1，写有校验开销、重建风险大；RAID10 性能好、重建快，利用率 50%；高写入用 RAID10。

### 脚本与自动化

**13. 统计 nginx 日志里访问量 Top 10 的 IP**

```bash
awk '{print $1}' access.log | sort | uniq -c | sort -rn | head -10
```

按小时统计 → `awk` 取时间字段切小时，或 `cut -c1-13`。

**14. 写一个脚本，批量检查 10 台机器的磁盘使用率，超 80% 报警**

```bash
for h in web{01..10}; do
  u=$(ssh -o BatchMode=yes "$h" "df -h / | awk 'NR==2{gsub(/%/,\"\",\$5);print \$5}'")
  [ "${u:-0}" -gt 80 ] && echo "ALERT $h ${u}%"
done
```

要点：`BatchMode=yes`、默认值、`set -euo pipefail`。

**15. `set -euo pipefail` 分别是什么？**

```
-e  命令失败即退出
-u  使用未定义变量报错
-o pipefail  管道中任一命令失败即整体失败
```

`-e` 在 `if`、`&&`/`||` 左侧、命令替换部分场景不生效。

### K8s 容器、软素质与细节

**16. 容器和虚拟机的区别？**

容器共享宿主内核，namespace 隔离视图、cgroup 限资源；虚拟机独立内核；容器轻、隔离弱。

**17. 容器里 PID 1 的问题？**

PID 1 默认忽略 SIGTERM、不回收僵尸进程；用 `tini`/`dumb-init` 处理。

**18. 镜像为什么分层？**

相同基础层只拉一次、未变层复用；层数多慢。

**19. 你做过最有价值的一次优化？**

结构：现象（指标）→ 根因 → 改动 → 对比 → 沉淀。

**20. 线上故障你先做什么？**

先定影响面 → 止血（回滚/降级）→ 根因 → 复盘

**21. 你怎么保证变更不出事？**

窗口 + 清单 + 回滚预案 + 灰度 + 观察期；70% 故障来自变更。

**22. 遇到不会的问题怎么办？**

说清"我会怎么查"（去哪查、用什么工具、找谁）比硬编可信。

**23. `kill -9` 与 `kill -15` 的区别？**

15（TERM）可捕获、优雅退出；9（KILL）不可捕获、直接杀；优先 15，强杀易丢数据、留锁。

**24. 为什么 `df` 和 `du` 对不上？**

文件被删进程持有、inode 与块口径不同、挂载点重叠（`du` 跨挂载点）。

**25. `iptables` 与 `firewalld` 的关系？**

firewalld 是 iptables/nftables 前端；规则看 `iptables -L -n`、`nft list ruleset`。

### 面试建议

先说顺序后说命令，先给思路；给判据比"用 top 看一下"得分高；不会给查法；备两案例。

### 本章要点

- 性能排查先看核数与队列，区分 CPU 不足、IO 瓶颈、锁等待，再用 pidstat 定位
- 内存看 available；磁盘满分空间、inode、已删占用句柄三类；CPU 100% 用 top -H、perf 定位线程
- 网络按 DNS→连通→端口→TLS→应用逐层查；TIME_WAIT 主动关闭方，靠连接池/reuse 缓解
- 服务起不来按配置、端口、权限、资源四层查；脚本要 BatchMode、默认值、set -euo pipefail
- 容器共享内核、靠 namespace/cgroup 隔离；答题先给顺序判据，不会给查法，备两案例
