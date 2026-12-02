---
title: logrotate 实战：按大小切、压缩与 copytruncate 的坑
description: 讲清 logrotate 的切割、压缩与 copytruncate 取舍，附干跑验证和日志不轮转的排查思路。
date: 2022-02-18
tags: [日志切割, 轮转配置, 运维, 排错]
---

### 起因：/var/log 一天涨到 40G，按周切根本没机会跑

一台业务机接进来时，/var/log 下某个服务的日志已经涨到 40 多 G，磁盘只剩几百 M。翻配置发现规则写的是 weekly，日志每天以几个 G 的速度长，周一切割之前磁盘早就满了。这类问题先判断两件事：日志增长速度和切割频率是否匹配，以及这条规则到底有没有被真正执行过。logrotate 本身只是一个被 cron 或 systemd timer 周期性拉起的脚本，它不常驻；规则配错、状态文件记录异常，都会表现为“配置在那里，日志却从来不切”。这一篇只讲日志切割本身：参数怎么选、怎么验证规则生效、copytruncate 什么时候会咬你。

### 切割策略：按时间还是按大小

/etc/logrotate.d 下一个规则文件管一类日志，常用参数先逐个对上号：

```ini
/var/log/app/app.log {
    daily
    size 500M
    maxsize 200M
    rotate 7
    compress
    delaycompress
    missingok
    notifempty
    copytruncate
}
```

- daily 表示按天为周期；同类还有 weekly、monthly。周期决定的是“什么时候有资格切”，不是“一到点就切”。
- size 500M 是只有日志超过这个大小才切；maxsize 200M 是到了周期点但日志没超 maxsize 也不切，两个条件配合用。按大小切的场景，size 比 daily 更硬。
- rotate 7 表示保留 7 份历史，更早的被删掉；日志按大小切得很快时，这个份数决定了回溯窗口。
- compress 对轮转出来的旧日志 gzip 压缩；delaycompress 把压缩推迟一轮，避免刚切下来、服务还可能在写的文件立刻被压。
- missingok 日志文件不存在时跳过，不报错；notifempty 日志是空的就不切。

判断依据：增长快的业务日志优先 size/maxsize，周期短；慢速日志用 weekly 加 rotate 就够。怎么验证生效：改完规则先跑干跑，看 dry-run 输出里这条规则命中了哪个文件、准备切几份。

### 干跑、强制触发与 state 文件

怀疑规则没生效时，不要直接动生产日志，先干跑：

```bash
# 干跑，不真正写文件，输出每一步判定
logrotate -d /etc/logrotate.d/app.conf

# 强制立即轮转一次，用于上线后验证或紧急清理
logrotate -f /etc/logrotate.d/app.conf
```

-d 会打印状态判定：文件大小、上次轮转时间、是否空文件、命中哪个片段。-f 跳过周期判断，立刻切一轮，注意它会真实产生压缩和旧文件。

daily 规则“不生效”最常见的原因在状态文件 /var/lib/logrotate/logrotate.status。它记录每个日志上次轮转的时间；如果记录的时间比实际执行时间还新，本轮就会被判定为“周期没到”而跳过。排查时先看这个文件里对应行的时间戳，必要时删掉该行让它重新判定，再用 -f 触发一次观察。另外还要确认 logrotate 本身的定时器在跑：cron 目录 /etc/cron.daily 里有没有对应脚本，或 systemd timer logrotate.timer 是否 active。怎么验证生效：干跑输出里出现轮转计划，-f 之后原日志被截断、目录下出现 app.log.1（或压缩包），状态文件时间被刷新。

### copytruncate 的代价：丢日志与 inode 变化

普通轮转做法是把 app.log 改名为 app.log.1，再让服务重新打开一个新的 app.log；这要求服务在收到信号后重新打开日志文件。有些程序不会重开文件，配置里就会换成 copytruncate：先把当前内容复制一份成历史，再把原文件截断回零。

这个做法有两个实打实的代价：复制期间新写进来的日志可能落在截断之前或之后，边界上丢一段；复制要读完整份大日志，短时间内占 IO 和 CPU。更隐蔽的是 inode：copytruncate 截断后文件 inode 不变，但普通改名轮转后 inode 变了；如果监控或采集脚本按 inode 跟踪文件，两种方式切换时采集点会错位。

```ini
# 不推荐：能让程序重开日志时，不要用 copytruncate
/var/log/app/app.log {
    daily
    rotate 7
    copytruncate
    compress
}
```

判断表如下：

| 情形 | 推荐做法 | 别这么用 |
| --- | --- | --- |
| 程序支持 reload 并重开日志 | 改名轮转加 postrotate 发 HUP | 为省事直接上 copytruncate |
| 程序写死文件句柄、不响应信号 | copytruncate 保底，接受边界丢日志 | 指望它和普通轮转一样零丢失 |
| 单份日志已上 G | 先限流日志量或按大小切，再谈轮转 | 用 copytruncate 复制整份大文件 |
| 采集脚本按文件名跟踪 | 两种方式都先确认采集端能跟上 | 换 inode 方式后不复核采集 |

怎么验证生效：对比轮转前后日志首尾时间戳，确认没有大段缺口；观察轮转时段的 IO 与 CPU 曲线，copytruncate 会有明显尖峰。

### postrotate：信号发对位置

轮转完成后，如果服务不重开日志，需要在 postrotate 里通知它。Nginx、Apache 这类有 reload 命令的，发 HUP 或走自己的 reload 脚本；写成 kill -HUP 时要确保拿到的是主进程 PID，而不是 worker。

```ini
/var/log/nginx/access.log {
    daily
    rotate 14
    compress
    delaycompress
    missingok
    notifempty
    postrotate
        /usr/sbin/nginx -s reopen
    endscript
}
```

- postrotate 片段在每次轮转后执行；脚本路径要写绝对路径，logrotate 执行时 PATH 很窄。
- 用 PID 文件定位主进程，别 killall 到一组同名进程。
- reopen 或 reload 失败要在干跑输出里能看到报错，静默失败会表现为“新日志写到旧文件里”。

怎么验证生效：轮转后用 lsof 看主进程打开的日志句柄指向哪个文件，新句柄应指向新的 app.log；访问产生新请求时，新内容写进新文件而不是历史文件。

### 本章要点

- 切割频率要跟日志增长速度匹配，大增长用 size/maxsize 压过 daily，否则按周切撑不到下次
- 排查不生效先看 state 文件时间戳和 logrotate 定时器是否在跑，-d 干跑是第一步
- copytruncate 保底能用，但会丢边界日志、占 IO，且 inode 行为和普通轮转不同
- 能让程序重开日志就用改名轮转，postrotate 里发信号要定位主进程并用绝对路径
- 验证只看两件事：干跑计划是否命中、轮转后句柄是否指向新文件
