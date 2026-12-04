---
title: 第 11 章 · 定时任务与开机自启：让事情自己发生
module: 熟练篇
summary: 写稳 cron 条目，避开环境、目录、转义、重叠坑，掌握 timer 与开机自启。
minutes: 40
---

## 一、先弄懂它是什么

把定时任务想成办公室里的闹钟：到点闹钟响，值班人员按流程把该做的事做掉。cron 就是系统里这个闹钟，到点拉起你指定的命令或脚本；开机自启则是机器一启动，事先约定好的服务自己站起来，不用人登录去敲启动命令。cron 按固定时间表周期性执行命令，systemd timer 是 systemd 提供的、带日志和结果状态的同类机制。cron 本身不保证任务跑完，也不会补跑关机期间错过的任务；依赖别的服务先就绪时，要靠 unit 的顺序声明，而不是 sleep 凑时间。

### cron 条目与时间字段

cron 是系统自带的定时任务守护进程，按时间表执行条目。crontab 是某个用户名下的任务清单，用 crontab -e 编辑、crontab -l 查看。时间字段是一条 cron 条目前五列：分、时、日、月、周。*/5 在分位表示每 5 分钟一轮。先用最简单的条目验证 cron 服务本身正常，再往上叠可靠性要素。

### cron 的精简环境

cron 的环境比登录 Shell 干净得多，命令找不到、目录不对、输出丢失、任务重叠，都会以悄悄失败的形式出现。登录 Shell 里有的 PATH、别名、变量，cron 里大多不存在。脚本里直接敲命令名就可能 command not found。头部写死 PATH，命令尽量用绝对路径。

### 工作目录与重定向

cron 默认从当前用户的家目录开始，脚本里用相对路径读配置、写文件，会读写到错误位置。条目开头显式 cd 目录，脚本内部也用绝对路径。标准输出和错误不重定向时，cron 会尝试发邮件，邮件服务没配就直接丢弃；条目必须带日志重定向，关键任务再接监控或告警。

### 防重叠与转义

锁 flock 用一个锁文件防止上一轮没跑完、下一轮又启动。flock -n 拿不到锁就跳过这一轮，防止任务堆积。crontab 里 % 是特殊字符，会被解析成换行，日期格式串因此被截断；格式串里的 % 一律写成 \%。

### systemd timer 与补跑

systemd timer 是 systemd 管理的定时器，配套一个 oneshot 服务执行真正的任务。OnCalendar 是 timer 的触发时间表写法，如 *:0/5 表示每 5 分钟。Persistent 是关机错过的触发，开机后补跑一次的开关。关键任务用 timer 更稳：执行在标准服务里，结果写进 journal，能查 Result=success，关机错过还能补跑。

### 开机自启与依赖顺序

常见三种自启方式：一是 systemd service 的 enable，首选可查可管；二是 cron 的 @reboot 条目；三是 rc.local 或云平台 user-data。服务之间有依赖时，在 unit 的 [Unit] 段写 After= 与 Wants=，不要用 sleep 等数据库。以为配了和重启后真的起来了之间，差一次重启验证。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| cron | 系统定时任务守护进程，按时间表执行条目 |
| crontab | 用户名下任务清单，-e 编辑 -l 查看 |
| 时间字段 | 分、时、日、月、前五列 |
| 锁 flock | 锁文件防止上轮未完下轮又启动 |
| systemd timer | systemd 定时器，配 oneshot 服务执行任务 |
| OnCalendar | timer 触发时间表写法 |
| Persistent | 关机错过触发开机后补跑的开关 |
| @reboot | cron 开机执行一次的特殊条目 |

合格定时任务与静默失败的差别在环境固定、目录明确、重定向留痕、防重叠、timer 可观测：

- 合格：头部固定 SHELL 与 PATH，命令绝对路径，显式 cd，输出错误进日志，flock 防重叠，关键任务用 timer 查 journal，自启靠 enable 加 After 声明并重启验证。
- 不合格：忽略精简环境 command not found，假设工作目录在脚本旁，忘转义 %，输出不留去处放任失败，任务重叠抢同一数据，用 sleep 等外部服务。

**底线：cron 环境精简，头部写死 PATH 与绝对路径；条目显式 cd 并把输出错误重定向到日志；% 在格式串里转义；长耗时任务 flock -n 防重叠；关键任务用 systemd timer 看 journal 结果；自启用 enable 加 After/Wants 声明，不靠 sleep 凑顺序；重启验证服务真正 active。**

## 二、动手：从第一条 cron 写到 timer 与自启

1. 确认脚本在手动环境能跑：

```bash
mkdir -p /opt/app && cd /opt/app
printf '#!/bin/bash\ndate >> /var/log/app-job.log\n' > job.sh
chmod +x job.sh && ./job.sh
# 预期：日志出现一行日期；手跑不通先修脚本，别急着配 cron
```

2. 写第一条 cron 条目跑通一次：

```bash
crontab -e
*/5 * * * * cd /opt/app && ./job.sh >> /var/log/app-job.log 2>&1
# 预期：每 5 分钟执行一次；crontab -l 能列出这条
```

3. 补齐环境、目录、重定向、防重叠：

```bash
crontab -e
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
MAILTO=""
*/5 * * * * cd /opt/app && flock -n /var/lock/app.lock ./job.sh >> /var/log/app-job.log 2>&1
```

4. 改用 systemd timer：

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
systemctl list-timers --all
systemd-analyze calendar "*:0/5"
journalctl -u app-job.service -n 50
# 预期：timer active 并显示下次触发；calendar 打印最近时刻；journal 看到执行记录与结果
```

5. 配置并验证开机自启：

```bash
systemctl enable nginx
systemctl is-enabled nginx
# 预期：创建自启符号链接；is-enabled 返回 enabled
```

6. 复现一次 cron 环境差异：

```bash
# 临时加一条不加 PATH、用登录环境才有的命令
* * * * * mycmd >> /var/log/app-job.log 2>&1
# 预期：日志出现 command not found；补上 PATH 后恢复
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 脚本手动能跑，cron 里失败 | cron PATH 精简找不到命令，工作目录也不对 | 条目头部补 PATH，命令用绝对路径，条目里先 cd |
| 任务跑过但没有任何记录 | 输出与错误没重定向，结果发邮件后被丢弃 | 条目末尾加重定向，再 crontab -l 核对 |
| 日期格式化结果异常 | cron 中 % 被当作换行未转义 | 格式串里的 % 写成 \% |
| 同一时刻出现多轮记录 | 上一轮没跑完下一轮又启动，任务重叠 | 条目加 flock -n 锁文件，必要时拉长间隔 |
| timer 没按预期时间触发 | OnCalendar 写法写错 | systemd-analyze calendar 打印下次触发时刻核对 |
| 重启后服务没自动起来 | 没 enable，或 service 缺 Install 段 | is-enabled 服务名，检查 unit 的 WantedBy |
| 服务启动时依赖还没就绪 | 用 sleep 等外部服务，机器慢一点就崩 | unit 写 After/Wants，去掉脚本里的 sleep |
| timer 任务状态查不到结果 | 服务名与 timer 名混淆看错 unit | journalctl 看服务名，list-timers 对照 |

## 四、五个坑

1. **忽略 cron 的精简环境**
   现象：手动环境正常，进 cron 就 command not found 静默失败。
   原因：登录 Shell 的 PATH、别名、变量 cron 里大多不存在。
   怎么避免：头部写死 PATH，命令尽量用绝对路径。

2. **假设工作目录就是脚本所在目录**
   现象：日志文件散落到家目录，排查时找不到。
   原因：cron 默认从家目录开始，相对路径读写到错误位置。
   怎么避免：条目开头显式 cd 目录，脚本内部也用绝对路径。

3. **忘了转义 %**
   现象：命令报语法错或生成畸形文件名。
   原因：crontab 里 % 被解析成换行，日期格式串被截断。
   怎么避免：格式串里的 % 一律写成 \%。

4. **不给输出留去处**
   现象：任务失败后无日志无告警，只能靠业务现象倒推。
   原因：输出错误未重定向，邮件服务没配就丢弃。
   怎么避免：条目带日志重定向，关键任务再接监控或告警。

5. **放任任务重叠执行**
   现象：两个进程抢同一份数据同一个文件，文件写坏锁冲突。
   原因：上一轮备份没结束，下一轮又被拉起。
   怎么避免：flock -n 拿不到锁跳过本轮，按任务耗时设定合理间隔。

## 五、检查清单

```
[ ] 能读懂 cron 前五列分时分日月周，会写 */5 间隔写法
[ ] 条目头部固定 SHELL 与 PATH，命令能用绝对路径跑起来
[ ] 每条任务显式 cd 工作目录，输出与错误重定向到日志文件
[ ] 长耗时任务用 flock -n 加锁，不会一轮叠一轮
[ ] 关键任务改用 systemd timer，能用 list-timers 和 journalctl 查结果
[ ] 开机自启用 systemctl enable 配置过，is-enabled 返回 enabled
[ ] 服务依赖用 After/Wants 声明，脚本里没有用 sleep 等外部服务
[ ] 重启机器验证过自启服务真正 active，不只是以为配好了
[ ] 知道 cron 不补跑关机期间错过的任务，需补跑用 Persistent
[ ] 日期格式串里的 % 已转义，不会被解析成换行
```
