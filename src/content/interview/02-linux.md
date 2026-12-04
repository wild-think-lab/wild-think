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

一句话原理：内核用 PCB 描述每个进程，状态字段记录它在跑、在等资源还是已退出待回收；`ps` 的 STAT 列就是这个视图，看状态是为了判断卡点在哪一层，而不是背字母。

主要状态（`ps` 的 STAT 列）：

| 状态 | 含义 | 常见成因 |
| --- | --- | --- |
| R | 运行/可运行 | 在 CPU 上跑或在运行队列排队 |
| S | 可中断睡眠 | 等 IO、等锁、sleep，可被信号唤醒 |
| D | 不可中断睡眠 | 等磁盘/网络存储，`kill -9` 也杀不掉 |
| Z | 僵尸 | 子进程已退出，父进程未 `wait()` |
| T | 停止 | `Ctrl+Z`、`SIGSTOP` |

**僵尸进程的本质**：进程实体（内存、fd）已释放，只剩退出状态码和槽位等父进程回收。`kill` 无效，**要解决父进程**：让它 `wait()` 回收，或重启父进程由 init 接管。查看命令：

```bash
ps -eo pid,ppid,stat,comm | awk '$3 ~ /Z/'
```

**大量 D 状态说明**：多半是存储或网络文件系统卡住，负载高但 CPU 空闲，配合 `iostat -x` 看 await、`df -h` 看挂载点确认。

真实场景：一次发布后出现若干 Z 状态进程，父进程是旧版本常驻程序、退出后没回收子进程，重启父进程后僵尸被 init 收走。收口：答清 R/S/D/Z/T 卡点，说明僵尸要从父进程入手即可。

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：僵尸进程会不会耗尽资源，堆到多少需要处理？</b>僵尸只占一个 PID 和进程表项，不占内存与 CPU；但进程表有上限，持续增长会导致新进程无法创建。处理对象是父进程（让其回收或重启父进程），不是去 kill 僵尸本身。</li>
<li><b>追问二：D 状态卡住多久要警惕，怎么区分正常 IO 和存储故障？</b>单个 D 状态短暂出现可能是正常磁盘 IO；若 vmstat 的 b 列持续大于 0、iostat 中 await 长时间高位、多个进程同时处于 D，说明存储链路异常，需查磁盘健康与挂载点。</li>
</ul>
</div>

**速记**：R 跑、S 等、D 卡 IO 杀不掉、Z 等父收尸、T 被停。

## load average 三个数字怎么看

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">判断</span></p>

一句话原理：load average 统计的是"正在用 CPU 的 + 卡在不可中断睡眠（D 状态）的任务"总数，按 1/5/15 分钟取滑动平均，所以它既包含 CPU 排队，也包含 IO 等待，单看数值不能直接等于 CPU 忙。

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

数字口径：判断是否满载要除以核数，`nproc` 先看有几核；4 核上 load 4 表示平均每个核一个任务，接近饱和，持续超过核数 1.5 倍排队就明显。三个时间窗的读法：1 分钟高、15 分钟低说明压力正在起来，反之在回落，结合 vmstat 的 r 列判断是瞬时尖峰还是持续排队。

取舍场景：一台数据库机器 load 长期 8 到 10，但 CPU 利用率不高，`wa` 一列偏高，说明瓶颈在磁盘 IO 而不是算力；这时加 CPU 没用，要查慢查询、缓存和磁盘吞吐。收口：load 必须和核数、CPU、IO 一起读，高 load 低 CPU 先往 IO 方向查。

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：1、5、15 分钟三个数字不一致时，怎么判断压力趋势？</b>1 分钟显著高于 15 分钟说明压力正在上升，反之正在回落；再看 vmstat 的 r 列运行队列是持续增长还是已经回落，区分瞬时尖峰和持续排队。</li>
<li><b>追问二：load 高于核数但业务响应正常，有没有可能不是问题？</b>load 包含等 IO 的 D 状态任务；若 r 列运行队列不大、CPU 利用率与业务 P99 延迟都正常，高 load 可能来自短时 IO 等待，需同时看 CPU、IO 与业务指标，不能只凭 load 数值下结论。</li>
</ul>
</div>

**速记**：load 要和核数比；高 load 低 CPU → 查 IO。

## free 的输出怎么看，buff/cache 算不算可用内存

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">内存</span></p>

一句话原理：Linux 把空闲内存拿来做文件页缓存（buff/cache），需要新进程内存时内核可回收这部分，所以判断内存够不够要看 available，而不是盯 free 那一列。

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

数字口径：available 持续低于总内存 10% 到 20%，同时 swap si/so 频繁交换，才算内存压力；free 很小但 available 充足属于正常缓存占用。若 free 只剩几百兆而 available 还有八九 G，别误判成内存满去重启。收口：看 available 不看 free，缓存可回收，swap 抖动才是危险信号。

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：available 剩多少、配合什么现象才判定内存不足？</b>available 持续低于总内存的 10% 到 20%，同时 swap 的 si/so 频繁交换并出现 OOM，才算内存压力；free 很小但 available 充足属于正常缓存占用。</li>
<li><b>追问二：OOM killer 为什么挑那个进程杀，怎么避免核心服务被回收？</b>内核按 oom_score 优先回收内存占用高、优先级低的进程；关键服务可调 oom_score_adj 降低被杀概率，但根因仍是修内存泄漏，不能只把进程保护起来。</li>
</ul>
</div>

**速记**：看 available 不看 free；缓存可回收；swap 抖动才是危险信号。

## 磁盘满了怎么排查

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">实操</span></p>

一句话原理：磁盘报错有两类——真的容量满，或者文件被进程占着句柄没释放；排查先确认分区，再逐层找大目录，最后处理已删除句柄，顺序反了会在空目录里反复翻。

按"是不是真满 → 谁占的 → 能不能删 → 怎么防"四步：

```bash
df -h                       # 先确认是哪个分区满
du -sh /* 2>/dev/null | sort -rh | head    # 逐层往下钻
lsof +L1                    # 已删除但仍被进程占用的文件（df 满 du 不大时的元凶）
journalctl --disk-usage     # 系统日志占用
```

**经典陷阱**：`df` 显示满但 `du` 加起来没那么多 → 有进程握着"已删除"的文件句柄，空间不释放。**处理方式是重启/重载该进程**，让句柄关闭、空间回收，不是继续找文件。

**防复发**：日志轮转（logrotate）、容器日志大小限制、`/tmp` 定期清理、磁盘水位告警设在 80%。补充命令：逐层下钻时 `du -sh /var/* 2>/dev/null | sort -rh | head`，日志占用看 `/var/log`，容器场景查 `/var/lib/docker/containers/*/*-json.log`。

真实场景：一次业务机磁盘告警，`df -h` 根分区 100%，但 `du -sh /` 加起来差好几个 G；`lsof +L1` 发现一个老进程握着已删除的访问日志句柄，重载该进程后空间立刻释放。取舍上，删大文件前先确认文件没有被别的实例共用、是否还在归档周期内，截断比直接删除更稳妥。收口：df 确认分区、du 定位目录、lsof 查悬空句柄，最后靠轮转和告警防复发。

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：删了大文件空间没释放，怎么确认句柄仍被占用？</b>用 lsof +L1 查看已删除但仍被进程打开的文件；确认后需重启或重载持有句柄的进程空间才回收，期间不能反复删同类文件。</li>
<li><b>追问二：在线删日志和截断日志，对运行中的服务有什么区别？</b>直接删除正在写入的文件会留下悬空句柄、空间不释放；正确做法是截断清空文件（保持文件存在）或走日志轮转，操作前先确认服务日志输出路径，避免误删其他实例文件。</li>
</ul>
</div>

**速记**：df → du → lsof +L1 → 轮转与告警。

## inode 用尽是什么现象

<p class="q-tags"><span class="q-tag">进阶</span></p>

一句话原理：文件系统除了分配磁盘块存数据，还要为每个文件分配一个 inode 记录元数据；inode 数量在格式化时定死，文件太多、单个太小就会把 inode 用光，这时数据块还有剩余却建不了新文件。

现象：**磁盘还有空间，但创建文件报 "No space left on device"**。

```bash
df -i                       # 看 IUse%
find / -type f | sed 's#/[^/]*$##' | sort | uniq -c | sort -rn | head
```

**成因**：大量小文件（会话文件、邮件队列、缓存碎片、容器层、临时上传文件）。命令上先用 `df -i` 确认是哪个分区 IUse% 打满，再按目录统计文件数，定位是哪一类小文件堆积；`df -h` 此时容量百分比通常还很宽裕。除普通文件外，子目录数量也会消耗 inode，统计时目录项要一并计入。

**解决**：清理小文件；长期方案是调整业务写入方式（合并、定期归档）、独立分区、或换用支持更大 inode 密度的文件系统配置（`mkfs -N`，需格式化，生产上不能在线改）。数字口径：inode 密度在 mkfs 时按每多少字节一个 inode 计算，小文件多的业务要在格式化时调密，事后只能重格。

真实场景：一台应用机写文件报"No space left"，`df -h` 显示还有近半空间，`df -i` 才看到某分区 IUse% 100%；根因是会话目录按请求生成了上百万个临时小文件，清理并加定期归档后恢复。这类问题在文件上传、临时缓存场景最常见，排查时不要被剩余容量误导。**面试加分**：能主动提"`df -h` 正常但写不进去，先查 `df -i`"。收口：空间够但写不进先查 inode，短期清小文件，长期改写入方式和分区规划。

**速记**：空间够但写不进 → 查 inode。

## 端口被占用怎么查

<p class="q-tags"><span class="q-tag">基础</span></p>

一句话原理：端口是内核里区分本机服务的编号，监听态表示有进程绑了这个端口等连接，已连接态表示已有客户端连上来；排查先分清是监听冲突还是连接堆积，两者现象和处理完全不同。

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

命令口径：`ss -lntp` 中 `-l` 列监听、`-n` 不解析域名、`-t` 只看 TCP、`-p` 显示进程；看不到进程名多半是权限不足，需加 root 看。查 UDP 端口把 `-t` 换成 `-u`。端口范围上，Linux 本地临时端口默认 `32768-60999`（以 `/proc/sys/net/ipv4/ip_local_port_range` 为准），服务应绑知名端口或系统保留段之外的端口。

真实场景：新服务启动报 `Address already in use`，`ss -lntp` 发现 8080 被一个旧版本进程占着，确认无用后停掉旧进程再起新服务；而 `Connection refused` 是另一回事，说明目标端口根本没监听，要先把服务起来或检查防火墙规则。跨机访问还要放行防火墙对应端口。收口：`ss -lntp` 看监听，拒绝等于没监听，超时等于包被丢。

**速记**：ss -lntp 看监听，拒绝=没监听，超时=被丢。

## 权限模型与 SUID 的风险

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">安全</span></p>

一句话原理：Linux 把访问者分成属主、属组、其他三类，每类读/写/执行三位，特殊位叠加在执行位上；SUID 让程序执行时临时获得属主身份，一旦程序可被注入命令，等于把属主（常见是 root）交出去。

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

**加固**：非必要不给 SUID；用 `sudo` 精细授权（指定命令 + 参数约束），而不是给全部；文件权限默认 644/755。命令上先枚举系统自带 SUID 清单做基线，再扫业务目录，`find / -perm -4000 -type f 2>/dev/null` 逐个核对版本和用途；权限位数字 644 表示属主读写、其余只读，755 表示属主可执行、其余读和执行。

真实场景：一次基线巡检在普通用户可写目录发现一个旧工具被设了 SUID root，且版本存在已知命令注入路径，先去掉特殊位再替换为受控的 sudo 白名单；`sudo` 授权要限定具体命令和参数，避免 `sudo su` 或通配符把提权面重新打开。收口：SUID 本质是提权面，先扫 `-perm -4000`，再用 sudo 白名单代替裸 SUID。

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：除了去掉 SUID 特殊位，SUID 程序还要查哪些项？</b>枚举系统 SUID 二进制清单并对比基线，重点关注位于普通用户可写目录、版本过旧或存在命令注入路径的程序；sudo 授权要限定命令与参数，避免 sudo su 或通配符授权重新打开提权面。</li>
<li><b>追问二：Sticky 位在共享目录里防住了什么，写反会怎样？</b>/tmp 这类共享目录开启 Sticky 后，只有文件属主和 root 能删文件；若未开启，任意有写权限的用户都能删别人创建的文件；判断时看目录权限末位的 t 标识。</li>
</ul>
</div>

**速记**：SUID = 提权面；查 `-perm -4000`；用 sudo 白名单代替。

## systemd 服务起不来怎么查

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">实操</span></p>

一句话原理：单元文件定义路径、运行用户、环境和启动类型，起不来要么是程序退出，要么是 systemd 没找到程序或没等到就绪，按单元、日志、退出码逐层看。

固定四步：

```bash
systemctl status myapp -l        # 先看最后几行报错
journalctl -u myapp -n 50 --no-pager   # 服务自己的日志
systemctl cat myapp              # 看单元文件（ExecStart/User/Environment）
```

**高频原因**：

| 现象 | 原因 |
| --- | --- |
| status=203/EXEC | 路径错 / 无执行权限 / shebang 错 |
| status=200 | 服务自己退出码非 0（看应用日志） |
| 启动即退出但无报错 | 前台进程后台化了（systemd 要求前台运行） |
| 环境变量缺失 | `Environment=` 或 `EnvironmentFile=` 没配 |

**加分点**：`Type=simple/notify/forking` 用错也会导致"看起来启动失败"；改完单元文件记得 `systemctl daemon-reload` 再重启。

真实场景：脚本服务 status 报 203/EXEC，路径存在、有执行位，最后是 shebang 写错解释器；另一类应用自己 fork 到后台，simple 类型误判主进程退出，改 Type 后正常。收口：status 看退出码、journalctl 看日志、cat 看单元，再核对 Type。

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：配了 Restart 但反复重启，怎么区分崩溃循环还是资源不足？</b>看 journalctl 里退出码与重启间隔是否固定，区分进程主动退出（非 0 退出码）、被 OOM 杀掉（dmesg 有 oom 记录）还是依赖未就绪；循环期间同步看资源水位与下游依赖可用性。</li>
<li><b>追问二：Type=notify 的服务起不来，和 simple 有什么不同的排查点？</b>notify 类型要求进程主动发就绪通知，服务不调用通知接口会被判定启动超时；这类问题要核对单元文件 Type 与应用是否支持通知机制，而不是只查 ExecStart 路径。</li>
</ul>
</div>

**速记**：status → journalctl → cat 单元 → 看 ExecStart 与 Type。

## 日志都在哪，怎么定位一次报错

<p class="q-tags"><span class="q-tag">日志</span></p>

一句话原理：排障先建立"日志分系统、systemd、应用、服务专用"四个来源，定位时先用时间点缩小范围，再按关键字捞上下文，最后和变更记录对齐；时间点往往比报错文字更先给出方向。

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

命令口径：`journalctl -u 服务名` 只看该服务，`-b` 只看本次启动，`-p err` 过滤错误级别，`--since/--until` 圈时间窗；应用日志用 `grep` 找 ERROR、Exception、超时关键字，再用 `-A/-B` 看前后上下文。容器场景日志在 `docker logs 容器名`，k8s 场景用 `kubectl logs 容器名 -n 命名空间`；历史日志要靠轮转和集中采集留存，单机文件重启后可能被覆盖。

**关键认知**：报错时间点往往比报错内容更重要，先锁定"什么时候开始坏的"，再去比对变更记录、定时任务和发布窗口。真实场景：某接口偶发 500，先从访问日志定位首次报错时间，发现和一次配置变更窗口重合，再回到应用日志看该时刻的异常栈，比通篇翻日志快很多。取舍上，日志要按级别和模块分开，避免所有信息挤在一个大文件里。收口：先定位时间，再找关键字，最后和变更对齐。

**速记**：先定位时间，再找关键字，最后和变更对齐。

## 文件句柄、端口、内核参数怎么调

<p class="q-tags"><span class="q-tag">进阶</span></p>

一句话原理：调参不是把数字往大里写，而是先用现有证据确认瓶颈确实落在哪个参数上，再改对应项并持久化；凭感觉加大参数常常掩盖问题，重启后还会丢失。

三个最常被问的参数：

```
① 文件句柄：ulimit -n / limits.conf（No file）
   现象：too many open files
② 连接队列：net.core.somaxconn、tcp_max_syn_backlog
   现象：高并发下新连接被拒、SYN 丢弃
③ 端口复用：net.ipv4.tcp_tw_reuse（TIME_WAIT 堆积时）
```

**注意**：调参前先确认"瓶颈真的是这个"。`ss -s` 看 TIME_WAIT 数量，`cat /proc/sys/...` 看当前值；改完要持久化（`/etc/sysctl.d/99-xxx.conf`），否则重启失效。

数字口径：`ulimit -n` 默认通常 1024（root 可到更高上限，具体以系统 `ulimit -Hn` 为准）；systemd 起的服务单独读单元文件里的 `LimitNOFILE=`，只改 `/etc/security/limits.conf` 对它不生效。TIME_WAIT 在 TCP 关闭后保留约 60 秒（以 `tcp_fin_timeout` 与内核实现为准），`ss -s` 里 TIME-WAIT 上万才需要评估 `tcp_tw_reuse`；`somaxconn` 决定每连接监听队列大小，应用 backlog 不能超过内核队列。

真实场景：Nginx 报 `Too many open files`，`lsof -p <pid>` 看到 fd 卡在五千多，`ulimit -n` 是 1024；查 systemd 单元才发现漏写 `LimitNOFILE=`，补上后重载才生效。收口：先用 ss、/proc、lsof 证明瓶颈，再调对应参数，最后写到 limits.conf、systemd 单元或 sysctl.d 持久化。

**速记**：先证明瓶颈，再调参，最后持久化。

## 一台机器突然变慢，你的排查顺序

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">综合</span></p>

一句话原理：机器变慢的根因无非资源不够、被 IO/锁卡住、被下游拖住三类；排查顺序是先看整体资源水位，再找占用进程，再看 IO、连接和内核报错，最后往外依赖走，避免一上来扎进某个进程的代码。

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

判断口径：`vmstat` 的 `wa` 高表示 CPU 在等 IO，`b` 列持续大于 0 是阻塞进程；`iostat -x` 的 `await` 是单次 IO 等待时间，`%util` 接近 100% 说明磁盘忙；`ss -s` 汇总各类连接状态，两类暴涨要分开看。

取舍场景：一台应用机卡顿，`vmstat` 发现 wa 很高而 CPU 不忙，`iostat` 定位到某块盘 await 上千，顺着找到慢查询打满磁盘；本地指标全正常再查下游接口与 DNS。**收口金句**：先分清是资源不够、被卡住还是被下游拖住，再往下钻一层。

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：本地资源指标都正常但业务就是慢，下一步往哪查？</b>转向外部依赖（数据库、缓存、下游接口）与网络路径，看下游接口延迟、连接堆积与 DNS 解析耗时；用分段计时区分是建连慢、首包慢还是下游处理慢。</li>
<li><b>追问二：慢是间歇性的、几分钟就恢复，怎么抓到现场？</b>一次性 top、iostat 可能错过峰值，需要按秒级周期连续采样并留历史（如 vmstat 1、iostat 1 持续记录），盯监控曲线定位发作时间窗，再对照该时点的变更、定时任务与日志。</li>
</ul>
</div>

**速记**：load → vmstat → top → iostat → ss → dmesg。

## crontab 不执行怎么查

<p class="q-tags"><span class="q-tag">实操</span></p>

一句话原理：cron 环境很精简，PATH、工作目录、环境变量都和登录 shell 不同，脚本在手动登录时能跑、进 cron 就失败，多半是环境差异而不是脚本逻辑坏；按环境、权限、目录、日志、语法五条逐项排。

按五条查，几乎能覆盖全部情况：

```
① 环境变量：cron 的 PATH 极简，脚本里要用绝对路径或自己设 PATH
② 权限与属主：crontab -u 谁，脚本属主是否可执行
③ 工作目录：cron 启动目录是家目录，脚本里要 cd 到目标目录
④ 日志：/var/log/cron 或 journalctl -u crond 看有没有执行记录
⑤ 语法：分钟/小时/日/月/周，别把 */5 和 5 搞混
```

**加分点**：把输出重定向到日志（`>> /var/log/task.log 2>&1`），否则出错静默无感。命令上先看 `crontab -l` 确认条目和用户，再 `journalctl -u crond`（或查 `/var/log/cron`）看调度器到底有没有触发这条任务；手动用脚本里的绝对路径执行一遍，复现报错。

语法口径：定时字段依次是分、时、日、月、周，`*/5` 表示每 5 分钟，单独写 `5` 表示第 5 分钟；日和周同时非 `*` 时是或的关系，容易误配。脚本开头先 `#!/bin/bash`，内部命令写绝对路径，开头 `cd` 到工作目录，需要的环境变量显式 `export`。另外先确认 `crond` 服务本身处于运行状态，服务没起来所有条目都不会触发。

真实场景：一个备份脚本手动跑没问题，cron 每天却没出文件；查 cron 日志有触发记录，脚本报命令找不到，根因是 cron 的 PATH 里没有业务工具路径，改成绝对路径并在脚本内 `export PATH` 后恢复。收口：路径、权限、目录、日志、语法五条过一遍，再用输出重定向把错误留下来。

**速记**：路径、权限、目录、日志、语法。
