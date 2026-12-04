---
title: 定时任务：cron 与 systemd timer 怎么选
description: cron 表达式与环境坑、用户任务和系统任务目录差异、并发互斥，systemd 计时器补跑错峰与两类选型判据。
date: 2024-09-30
tags: [Linux,自动化,排障]
---

### 起因：半夜任务没跑，先分清该选 cron 还是 systemd timer

凌晨被叫起来查任务，第一步不是看脚本，而是判断调度器：简单周期、单机脚本 cron 就够用；要依赖顺序、统一日志、错峰或错过补跑，就上 systemd timer。调度器选错，后面补环境变量、补补跑、补错峰都被动。本文对比两类调度的表达式、配置位置、并发处理与能力边界，最后给出选型判据；日志轮转与幂等另由专题展开。

### cron 五段表达式与环境变量缺失

cron 表达式由五段组成：分钟、小时、日期、月份、星期。`0 2 * * *` 是每天两点，`*/5 * * * *` 每五分钟，`0 2 * * 1-5` 工作日两点，每周日写 0 或 7。cron 的执行环境很精简，PATH 通常只有 `/usr/bin:/bin`，脚本里用到的 `/usr/local/bin` 命令找不到；工作目录是用户 home，相对路径会写错位置；默认输出还会发到本地邮件堆积。

```bash
#!/usr/bin/env bash
PATH=/usr/local/bin:/usr/bin:/bin
set -euo pipefail
```

```cron
PATH=/usr/local/bin:/usr/bin:/bin
SHELL=/bin/bash
0 2 * * * /opt/backup/run.sh >> /var/log/backup.log 2>&1
```

脚本内显式设置 PATH、使用绝对路径、把输出重定向到日志文件，或用 `MAILTO=""` 关闭邮件。"手动能跑、cron 不跑"基本都是环境变量、路径或权限问题，用 `env -i` 模拟最小环境复现。

### crontab -e 与 /etc/cron.d 的差异

`crontab -e` 编辑当前用户的定时任务，条目归属于该用户，适合个人与少量任务；`/etc/cron.d` 下放独立文件，每行同样是五段表达式加用户字段，适合系统级部署，随配置管理下发，便于多台机器统一维护。两者都由 cron 守护进程读取，区别在归属与分发方式：用户 crontab 不进系统配置目录，cron.d 文件可以纳入版本管理与批量推送。

```text
# /etc/cron.d/backup
PATH=/usr/local/bin:/usr/bin:/bin
0 2 * * * ops /opt/backup/run.sh >> /var/log/backup.log 2>&1
```

cron.d 文件必须带执行用户字段，文件名不能含点号，语法错误时条目不被加载。系统级任务优先放 cron.d 并纳入配置管理；临时调试用 `crontab -e`，定稿后再沉淀到文件。查询时 `crontab -l` 看用户条目，`/etc/cron.d` 与 `/etc/cron.*` 目录看系统条目，再确认 cron 服务是否运行。

### 重叠执行与 flock

定时任务上一次还没跑完，下一次触发又起来，会并发操作同一批数据，造成文件争抢与重复处理。cron 本身不防并发，需要用 `flock` 加文件锁：拿不到锁就跳过本次，不排队堆积。`flock -n` 是非阻塞模式，锁被占用时立即退出；锁文件放在稳定路径，避免重复创建。

```cron
*/5 * * * * flock -n /var/lock/backup.lock /opt/backup/run.sh
```

systemd 同一名 unit 默认不会重复启动，天然避免并发；oneshot 服务仍要在脚本内考虑重入。任务开始与结束写日志标记，便于判断是卡住还是根本没触发。长周期任务还要评估单次执行时长是否小于调度间隔，否则靠锁只能跳过而不是排队。

### systemd timer：OnCalendar、Persistent、RandomizedDelaySec

systemd timer 由配对的 `.timer` 与 `.service` 组成：timer 定义触发时间，service 定义执行内容。`OnCalendar` 写日历时间，支持 daily、weekly、`*-*-* 02:30:00`、`Mon-Fri 09:00` 等写法；`Persistent=true` 在机器关机错过执行后，开机补跑一次；`RandomizedDelaySec` 给触发时间加随机延迟，把多台机器同时跑任务的峰值摊平。

```ini
# /etc/systemd/system/backup.timer
[Unit]
Description=Daily backup

[Timer]
OnCalendar=*-*-* 02:30:00
RandomizedDelaySec=600
Persistent=true

[Install]
WantedBy=timers.target
```

```ini
# /etc/systemd/system/backup.service
[Service]
Type=oneshot
User=ops
WorkingDirectory=/opt/backup
ExecStart=/opt/backup/run.sh
StandardOutput=journal
StandardError=journal
```

日志走 journalctl 统一收集，service 可配 After/Requires 依赖、CPUQuota 与 MemoryMax 资源限制。`systemctl list-timers` 显示下次与上次触发时间，`systemd-analyze calendar` 可预览表达式对应时刻。

### 选型判据：依赖顺序、日志、错过补跑

| 需求形态 | 选择 | 关键差异 |
| --- | --- | --- |
| 单机周期脚本，跑完即走，无需补跑 | cron | 配置简单，需自设 PATH 与日志 |
| 错过执行后要开机补跑 | systemd timer | 靠 Persistent 补跑，cron 直接跳过 |
| 多台机器同时备份，要错开峰值 | systemd timer | RandomizedDelaySec 随机延迟摊平 |
| 任务要挂依赖、限资源、日志进 journal | systemd timer | 有依赖关系、资源配额与统一日志 |
| 简单命令或用户个人周期 | cron | 上手快，分发与能力边界有限 |

需要依赖顺序编排、资源约束、统一日志检索或错过补跑时，选 systemd timer；只是一条简单周期命令，cron 足够。排查时先看任务是否被加载，再看调度日志，最后手动模拟最小环境跑脚本；产出不对再查工作目录、时区、并发、磁盘与权限。

cron 不加载交互式 shell 的 profile，别名、环境变量与当前目录都不会自动带进来；脚本内部自包含 PATH、目录与配置路径，不依赖登录环境。输出重定向到日志文件并按天归档，否则本地邮件堆积或日志无处可查。时间表达式注意月份与星期的搭配语义，周日取值 0 或 7 都可识别。

timer 排查用 list-timers 看下次与上次触发，status 看 unit 状态，journalctl 查 service 输出；OnCalendar 用 systemd-analyze calendar 预览时刻。oneshot 服务退出码非零会记为失败，可在 service 里配置重启或通知策略。多机错峰时，随机延迟范围按备份窗口与存储承受能力设定，既摊平峰值又不超出业务允许的执行时段。

两种调度可以并存：系统级服务与补跑任务用 timer，零散用户周期用 cron；混合使用时分别登记在对应配置目录，排查时先确认任务归属哪一类调度器。

### 本章要点

- cron 五段表达式定时触发，但环境精简，必须显式设 PATH、用绝对路径并重定向输出。
- 用户任务用 crontab -e，系统级任务放 cron.d 并纳入配置管理，注意用户字段与文件名约束。
- cron 用 flock -n 防重叠，systemd 同 unit 默认不并发，长任务要评估执行时长与间隔。
- timer 的 OnCalendar 定义时刻，Persistent 负责补跑，RandomizedDelaySec 负责错峰，日志进 journal。
- 按依赖、日志、补跑与资源约束选型；排查从是否加载、日志、手动模拟环境依次推进。
