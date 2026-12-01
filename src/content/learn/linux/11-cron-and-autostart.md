---
title: 第 11 章 · 定时任务与开机自启：让事情自己发生
module: 熟练篇
summary: 写稳 cron 条目，避开环境、目录、转义、重叠坑，掌握 timer 与开机自启。
minutes: 40
---

## 一、先弄懂它是什么

把定时任务想成办公室里的闹钟：到点闹钟响，值班人员按流程把该做的事做掉。cron 就是系统里这个闹钟，到点拉起你指定的命令或脚本；开机自启则是机器一启动，事先约定好的服务自己站起来，不用人登录去敲启动命令。

一句话定义：cron 按固定时间表周期性执行命令，systemd timer 是 systemd 提供的、带日志和结果状态的同类机制。边界：cron 本身不保证任务跑完，也不会补跑关机期间错过的任务；依赖别的服务先就绪时，要靠 unit 的顺序声明，而不是 `sleep` 凑时间。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| cron | 系统自带的定时任务守护进程，按时间表执行条目 |
| crontab | 某个用户名下的任务清单，用 `crontab -e` 编辑、`crontab -l` 查看 |
| 时间字段 | 一条 cron 条目前五列：分、时、日、月、周 |
| 锁（flock） | 用一个锁文件防止上一轮没跑完、下一轮又启动 |
| systemd timer | systemd 管理的定时器，配套一个 oneshot 服务执行真正的任务 |
| OnCalendar | timer 的触发时间表写法，如 `*:0/5` 表示每 5 min |
| Persistent | 关机错过的触发，开机后补跑一次的开关 |

## 二、动手：从第一条 cron 写到 timer 与自启

**Step 1｜确认前提：脚本在手动环境下能跑**

为什么：定时任务出问题，八成不是时间表写错，而是脚本在精简环境里跑不动；先手动跑通，再交给 cron。

```bash
mkdir -p /opt/app && cd /opt/app
printf '#!/bin/bash\ndate >> /var/log/app-job.log\n' > job.sh
chmod +x job.sh && ./job.sh
# 预期：日志出现一行日期；手跑不通先修脚本，别急着配 cron
```

**Step 2｜写第一条 cron 条目，先跑通一次**

为什么：先用最简单的条目验证 cron 服务本身正常，再往上叠可靠性要素。

```bash
crontab -e
*/5 * * * * cd /opt/app && ./job.sh >> /var/log/app-job.log 2>&1
# 预期：每 5 min 执行一次；crontab -l 能列出这条
```

前五列依次是分、时、日、月、周；`*/5` 在分位表示每 5 min 一轮。等一轮观察日志，确认文件确实在追加。

**Step 3｜补齐可靠要素：环境、目录、重定向、防重叠**

为什么：cron 的环境比登录 Shell 干净得多，命令找不到、目录不对、输出丢失、任务重叠，都会以悄悄失败的形式出现。

```bash
crontab -e
# 文件头部先固定环境，条目里显式进目录、加锁、留日志
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
MAILTO=""
*/5 * * * * cd /opt/app && flock -n /var/lock/app.lock ./job.sh >> /var/log/app-job.log 2>&1
```

`flock -n` 拿不到锁就跳过这一轮，防止任务堆积；条目里的 `cd` 必须显式写，不要假设工作目录就是脚本所在目录。

**Step 4｜改用 systemd timer：有日志、有结果、能补跑**

为什么：关键任务用 timer 更稳——它执行在标准服务里，结果写进 journal，能查 `Result=success`，关机错过还能补跑。

```ini
# /etc/systemd/system/app-job.service
[Unit]
Description=App job
[Service]
Type=oneshot
User=app
WorkingDirectory=/opt/app
ExecStart=/opt/app/job.sh
TimeoutStartSec=30min

# /etc/systemd/system/app-job.timer
[Unit]
Description=Run app job every 5 min
[Timer]
OnCalendar=*:0/5
Persistent=true
RandomizedDelaySec=30
[Install]
WantedBy=timers.target
```

```bash
systemctl daemon-reload
systemctl enable --now app-job.timer
# 预期：timer 已 active；systemctl list-timers --all 能看到下次触发时间
systemd-analyze calendar "*:0/5"
# 预期：打印最近几次触发时刻，核对 OnCalendar 有没有写错
journalctl -u app-job.service -n 50
# 预期：看到执行记录与结果状态；没有记录说明 service 没被 timer 拉起
```

**Step 5｜配置并验证开机自启**

为什么："以为配了"和"重启后真的起来了"之间，差一次重启验证；自启顺序不能靠 `sleep` 等。

```bash
systemctl enable nginx
# 预期：创建自启符号链接；systemctl is-enabled nginx 返回 enabled
systemctl is-enabled nginx
```

常见三种自启方式：一是 systemd service 的 `enable`（首选，可查可管）；二是 cron 的 `@reboot` 条目；三是 `rc.local` 或云平台的 user-data。服务之间有依赖时，在 unit 的 `[Unit]` 段写 `After=` 与 `Wants=`，例如 `After=network-online.target postgresql.service`，不要用 `sleep 30` 等数据库。

**Step 6｜故意体验一次"cron 里跑不动"**

为什么：把最常见的环境差异亲眼复现一次，下次看到命令找不到，能立刻定位到 PATH。

```bash
crontab -e
# 临时加一条：不加 PATH，直接用登录环境才有的命令
* * * * * mycmd >> /var/log/app-job.log 2>&1
# 预期：日志里出现 command not found；对照 Step 3 补上 PATH 后恢复
```

## 三、判据表

这张表左边是真实现象，中间是最可能的原因，右边是先查的命令或检查点。

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 脚本手动能跑，cron 里失败 | cron 的 `PATH` 精简，找不到命令；工作目录也不对 | 条目头部补 `PATH=`，命令用绝对路径，条目里先 `cd` |
| 任务跑过但没有任何记录 | 标准输出与错误没重定向，结果发往邮件后被丢弃 | 条目末尾加 `>> 日志 2>&1`，再 `crontab -l` 核对 |
| 日期格式化结果异常 | cron 中 `%` 会被当作换行，未转义 | 把格式串里的 `%` 写成 `\%`，如 `\%Y-\%m-\%d` |
| 同一时刻出现多轮记录 | 上一轮没跑完，下一轮又启动，任务重叠 | 条目加 `flock -n 锁文件`；必要时拉长触发间隔 |
| timer 没按预期时间触发 | `OnCalendar` 写法写错 | `systemd-analyze calendar "时间表"` 打印下次触发时刻核对 |
| 重启后服务没有自动起来 | 没 `enable`，或 service 缺 `[Install]` 段 | `systemctl is-enabled 服务名`；检查 unit 的 `WantedBy=` |
| 服务启动时依赖还没就绪 | 用 `sleep` 等外部服务，机器慢一点就崩 | unit 里写 `After=`/`Wants=`，去掉脚本里的 sleep |
| timer 任务状态查不到结果 | 服务名与 timer 名混淆，看错了 unit | `journalctl -u 服务名`；`systemctl list-timers --all` 对照 |

## 四、五个坑

1. **忽略 cron 的精简环境**：登录 Shell 里有的 PATH、别名、变量，cron 里大多不存在。脚本里直接敲命令名就可能 `command not found`。后果是手动环境一切正常，进了 cron 就静默失败；正确做法是头部写死 `PATH`，命令尽量用绝对路径。
2. **假设工作目录就是脚本所在目录**：cron 默认从当前用户的家目录开始，脚本里用相对路径读配置、写文件，会读写到错误位置。后果是日志、文件散落到家目录，排查时找不到。条目开头显式 `cd 目录`，脚本内部也用绝对路径。
3. **忘了转义 `%`**：在 crontab 里 `%` 是特殊字符，会被解析成换行，日期格式串因此被截断。后果是命令报语法错或生成畸形文件名；凡是格式串里的 `%`，一律写成 `\%`。
4. **不给输出留去处**：标准输出和错误不重定向时，cron 会尝试发邮件，邮件服务没配就直接丢弃。后果是任务失败后无日志、无告警，只能靠业务现象倒推；条目必须带 `>> 日志 2>&1`，关键任务再接监控或告警。
5. **放任任务重叠执行**：上一轮备份还没结束，下一轮又被拉起，两个进程抢同一份数据、同一个文件。后果是文件写坏、锁冲突、磁盘被重复占用。用 `flock -n` 拿不到锁就跳过本轮，并按任务耗时设定合理间隔。

## 五、检查清单

```text
[ ] 能读懂 cron 前五列（分、时、日、月、周），会写 */5 这类间隔写法
[ ] 条目头部固定了 SHELL 与 PATH，命令能用绝对路径跑起来
[ ] 每条任务都显式 cd 到工作目录，输出与错误重定向到日志文件
[ ] 长耗时任务用 flock -n 加了锁，不会一轮叠一轮
[ ] 关键任务已改用 systemd timer，能用 list-timers 和 journalctl 查结果
[ ] 开机自启用 systemctl enable 配置过，is-enabled 返回 enabled
[ ] 服务依赖用 After=/Wants= 声明，脚本里没有用 sleep 等外部服务
[ ] 重启机器验证过自启服务真正 active，而不只是以为配好了
```
