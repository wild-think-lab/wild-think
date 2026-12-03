---
title: at 与 batch：一次性延迟任务与低优先级批处理
description: 日历表达式与校验，持久化补跑，list-timers 判读，随机延迟错峰，与 cron 取舍对比。
date: 2026-03-15
tags: [工具,调度,自动化]
---

### 起因：关机错过的定时任务没有补跑

定时备份夜间执行，机器关机维护后任务被跳过；cron 不补跑错过周期，也难从一处查看下次触发与最近结果。于是评估 systemd timer：日历表达式精确描述时刻，开机补跑错过任务，list-timers 统一判读。本篇讲 OnCalendar 语法校验、补跑与防抖、状态判读、timer 与 service 配对，以及和 cron 取舍。cron 防护另文展开。

### OnCalendar 语法与 analyze calendar 校验

timer 用 `OnCalendar=` 定义日历触发，格式为 `星期 年-月-日 时:分:秒`，字段可用列表、区间与通配。常见写法：

```ini
# /etc/systemd/system/backup.timer
[Unit]
Description=每日备份定时器

[Timer]
OnCalendar=*-*-* 03:00:00
Persistent=true
RandomizedDelaySec=10min

[Install]
WantedBy=timers.target
```

表达式写好后用 `systemd-analyze calendar` 校验解析结果与下次触发时间，避免语法看着对、实际触发时刻算错：

```
$ systemd-analyze calendar '*-*-* 03:00:00'
  Original form: *-*-* 03:00:00
Normalized form: *-*-* 03:00:00
    Next elapse: ...
```

`OnCalendar` 按本地时区解析，跨时区部署要核对系统时区；分钟字段省略时默认 00，秒同理。多个 `OnCalendar` 行并列表示任一时刻命中即触发，不像 cron 那样挤在一行表达式里。校验输出的 Next elapse 是判断表达式是否符合预期的直接依据，而不是凭字面理解。特殊时刻（工作日、月末、每隔几小时）分别用对应语法表达，拿不准先在 analyze 里看解析结果。

### Persistent 补跑与 RandomizedDelaySec 防抖

`Persistent=true` 表示任务在停机期间错过后，开机恢复时补跑一次；不开启则错过的周期直接跳过。补跑适合幂等的备份、清理类任务，非幂等任务补跑前要确认重复执行不会造成副作用。

`RandomizedDelaySec=` 在设定时刻基础上叠加随机延迟，避免多台主机同一时刻一起触发打爆下游。延迟在给定范围内随机，范围大小按下游承受能力定；`OnCalendar` 仍是基准时刻，随机偏移只错峰。两个配置解决不同问题：Persistent 解决"错过没补"，随机延迟解决"同时扎堆"。补跑时机受 systemd 启动顺序影响，开机后不会立刻抢占所有资源；需要固定补跑窗口时再配合 service 的启动限制。除 `OnCalendar` 外还有 `OnBootSec`、`OnUnitActiveSec` 这类相对时间触发，分别表示开机后多久、距上次活动多久；周期任务用日历表达式，启动后一次性或相对间隔用相对时间表达式。多个触发条件并列时任一满足即触发，配置时区分绝对日历与相对间隔，避免两种语义混在一个 timer 里造成触发频次判断错误。

### systemctl list-timers 判读

`systemctl list-timers` 列出所有 timer 的下次触发、上次触发、剩余时间与对应 service，是统一查看调度状态的入口：

```
$ systemctl list-timers --all
NEXT                          LEFT        LAST                          PASSED  UNIT
Wed 2026-12-03 03:00:00 CST   11h left    Tue 2026-12-02 03:00:00 CST  23h ago  backup.timer
```

判读要点：NEXT 为空说明 timer 未激活或表达式算不出下次；LAST 与 PASSED 看任务最近是否真的跑过；UNIT 列对应到具体 service。`--all` 列出含未启用的 timer。timer 已 enable 但 service 状态异常时，要进到 service 单元看日志与退出码，timer 只负责到点拉起，不保证任务成功。下次触发时间与预期不符，回到 `analyze calendar` 核对表达式与时区。多 timer 并列时按 NEXT 排序观察错峰效果。

### timer 与 service 的配对写法

一个 timer 必须配一个同名 service：`backup.timer` 触发 `backup.service`。timer 定义调度，service 定义执行命令、用户、工作目录与环境：

```ini
# /etc/systemd/system/backup.service
[Unit]
Description=每日备份任务

[Service]
Type=oneshot
User=backup
WorkingDirectory=/srv/backup
ExecStart=/opt/backup.sh
```

`Type=oneshot` 表示执行一次即退出，适合周期任务；service 的标准输出与错误进 journald，用 `journalctl -u backup.service` 查日志。timer 与 service 同名是默认匹配规则，改名要在 timer 里用 `Unit=` 指定。安装时 `systemctl enable --now backup.timer` 启用定时器；改完 timer 或 service 都要 `daemon-reload` 生效。任务运行身份、环境变量在 service 单元声明，和 cron 依赖默认环境不同，显式写清更可控。service 还可把标准输出与错误指向日志文件，或直接交给 journald 收集；`User` 指定运行身份，避免任务默认以 root 运行。`Type=oneshot` 退出后状态为 succeeded，timer 下次到点再拉起，长期驻留进程不适合 oneshot。改完 timer 或 service 都要 daemon-reload，下次触发时间才按新表达式计算。

### 与 cron 的取舍

两类调度不是互相替代，按场景选择：

| 维度 | systemd timer | cron |
| --- | --- | --- |
| 状态查看 | list-timers 统一看上下次触发 | 分散在各 crontab 与 cron.d |
| 错过补跑 | Persistent 可补跑 | 关机错过通常不补 |
| 环境控制 | service 单元显式声明用户与环境 | 依赖 cron 极简环境 |
| 日志归集 | 进 journald 按 unit 查 | 靠 MAILTO 或自配日志 |
| 表达能力 | 日历表达式精确到秒 | 五字段周期直观 |
| 适用场景 | 已有 systemd 的主机、需补跑与归集 | 简单周期任务、轻量环境 |

已有 systemd 管理的主机、需要补跑、按 unit 归集日志与资源控制时用 timer；简单、跨平台或习惯 cron 生态的短周期任务可继续 cron。无论哪种，任务自身幂等、失败告警与清理逻辑不变；调度方式只决定何时拉起，不替代脚本健壮性。迁移时先在 timer 里复刻原 cron 表达式，用 analyze 与 list-timers 核对触发时刻，再下线旧 cron 条目。

### 本章要点

- OnCalendar 用 `星期 年-月-日 时:分:秒` 表达，写后用 systemd-analyze calendar 校验归一形式与下次触发
- Persistent=true 让停机错过的任务开机补跑，仅适用幂等任务；RandomizedDelaySec 随机错峰防同时打爆下游
- list-timers 看 NEXT/LAST/UNIT，NEXT 为空查激活与表达式，任务成败进对应 service 日志
- timer 与同名 service 配对，oneshot 类型，用户、目录、环境在 service 单元显式声明，改动后 daemon-reload
- 需补跑、日志归集与环境控制选 timer，简单周期任务可留 cron；迁移先核对触发时刻再下线旧条目
