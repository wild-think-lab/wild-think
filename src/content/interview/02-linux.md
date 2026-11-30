---
title: Linux 系统与排障
en: LINUX & TROUBLESHOOTING
desc: 面试里的 Linux 题几乎都在考"你能不能从现象推到根因"，命令只是证据，判断顺序才是分数。
order: 2
icon: terminal
accent: '#ff8a3d'
---

## 进程有哪几种状态，僵尸进程是什么

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">基础</span></p>

主要状态（`ps` 的 STAT 列）：

| 状态 | 含义 | 常见成因 |
| --- | --- | --- |
| R | 运行/可运行 | 正常 |
| S | 可中断睡眠 | 等 IO、等锁、sleep |
| D | 不可中断睡眠 | 等磁盘/网络存储，`kill -9` 也杀不掉 |
| Z | 僵尸 | 子进程已退出，父进程未 `wait()` |
| T | 停止 | `Ctrl+Z`、`SIGSTOP` |

**僵尸进程的本质**：进程实体已释放，只剩退出状态等父进程回收。`kill` 无效，**要解决父进程**（让它 wait，或重启父进程）。

**大量 D 状态说明**：多半是存储或网络文件系统卡住，这时系统负载会很高但 CPU 空闲。

**速记**：R 跑、S 等、D 卡 IO 杀不掉、Z 等父收尸、T 被停。

## load average 三个数字怎么看

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">判断</span></p>

`load` 是**运行队列长度 + 不可中断睡眠任务数**的 1/5/15 分钟滑动平均。

```
判断口径：和 CPU 核数比
  4 核机器 load 4 ≈ 满载；持续 > 核数 1.5 倍 → 排队明显
  但 load 高而 CPU 低 → 大概率是 D 状态（IO 卡住）
```

**这解释了最常见的误判**："load 20，CPU 只有 10%" → 不是 CPU 问题，去看磁盘/网络存储。

```bash
uptime
vmstat 1 5           # r 列 = 运行队列，b 列 = 阻塞进程
ps -eo stat,pid,comm | awk '$1 ~ /D/'
```

**速记**：load 要和核数比；高 load 低 CPU → 查 IO。

## free 的输出怎么看，buff/cache 算不算可用内存

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">内存</span></p>

```
              total        used        free      shared  buff/cache   available
Mem:           15Gi       6.0Gi       0.5Gi       0.1Gi       9.0Gi        9.2Gi
```

关键三点：

```
① available 才是"还能给新进程用"的量（free + 可回收缓存）
② buff/cache 是被文件缓存占用的，需要时会自动回收，不算泄漏
③ free 很小但 available 很大 → 完全正常，Linux 故意把空闲内存拿来做缓存
```

**真正要警惕**：`available` 持续走低 + `swap` 使用上升 + 频繁 `si/so`。

**OOM 判断**：`dmesg -T | grep -i "out of memory"`，或看 `/var/log/messages`；OOM killer 会打印被杀的进程与内存占用。

**速记**：看 available 不看 free；缓存可回收；swap 抖动才是危险信号。

## 磁盘满了怎么排查

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">实操</span></p>

按"是不是真满 → 谁占的 → 能不能删 → 怎么防"四步：

```bash
df -h                       # 先确认是哪个分区满
du -sh /* 2>/dev/null | sort -rh | head    # 逐层往下钻
lsof +L1                    # 已删除但仍被进程占用的文件（df 满 du 不大时的元凶）
journalctl --disk-usage     # 系统日志占用
```

**经典陷阱**：`df` 显示满但 `du` 加起来没那么多 → 有进程握着"已删除"的文件句柄，空间不释放。**处理方式是重启/重载该进程**，不是继续找文件。

**防复发**：日志轮转（logrotate）、容器日志大小限制、`/tmp` 定期清理、磁盘水位告警设在 80%。

**速记**：df → du → lsof +L1 → 轮转与告警。

## inode 用尽是什么现象

<p class="q-tags"><span class="q-tag">进阶</span></p>

现象：**磁盘还有空间，但创建文件报 "No space left on device"**。

```bash
df -i                       # 看 IUse%
find / -type f | sed 's#/[^/]*$##' | sort | uniq -c | sort -rn | head
```

**成因**：大量小文件（会话文件、邮件队列、缓存碎片、容器层）。

**解决**：清理小文件；长期方案是调整业务写入方式（合并、定期归档）、独立分区、或换用支持更大 inode 密度的文件系统配置（`mkfs -N`，需格式化）。

**面试加分**：能主动提"`df -h` 正常但写不进去，先查 `df -i`"。

**速记**：空间够但写不进 → 查 inode。

## 端口被占用怎么查

<p class="q-tags"><span class="q-tag">基础</span></p>

```bash
ss -lntp | grep :8080        # 谁在监听
ss -tnp | grep :8080         # 谁连着
lsof -i :8080                # 老工具，信息更全
```

**区分两件事**：

```
监听（LISTEN）→ 服务占用了端口
连接（ESTABLISHED）→ 客户端连进来了
```

**常见报错对照**：

| 报错 | 含义 |
| --- | --- |
| Address already in use | 端口被别的进程监听 |
| Connection refused | 端口没人监听或被防火墙 reject |
| Connection timed out | 包丢了或被 drop（防火墙/路由） |

**速记**：ss -lntp 看监听，拒绝=没监听，超时=被丢。

## 权限模型与 SUID 的风险

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">安全</span></p>

```
rwx 三位 × 属主/属组/其他
特殊位：SUID(4) 执行时以属主身份运行；SGID(2) 以属组；Sticky(1) 仅属主可删
```

**关键判断**：

```
① 普通用户能读 /etc/shadow 吗？不能 → 说明权限模型生效
② 一个 SUID root 的程序如果有命令注入，等于给了 root
③ find / -perm -4000 -type f 是必查项（找不该存在的 SUID）
```

**加固**：非必要不给 SUID；用 `sudo` 精细授权（指定命令 + 参数约束），而不是给全部；文件权限默认 644/755。

**速记**：SUID = 提权面；查 `-perm -4000`；用 sudo 白名单代替。

## systemd 服务起不来怎么查

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">实操</span></p>

固定四步：

```bash
systemctl status myapp -l        # 先看最后几行报错
journalctl -u myapp -n 50 --no-pager   # 服务自己的日志
systemctl cat myapp              # 看单元文件（ExecStart/User/Environment）
systemd-analyze verify /etc/systemd/system/myapp.service
```

**高频原因**：

| 现象 | 原因 |
| --- | --- |
| status=203/EXEC | 路径错 / 无执行权限 / shebang 错 |
| status=200 | 服务自己退出码非 0（看应用日志） |
| 启动即退出但无报错 | 前台进程后台化了（systemd 要求前台运行） |
| 端口冲突 | 见上一条 |
| 环境变量缺失 | `Environment=` 或 `EnvironmentFile=` 没配 |

**加分点**：`Type=simple/notify/forking` 用错也会导致"看起来启动失败"。

**速记**：status → journalctl → cat 单元 → 看 ExecStart 与 Type。

## 日志都在哪，怎么定位一次报错

<p class="q-tags"><span class="q-tag">日志</span></p>

```
/var/log/messages、/var/log/syslog   → 系统级
journalctl                            → systemd 统一日志（-u 服务、-b 本次启动、-p err）
应用自己的日志路径                     → 由应用配置决定
/var/log/nginx/、/var/log/mysql/       → 服务专用
```

定位顺序：**时间点 → 关键字 → 关联**。

```bash
journalctl -b -p err --since "10 min ago"
grep -n "ERROR" /var/log/app/app.log | tail -20
```

**关键认知**：报错时间点往往比报错内容更重要，先锁定"什么时候开始坏的"，再去比对变更记录。

**速记**：先定位时间，再找关键字，最后和变更对齐。

## 文件句柄、端口、内核参数怎么调

<p class="q-tags"><span class="q-tag">进阶</span></p>

三个最常被问的参数：

```
① 文件句柄：ulimit -n / limits.conf（No file）
   现象：too many open files
② 连接队列：net.core.somaxconn、tcp_max_syn_backlog
   现象：高并发下新连接被拒、SYN 丢弃
③ 端口复用：net.ipv4.tcp_tw_reuse（TIME_WAIT 堆积时）
```

**注意**：调参前先确认"瓶颈真的是这个"。`ss -s` 看 TIME_WAIT 数量，`cat /proc/sys/...` 看当前值；改完要持久化（`/etc/sysctl.d/99-xxx.conf`），否则重启失效。

**速记**：先证明瓶颈，再调参，最后持久化。

## 一台机器突然变慢，你的排查顺序

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">综合</span></p>

按"资源 → 进程 → IO → 网络 → 外部依赖"的顺序，用一条命令链取证：

```bash
uptime            # load 与核数对比
vmstat 1 5        # r/b 队列、si/so、wa
top -o %CPU       # 谁在吃 CPU
iostat -x 1 3     # %util、await 是否异常
ss -s             # 连接数、TIME_WAIT
dmesg -T | tail -50   # 硬件/内核报错、OOM
```

| 现象 | 结论 |
| --- | --- |
| load 高、CPU 低、wa 高 | IO 卡住（磁盘/存储） |
| CPU 高且是单进程 | 应用死循环/正则回溯 |
| 内存 available 低 + swap 抖 | 内存不足，看 OOM |
| 连接数暴涨 | 下游变慢导致堆积，或攻击 |
| 一切正常但业务慢 | 看下游依赖与 DNS |

**收口金句**："先分清是资源不够、被卡住、还是被下游拖住，再往下钻一层。"

**速记**：load → vmstat → top → iostat → ss → dmesg。

## crontab 不执行怎么查

<p class="q-tags"><span class="q-tag">实操</span></p>

按五条查，几乎能覆盖全部情况：

```
① 环境变量：cron 的 PATH 极简，脚本里要用绝对路径或自己设 PATH
② 权限与属主：crontab -u 谁，脚本属主是否可执行
③ 工作目录：cron 启动目录是家目录，脚本里要 cd 到目标目录
④ 日志：/var/log/cron 或 journalctl -u crond 看有没有执行记录
⑤ 语法：分钟/小时/日/月/周，别把 */5 和 5 搞混
```

**加分点**：把输出重定向到日志（`>> /var/log/task.log 2>&1`），否则出错静默无感。

**速记**：路径、权限、目录、日志、语法。
