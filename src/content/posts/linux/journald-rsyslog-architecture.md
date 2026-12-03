---
title: Linux 日志体系：journald 与 rsyslog 到底谁在写日志
description: Linux 日志体系：两套日志组件的存储与字段筛选、规则分工、重复产生原因、持久化轮转与向前端转发写法。
date: 2026-05-30
tags: [Linux,日志,排障]
---

### 起因：同一个服务的报错，journal 里查得到，/var/log 下却找不到

Linux 服务器排查服务启动失败，先去 `/var/log` 翻 syslog、message，报错一条没有；换 `journalctl` 按服务名筛选，看到启动阶段错误。团队有人以为日志只存一处，两套组件分工与数据流没理清，排障靠碰运气。systemd 体系里 journald 先接收入口日志，rsyslog 再把落地或转发部分写传统文件、外发平台；理清链路，才知道日志去哪查、为什么两边都有、为什么某边缺失。

### journald 存储与 journalctl 字段筛选

journald 是 systemd 提供的日志收集入口，服务进程写标准输出、标准错误或 syslog 调用，都先汇入 journal。默认日志可能只在内存或有限持久化目录里，字段比传统纯文本更结构化：服务单元、优先级、进程 ID、可执行路径、时间戳都成为可筛选字段。排障时不要整本翻历史，按字段缩小范围，先定位服务单元与时间窗口，再看优先级与具体消息。

```bash
# 按服务单元查看最近日志
journalctl -u nginx.service --since "1 hour ago"

# 按优先级筛选，只看 warning 及以上
journalctl -u nginx.service -p warning

# 组合字段：单元 + 进程可执行路径，查看最近启动前后
journalctl _SYSTEMD_UNIT=nginx.service _COMM=nginx -n 200

# 查看当前 journal 占用与持久化位置
journalctl --disk-usage
ls -ld /var/log/journal
```

字段筛选常用 `_SYSTEMD_UNIT`（所属单元）、`PRIORITY`（优先级 0–7）、`_PID`、`_COMM`、`_EXE`。优先级从 emerg、alert、crit、err、warning、notice、info、debug 依次降低，`-p warning` 会包含 warning 及以上。时间窗口用 `--since`、`--until` 限定；服务反复重启时加 `--follow` 跟踪实时输出。字段值要和实际单元名对齐，取不到结果先确认服务是否由 systemd 管理，以及日志是否已被轮转清理。

### rsyslog 的 selector 规则

rsyslog 负责把日志从 journal 或传统 syslog 接口接出，按规则写入文件、转发远端或交给其他组件。规则文件由 selector（设施.优先级）和动作组成，左侧匹配来源与级别，右侧决定去向。理解 selector 语法是看懂 `/etc/rsyslog.conf` 与自定义配置的前提，也是判断"某类日志为什么落地或没落地"的依据。

```conf
# /etc/rsyslog.conf 片段：selector 为 设施.级别，冒号后是动作
# 所有 info 及以上写入系统日志
*.info;mail.none;authpriv.none;cron.none                /var/log/messages

# authpriv 级别日志单独落地
authpriv.*                                              /var/log/secure

# 往远端 UDP 转发，双冒号表示 TCP，单冒号表示 UDP
*.* @@logserver.example:514
```

selector 里设施表示日志来源，如 kern、mail、authpriv、cron、daemon、user；级别可以是具体优先级或 `none` 排除某类。多条规则按顺序匹配，命中后仍可能继续向下游传递，取决于动作与模板配置。修改 rsyslog 配置后要重载生效，并检查配置语法；转发类规则还要核对远端端口、协议与网络可达性。

### 两者为什么会重复

同一条日志在 journal 和 `/var/log` 文件里都能看到，并不是重复采集出错，而是架构分工：journald 先在本地结构化保存一份，rsyslog 再从 journal 读取（或接收 syslog 发送）后落地传统文件。于是日志同时存在两处，字段结构不同：journal 带结构化字段，纯文本文件只有拼接后的一行。排障时按需要选入口：要按字段、单元、时间精确筛选用 journal；要查看历史文件归档、给传统脚本处理用落地文件。

```bash
# 查看 rsyslog 是否从 journal 读取输入（模块配置）
grep -E 'imjournal|imudp|imtcp' /etc/rsyslog.conf /etc/rsyslog.d/*.conf

# 对比同一服务在两处的记录时间
journalctl -u sshd.service -n 5
tail -n 20 /var/log/secure
```

重复带来的代价是两份存储占用与一致性维护：journal 轮转后文件侧可能还留着旧记录，反之亦然。如果团队已经统一把日志外发平台，本地是否保留纯文本文件、保留多久，要按存储成本与合规要求定，不要让两套存储无限增长。某些发行版默认 journal 仅临时存储，重启后历史丢失，这也是为什么关键日志必须有落地文件或远端转发兜底。

### 持久化与轮转

journald 默认可能只把日志放在易失位置，需要创建持久化目录并设置参数，重启后历史才不丢。journal 大小由 `SystemMaxUse` 等参数限制，超限时自动轮转清理；rsyslog 落地文件常配合 logrotate 按天或按大小切割、压缩、删除。两套轮转策略要分别核对，避免一边保留充足、一边早被清掉，导致排障时记录不全。

```bash
# 持久化目录存在性与归属
ls -ld /var/log/journal
# 配置文件中限制 journal 最大占用
grep -E 'SystemMaxUse|MaxRetentionSec' /etc/systemd/journald.conf

# 查看纯文本日志的轮转规则
cat /etc/logrotate.d/syslog
```

规划保留周期时区分三类日志：排障需要的近期记录、合规要求长期留存的安全与审计日志、量大价值低的调试日志。持久化开启后要确认目录权限与属主正确，否则 journald 写不进去；轮转阈值结合磁盘容量与日志增速估算，磁盘紧张时优先调低调试级别，而不是无限制滚动删除关键记录。

### 向前端转发的写法

日志平台落地通常由 rsyslog 把本地日志转发到中央收集端，再由收集端进检索系统。转发要选协议、加队列、保证可靠性：UDP 简单但丢包，TCP 适合对丢失敏感的场景；远端不可达时本地队列缓冲，避免日志直接丢弃。转发规则可以按设施、级别或来源拆分通道，不同环境指向不同收集端。

```conf
# rsyslog 转发到中央日志收集端（TCP），附带本地缓冲队列
*.* action(type="omfwd" target="logserver.example" port="514" protocol="tcp"
           queue.type="linkedList" queue.maxDiskSpace="1g" action.resumeRetryCount="-1")
```

转发后要在收集端核对日志是否到达、时间戳与来源主机是否正确，防止本地写成功但外发失败却无人知晓。安全敏感场景转发可走 TLS 加密并校验证书；日志里的敏感字段应在出口前做脱敏。转发配置变更后重载 rsyslog，并观察队列积压与远端接收量，判断链路是否健康。

| 环节 | 常用命令或配置 | 排障关注点 |
| --- | --- | --- |
| 入口收集 | journalctl -u / -p 字段筛选 | 单元名、时间窗口、优先级 |
| 规则匹配 | 设施.级别 selector | 规则顺序、排除项、命中去向 |
| 本地落地 | /var/log 文件与轮转规则 | 保留周期、切割与压缩 |
| 远端转发 | omfwd 的 TCP/UDP 目标与缓冲队列 | 丢包、积压、加密与脱敏 |
| 存储回收 | SystemMaxUse、轮转配置 | 磁盘占用、重启后是否丢记录 |

理清数据流后，排障顺序就是：先在 journal 按字段定位事件，再到落地文件核对上下文，必要时去远端平台按来源主机检索；两套记录不一致时，以结构化 journal 的时间与字段为准，再比对文件是否被轮转或转发遗漏。

### 本章要点

- journald 是 systemd 日志入口，按 `_SYSTEMD_UNIT`、`PRIORITY`、`_PID` 等字段精确筛选，先定时间窗口与服务单元
- rsyslog 用"设施.级别"selector 匹配日志，动作决定落地文件或远端转发，规则按顺序匹配
- 同一日志两边都存在是架构分工：journal 存结构化本地副本，rsyslog 再落地纯文本，并非重复采集出错
- 持久化目录、SystemMaxUse 与 logrotate 分别控制两套保留周期，排障记录、合规日志、调试日志要分级规划
- 转发按协议选可靠性，远端不可达时本地队列缓冲，转发后核对收集端是否到达并检查积压
- 排障先 journal 定位事件，再文件核对上下文，远端平台按来源检索；记录不一致时先查轮转与转发遗漏
