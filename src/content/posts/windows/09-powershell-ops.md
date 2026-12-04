---
title: PowerShell 运维：比 Bash 更适合 Windows 的那一半
description: PowerShell 运维：对象管道与文本流差异，命令筛选聚合，远程批量执行，错误处理退出码，定时任务日志落盘。
date: 2024-05-13
tags: [Windows,Shell,自动化,运维]
---

### 起因：在 Windows 上照搬 Bash 思路，脚本越写越拧巴

管理 Windows 服务器时，习惯了 Bash 文本处理：命令输出一串字符，靠 grep、awk 切字段。换到 PowerShell 还按文本思路写，管道里全是字符串，取个属性要反复拆分，脆弱难维护。PowerShell 的根本不同是管道传对象，属性直接取用，配合 cmdlet 完成筛选、选择与聚合。这一篇讲对象管道与文本流差异、cmdlet 组合、WinRM 远程批量执行、错误处理的坑，以及定时任务与日志落盘。

### 对象管道 vs 文本管道

Bash 里一切是文本：命令输出一行行字符串，下游靠 grep 过滤、awk 按列切分，字段位置一变脚本就失效。PowerShell 的管道传递的是 .NET 对象，下游直接按属性名取值，不需要解析文本格式。

```powershell
# PowerShell：管道传对象，直接取 Id 属性
Get-Process nginx | Select-Object -ExpandProperty Id
```

这个差异决定了 PowerShell 基本不需要 awk：要哪个属性就取哪个属性，对象自带类型与结构化字段。对比 Bash 从 `ps aux` 输出里按空格切第二列，PowerShell 直接拿进程对象的 `Id` 属性，输出格式调整也不会影响取值。理解这一点后，写脚本优先想"这个对象有哪些属性"，而不是"这行文本怎么切"。

### 常用 cmdlet：筛选、选择与聚合

PowerShell 运维的主力是一组 `Get-*` 命令取对象，再用 `Where-Object` 筛选、`Select-Object` 选属性、`Measure-Object` 与 `Group-Object` 聚合。链式组合先取全集，再按条件过滤，最后投影需要的列。

```powershell
# 按条件筛选进程，选属性并按内存排序
Get-Process | Where-Object { $_.WorkingSet -gt 200MB } |
  Select-Object Name, Id, WorkingSet |
  Sort-Object WorkingSet -Descending
```

`Where-Object` 用脚本块对每个对象判断，`$_` 代表当前对象；`Select-Object` 挑列或展开单个属性；`Sort-Object` 排序；`Group-Object` 按字段分组计数；`Measure-Object` 求和求平均。处理日志时先按正则匹配筛出错误行，再抽取错误类型分组统计。cmdlet 命名遵循动词-名词约定，熟悉后能猜到同类命令的名字。属性名以对象实际成员为准，拿不准时先把对象输出看一遍成员。

### WinRM 远程批量执行

单机命令写好后，批量推到多台机器靠 WinRM。`Invoke-Command` 对一组计算机名并行执行脚本块，返回带来源主机标识的结果，适合批量查磁盘、服务状态、运行时长。前提是目标机启用了 PowerShell 远程，且当前账号有权限。

```powershell
$servers = 'srv01','srv02','srv03'
Invoke-Command -ComputerName $servers -ScriptBlock {
    [pscustomobject]@{
        Host   = $env:COMPUTERNAME
        DiskGB = [math]::Round((Get-PSDrive C).Free/1GB, 1)
        Svc    = (Get-Service W3SVC).Status
    }
} | Format-Table -AutoSize
```

远程脚本块里用 `$env:COMPUTERNAME` 区分结果来自哪台机器。域环境下当前凭据可直接复用；工作组或跨域需要配置 TrustedHosts 与认证。连通性先 `Test-WSMan` 确认，再跑批量命令。凭据用 `Get-Credential` 交互获取，必要时存入受控的凭据对象，不在脚本里写明文密码。远程执行的错误与超时按返回结果逐台判断，避免一台失败拖垮整批。

### 错误处理：终止错误与外部退出码

PowerShell 的错误分终止与非终止，默认遇到非终止错误继续往下走，脚本"看起来成功"却漏了操作。`$ErrorActionPreference` 控制全局行为，关键命令用 `-ErrorAction Stop` 把错误提升为终止，才能被 `try/catch` 捕获。

```powershell
$ErrorActionPreference = 'Stop'
try {
    Get-ChildItem C:\notexist -ErrorAction Stop
} catch {
    "failed: $($_.Exception.Message)"
}
```

`try/catch` 只抓终止错误，非终止错误不进入 catch，所以需要捕获的命令要显式加 Stop。外部可执行程序不走 PowerShell 错误机制，它的成败看 `$LASTEXITCODE`，跑完按退出码阈值判断，例如 robocopy 退出码达到一定数值才算失败。脚本开头统一设严格错误偏好，危险步骤单独覆盖动作偏好；异常信息带上命令与目标，便于定位是哪一步出错。

### 定时任务与日志落盘

Windows 上的周期运维用计划任务替代 cron。注册任务时定义执行动作、触发时间与运行主体，用 SYSTEM 账户运行可避免"用户没登录任务不跑"的问题。脚本输出落盘到固定目录，按日期或大小轮转，不在控制台临时窗口里留结果。

```powershell
$action  = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -File D:\scripts\healthcheck.ps1'
$trigger = New-ScheduledTaskTrigger -Daily -At 06:30
Register-ScheduledTask -TaskName 'DailyHealthCheck' -Action $action -Trigger $trigger
```

任务脚本把结果写成结构化对象再导出 CSV 或追加到日志文件，便于事后汇总。`-NoProfile` 启动避免加载用户配置拖慢任务。日志目录权限收紧，只允许运行主体写入。任务失败在任务计划程序历史与脚本日志两处核对，确认是脚本报错还是任务没被触发。周期任务先手动跑通脚本，再挂到计划任务上。

### 输出对象与排障习惯

脚本之间传递对象，只在最后一步格式化成给人看的表格或文本；用 `Write-Host` 塞出的字符串下游无法再处理。导出报告用 `Export-Csv` 写对象集合，保留结构化字段。

| 场景 | 推荐做法 | 避免做法 |
| --- | --- | --- |
| 脚本间传数据 | 输出对象，下游按属性取 | Write-Host 打印文本给下游接 |
| 筛选目标 | Where-Object 脚本块判断 | 转字符串后正则切列 |
| 批量远程 | Invoke-Command 带主机标识 | 逐台登录手敲命令 |
| 外部程序成败 | 查 $LASTEXITCODE | 指望 try/catch 抓外部退出码 |
| 周期执行 | 计划任务加日志落盘 | 依赖登录会话里的临时窗口 |

几个排障习惯：脚本开头开严格模式，未定义变量直接报错；路径用 `-LiteralPath` 防止通配符误伤；危险操作先用 `-WhatIf` 预演会执行什么；含中文的脚本文件按兼容编码保存，避免控制台乱码。

### 本章要点

- PowerShell 管道传对象，直接按属性取值，不需要像 Bash 那样用 awk 切文本列
- Get-* 取全集，Where-Object 筛选、Select-Object 选列、Sort 与 Group/Measure 聚合，按对象属性组合
- Invoke-Command 经 WinRM 批量远程执行，结果带主机标识；域环境复用凭据，先 Test-WSMan 确认连通
- 默认非终止错误会继续执行，关键命令加 Stop 进 try/catch；外部程序成败看 $LASTEXITCODE
- 计划任务用 SYSTEM 账户定时跑，结果落盘结构化日志并轮转；脚本间传对象，最后一步才格式化
- 严格模式、LiteralPath、WhatIf 预演与兼容编码是日常排障的基本习惯
