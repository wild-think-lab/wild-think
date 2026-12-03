---
title: Windows Server：企业里躲不开的那一半
description: 本地账户组、服务状态、日志筛选、远程会话、防火墙规则与计划任务命令，附 Linux Windows 运维对照。
date: 2022-02-15
tags: [Windows,架构,入门,域控]
---

### 起因：巡检清单一半是 Linux，文件服务器却卡在用得上 Windows 的地方

接手运维第一个月，巡检清单一半是 Linux：看进程、翻日志、查服务都熟。直到文件服务器上用户反馈共享目录打不开，远程过去发现是磁盘满了，而他连怎么看本地用户和组、怎么筛系统日志报错都要边查文档边敲。公司内网跑着域控、文件服务器、财务 ERP，这些商业软件绑在 Windows 生态上，Linux 经验只能覆盖一半。这篇讲日常运维真正会用到的对象与命令，域加入、组策略与共享权限另文展开。

### 本地用户与组：先分清本机账户和域账户

Windows 上的身份分两层：本机账户存在这台机器的本地 SAM 里，域账户由域控统一管理。本篇只讲本机这一层。查看本地用户与启用状态用 `Get-LocalUser`，查看某个本地组成员用 `Get-LocalGroupMember`：

```powershell
Get-LocalUser | Select-Object Name, Enabled, LastLogon
Name           Enabled LastLogon
----           ------- ---------
Administrator  True    2026/12/03 9:12:30
svc-backup     True    2026/12/02 22:40:11
Guest          False
```

```powershell
Get-LocalGroupMember -Group Administrators
Name             ObjectClass
----             -----------
DESKTOP-IRH\Administrator  User
DESKTOP-IRH\svc-admin      User
```

判断一个账户是不是本机管理员，看它是否在 `Administrators` 本地组里，而不是只看用户名。服务账号应单独建、只给所需权限，不要直接加入管理员组；禁用的账户（如 Guest）仍会留在列表里，`Enabled` 为 `False`。新建用户、改密码这类操作走 `New-LocalUser`、`Set-LocalUser`，参数与过期策略以本机 PowerShell 版本为准。

### 服务管理：Get-Service 与 sc 的分工

Windows 服务对应 Linux 的 systemd unit。`Get-Service` 负责枚举与状态查询，`sc.exe` 负责配置启动类型与控制启停，两者配合使用：

```powershell
Get-Service | Where-Object Status -eq 'Running' |
  Select-Object Name, DisplayName, Status
Name        DisplayName                          Status
----        -----------                         ------
W32Time     Windows Time                        Running
LanmanServer Server                                  Running
WinRM       Windows Remote Management            Running
```

```
sc.exe query W32Time
SERVICE_NAME: W32Time
        STATE              : 4  RUNNING
        (STOPPABLE, PAUSABLE, ACCEPTS_SHUTDOWN)
```

查服务为什么没起来，先看启动类型与依赖：`Get-Service W32Time | Select-Object StartType, ServicesDependedOn`。服务崩溃后自动重启的配置在服务恢复选项里，对应 `sc.exe failure <服务名>`；和 Linux 不同，Windows 服务默认失败不一定自动拉起，要显式配置恢复动作。服务名（Name）与显示名（DisplayName）不是一回事，脚本里一律用 Name，别拿中文显示名去匹配。

### 事件日志：用 Get-WinEvent 按级别和时间过滤

Windows 的日志在事件查看器里，底层是 evtx 文件。老命令 `Get-EventLog` 仍能用，但新脚本统一用 `Get-WinEvent`，它支持哈希表过滤，不必把整本日志读出来再筛：

```powershell
Get-WinEvent -FilterHashtable @{
  LogName   = 'System'
  Level     = 1,2,3          # 1 严重 2 错误 3 警告
  StartTime = (Get-Date).AddHours(-24)
} | Select-Object TimeCreated, Id, ProviderName, Message -First 10
```

输出字段里 `Id` 是事件编号，`ProviderName` 是报错来源。排障时按 Id 锁定已知问题，按 ProviderName 判断是哪个组件报的；Message 里常有首次失败的原因与建议动作。常用日志名：`System` 记系统与服务，`Application` 记应用程序，`Security` 记登录与权限变更。过滤条件不要写成先 `Get-WinEvent -LogName System` 全量拉到本地再 Where，日志量大时这条命令会很慢，条件要下推到 `FilterHashtable` 里。

### 远程管理：WinRM 与 Enter-PSSession

图形化远程桌面适合一次性看界面，日常批量运维走 WinRM 的 PowerShell 远程会话。先确认目标机 WinRM 服务在跑、防火墙放通，再进入会话：

```powershell
# 本机确认 WinRM 服务状态
Get-Service WinRM | Select-Object Name, Status
Name  Status
----  ------
WinRM Running

# 进入目标机交互会话
Enter-PSSession -ComputerName FS01 -Credential (Get-Credential)
[FS01]: PS C:\> hostname
FS01
```

会话前缀变成 `[FS01]:` 即已在远程机上执行命令。不需要交互、只要跑一条命令时用 `Invoke-Command`，可以一次传给多台机器并行执行：

```powershell
Invoke-Command -ComputerName FS01,FS02 -ScriptBlock {
  Get-PSDrive C | Select-Object Used, Free
}
```

远程会话失败先查三处：WinRM 服务是否 Running、5985/5986 端口是否放通、目标机是否在信任的主机范围内。跨机传文件、复制目录不在 `Enter-PSSession` 范围内，需要走 `Copy-Item -ToSession` 或共享目录，不要在会话里手动粘贴大段内容。

### 防火墙规则与计划任务

防火墙不要整个关掉当解决方案。新增入站规则用 `New-NetFirewallRule`，按端口、协议、方向与配置文件限定范围：

```powershell
New-NetFirewallRule -Name "WinRM-HTTPS" -DisplayName "WinRM over HTTPS" `
  -Direction Inbound -Protocol TCP -LocalPort 5986 -Action Allow -Profile Domain
```

`-Profile Domain` 表示只在域网络配置文件下生效，换到公用网络时这条规则不自动放开。已有规则用 `Get-NetFirewallRule` 按 Name 或 DisplayName 查，改规则用 `Set-NetFirewallRule`，删除用 `Remove-NetFirewallRule`。

计划任务对应 Linux 的 crontab，注册与查询用 `Get-ScheduledTask`：

```powershell
Get-ScheduledTask | Where-Object TaskName -like '*Backup*' |
  Select-Object TaskName, State, TaskPath
```

任务的触发器（几点跑、多久一次）与执行动作（跑哪个脚本）分开放在触发器和操作两层。排障时先看 State 是 Ready 还是 Disabled，再读任务最近一次运行结果；任务跑失败常见原因是执行账号没有脚本目录权限，或计划任务用的凭据已过期。

### 同一件事，Linux 与 Windows 两边怎么做

| 运维动作 | Linux 命令 | Windows PowerShell cmdlet |
| --- | --- | --- |
| 查看运行中的服务 | systemctl list-units --type=service | Get-Service \| Where-Object Status -eq Running |
| 筛出最近报错日志 | journalctl -p err --since yesterday | Get-WinEvent -FilterHashtable 按 Level 与时间 |
| 远程登录执行命令 | ssh user@host | Enter-PSSession / Invoke-Command |
| 开放防火墙端口 | ufw allow 443/tcp | New-NetFirewallRule -Direction Inbound |
| 查看定时任务 | crontab -l | Get-ScheduledTask |
| 列出本地账户 | cat /etc/passwd | Get-LocalUser |

两边心智差异最大的一点：Linux 的配置多在文本文件里，改完 reload 即生效；Windows 的状态分散在注册表、服务配置、防火墙规则与任务计划里，命令查到的才是当前真实状态，界面里点过什么不一定落进配置。习惯用 Linux 思路硬套 Windows，最容易浪费时间在"文件改了为什么没生效"上。

### 本章要点

- 本机账户在本地 SAM，域账户由域控管理；判断管理员身份看是否在 Administrators 组，不看用户名
- Get-Service 查状态，sc.exe 配启动类型与恢复动作；脚本里用服务 Name 而不是中文显示名
- 事件日志用 Get-WinEvent 加 FilterHashtable 下推过滤，按 Id 与 ProviderName 锁定报错来源
- 批量运维走 WinRM：Enter-PSSession 交互，Invoke-Command 并行多机；失败先查服务、端口与信任主机
- 防火墙按端口与配置文件加规则，不要整体关闭；计划任务查 State 与最近运行结果，凭据过期是常见失败原因
- 两边对照着学：Windows 状态分散在服务、规则、任务里，命令查到的才是当前生效配置
