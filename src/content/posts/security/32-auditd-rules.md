---
title: auditd 规则怎么写：从盯住一个文件到追一条命令
description: 从盯文件到追命令，讲 auditd 规则写法、事件检索与报表，以及规则持久化、缓冲性能和日志留存。
date: 2023-04-30
tags: [安全, 审计, Linux, 合规]
---

### 起因：想核对 /etc/passwd 被谁改过，系统里什么都没留下

一次例行复核，需要确认某个时段 `/etc/passwd`、`/etc/shadow` 是否被改动过。机器上 auditd 装着，但规则文件是空的，日志里只有登录记录，文件何时被写、由哪个进程写、谁执行的命令，全都对不上。站内已有日志取证篇讲怎么从既有日志判断事件，这一篇不重复取证流程，只讲审计侧的前置动作：规则怎么写，才能在需要的时候留下可查的记录。

auditd 的记录分两层：一层是对文件、目录、属性的 watch 规则，另一层是对系统调用的 syscall 规则。前者回答"哪个文件被动过"，后者回答"执行了什么命令、哪个用户起的进程"。两类规则用同一个 key 归组，事后按 key 检索。

### 盯住文件：watch 规则与权限位

最基础的规则是对一个路径挂 watch，指定要记录的访问类型，再给一个便于检索的 key：

```bash
# 盯住账号文件的写与属性变更，key 便于事后检索
auditctl -w /etc/passwd -p wa -k passwd_write
auditctl -w /etc/shadow -p wa -k shadow_write
auditctl -w /etc/sudoers -p wa -k sudoers_write
```

`-p` 后面跟权限位：`r` 读、`w` 写、`x` 执行、`a` 属性变更（属主、权限、ACL 这类改动）。账号文件只需要 `wa`，读操作量太大，全记下来会把缓冲塞满。`-k` 给规则打标签，同一组文件用同一个 key，检索时不用记路径。

目录也可以挂 watch，auditd 会递归记录目录下的新建、删除与改名；对 `/etc` 这种大目录要谨慎，事件量会明显上升。规则先在测试机上跑一段时间，用 `ausearch` 看事件密度，再决定要不要扩到目录级。

### 追命令执行：syscall 规则与用户过滤

要知道"谁在这台机器上执行了命令"，追的是 `execve` 系统调用——程序被拉起的那一刻。在 x86_64 机器上需要同时匹配 64 位与 32 位接口：

```bash
# 记录命令执行，按架构分开写，key 归组
auditctl -a always,exit -F arch=b64 -S execve -k exec
auditctl -a always,exit -F arch=b32 -S execve -k exec

# 只记录 uid 1000 及以上的普通用户，排除系统账号噪音
auditctl -a always,exit -F arch=b64 -S execve -F uid>=1000 -k exec_user
```

`-F` 是过滤条件，`uid>=1000` 只收普通用户的事件，排除大量服务账号产生的固定噪声；也可以用 `auid`（登录会话相关的用户 ID）来追"同一次登录里起的进程链"。`always,exit` 表示在系统调用退出时记录。规则写多了先评估事件量，`execve` 全量记录在高并发机器上开销不低，通常只在需要追溯的时段或特定主机上开启。

### 查事件与出报表

规则生效后，检索按 key 走。`ausearch` 按标签过滤，`-i` 把数字 UID、GID、进程号相关的编码翻译成名字，读起来直观：

```bash
# 取 passwd_write 这一组的最近事件，ID 翻译成可读名
ausearch -k passwd_write -i

# 限定时间范围，配合日期与起止时间过滤
ausearch -k exec_user -i -ts 04/30/2023 08:00:00 -te 04/30/2023 18:00:00
```

`aureport` 把记录汇总成报表，`-x` 出可执行程序的汇总，看一段时间内被拉起过哪些命令；`-l` 出登录相关汇总。报表用来做周期性核对，而不是只在出事后翻单条记录：

```bash
aureport -x --summary
aureport -l -i
```

每写完一条规则，先手动触发一次对应的动作（改一个受盯文件、以普通用户跑一条命令），再用上面的命令确认事件能被检索到。规则挂了但没记到东西，比没挂更危险——它给人"已经在审计"的错觉。

### 规则持久化、缓冲与留存

`auditctl` 直接加的规则在重启后丢失。持久化做法是把规则写到 `/etc/audit/rules.d/` 下的 `.rules` 文件，由 `augenrules` 汇编成正式规则集：

```bash
# /etc/audit/rules.d/90-security.rules
-w /etc/passwd -p wa -k passwd_write
-w /etc/shadow -p wa -k shadow_write
-a always,exit -F arch=b64 -S execve -F uid>=1000 -k exec_user
```

```bash
# 汇编并加载 rules.d 下的全部规则
augenrules --load
```

规则量与缓冲要匹配。`-b` 限定待决审计记录的缓冲条数，`--backlog_wait_time` 决定缓冲满时的等待时长；规则过多、事件爆发时缓冲被打满，记录就可能丢失或阻塞。缓冲与等待值以 `auditctl -s` 输出和本机 `auditd.conf` 口径为准，不要照抄别的机器数字。

留存与轮转在 `auditd.conf` 里定：`max_log_file` 控制单个日志大小（MB），`num_logs` 控制保留份数，`max_log_file_action = rotate` 轮转；留存周期按合规要求定，到期的日志归档到独立存储，而不是留在被审机器本地。怎么验证生效：改完规则后 `auditctl -l` 能列出规则，触发动作后 `ausearch -k` 能查到记录，重启机器后规则仍在。

### 判断表：规则写到什么粒度合适

| 要追的目标 | 规则写法 | 别这么用 |
| --- | --- | --- |
| 账号、sudoers 等关键文件被写 | watch + `-p wa`，按文件挂 | 挂整目录还带上读权限 |
| 普通用户执行了什么命令 | execve 规则 + `uid>=1000` 过滤 | 全量记所有账号的 execve 不做过滤 |
| 一次登录会话内的进程链 | 按 auid 归组检索 | 只按 pid 追，进程回收后对不上 |
| 周期性合规核对 | aureport 出汇总报表 | 只在出事时手动翻单条记录 |
| 高并发业务机 | 先在测试机评估事件密度 | 一次性把目录级 watch 全配上 |
| 规则长期生效 | 写 rules.d 并 augenrules 加载 | 只在命令行 auditctl 临时加 |

### 本章要点

- 关键文件用 watch 规则盯写与属性变更，`-p wa` 足够，读操作单独评估，避免事件量失控
- 追命令执行靠 `execve` syscall 规则，用 `uid`、`auid` 过滤系统账号噪音，64 位与 32 位接口分开写
- 事后按 key 用 `ausearch -k ... -i` 检索，`aureport -x`、`-l` 出周期汇总，规则上线前先触发一次验证能记到
- 持久化放 `/etc/audit/rules.d/*.rules`，用 `augenrules --load` 汇编加载，命令行临时规则重启即丢
- 缓冲 `-b` 与 `--backlog_wait_time` 要跟规则量匹配，留存周期由 `auditd.conf` 的轮转参数定，归档到独立存储
