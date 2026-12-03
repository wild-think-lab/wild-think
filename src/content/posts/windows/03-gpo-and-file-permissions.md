---
title: 组策略与文件共享权限：企业里最容易扯皮的两件事
description: 组策略下发目录权限的链条：报告核对作用域，icacls 复核继承与拒绝，共享与 NTFS 取最严，刷新失效真因。
date: 2022-09-08
tags: [Windows,域控,权限,NFS]
---

### 起因：手工给共享盘加了一轮权限，投诉反而变多

周一财务反映：共享盘 `\\FS01\share\财务` 新来的三个实习生只能读不能存，离职两周的老员工居然还能打开。管理员手工又加了一轮权限，当天下午别的部门也投诉。根子在于权限一直手工散点维护：账号、部门组各改各的，说不清哪条策略下发过，也说不清最终 ACL 是继承来的还是手动塞进去的。复盘把下发、验证、叠加、失效四条链路走了一遍：先看策略链，再看目录 ACL，最后才是共享层。

### 下发链条：从 GPMC 编辑到客户端落地

一条目录权限要真正落到终端与服务器，中间要经过四段，任何一段断了，表现都是"权限不对"：

1. **编辑**：在 GPMC 里新建或复用 GPO。原生安全路径是 `计算机配置 > Windows 设置 > 安全设置 > 文件系统`，把目标目录加进去并配置 ACE；偏好项路径是 `计算机配置 > 首选项 > Windows 设置 > 文件夹 / 文件`，由客户端扩展（CSE）在后台刷新时写入。
2. **链接与作用域**：GPO 链接到站点、域或 OU；作用域再受安全筛选（哪些组/用户/计算机可读这条 GPO）与 WMI 筛选（按系统版本、硬件型号过滤）双重约束。
3. **复制到 SYSVOL**：GPO 内容先存到域控的 SYSVOL 共享，路径形如 `\\CORP\SYSVOL\CORP\Policies\{GPO-GUID}`；偏好项的模板是里面的 `Folders.xml`、`Files.xml` 这类 XML 文件。多台域控之间要靠 AD 复制与 SYSVOL 复制同步，新 GPO 在另一台域控上还没同步完时，客户端读到的可能是旧版本。
4. **客户端落地**：终端以计算机身份（计算机配置）或用户身份（用户配置）拉取策略，默认 90 分钟后台刷新一次，测试时用 `gpupdate /force` 立即触发；安全设置类策略在刷新时由客户端扩展把 ACE 写到目标目录。

链条上最容易被忽略的是第 3 段：在 GPMC 里改完只是写进了当前域控的 SYSVOL，复制没完成时，不同终端连到不同域控会拿到不同的策略版本。

### 验证一：gpresult 与 XML 报告看策略有没有应用到这台机器

"策略没生效"不能靠猜，第一个入口是本机结果集。`gpresult /r` 给摘要，`gpresult /h` 生成带冲突说明的 HTML 报告；要拿到结构化数据做批量核对，用 PowerShell 的 `Get-GPOReport` 导出 XML。

```powershell
# 本机立即刷新，再看计算机范围与用户范围分别应用了哪些策略
gpupdate /force
gpresult /r /scope:computer
gpresult /r /scope:user

# 生成 HTML 报告，/f 覆盖已存在的同名文件
gpresult /h C:\Reports\gpo-finance.html /f

# 在域控上导出某条 GPO 的 XML 报告，供离线比对作用域与设置项
Get-GPOReport -Name "FS-Share-Acl" -ReportType Xml -Path C:\Reports\fs-share-acl.xml
```

读 XML 报告时盯三处：`GPO` 的链接位置（是否链到目标 OU）、`SecurityFiltering`（安全筛选里有没有目标组）、`WmiFilter`（筛选条件是否把目标机器排除掉）。报告里某条策略标记为"已被拒绝"时，会写明拒绝来源——是更高优先级的策略覆盖，还是筛选条件没命中，这比在 GPMC 里反复点开看要快得多。

再补一条命令核对 GPO 在 SYSVOL 里的实际目录与版本号，判断复制是否到位：

```powershell
# 取 GPO 的 GUID 与文件系统路径，对比各域控上的版本号
Get-GPO -Name "FS-Share-Acl" | Select-Object DisplayName, Id, GpcFileSysPath, ComputerVersion, UserVersion
```

`ComputerVersion` / `UserVersion` 是策略版本计数，编辑一次递增一次；如果两台域控上同一 GPO 的版本号不一致，说明 SYSVOL 复制还没完成，客户端拿到旧策略是正常现象。

### 验证二：icacls 复核 ACL，继承标记与显式拒绝

策略声称下发了，最终还要回到目录上看真实 ACE。`icacls` 输出每一条 ACE，带 `(I)` 标记的是从父目录继承来的，不带标记的是在本目录显式写入的；拒绝项会明确标 `:(DENY)`。

```powershell
# 查看共享目录的完整 ACL，含继承标志与身份解析
icacls \\FS01\share\财务
icacls C:\Shares\Finance

# 输出示例（节选）：
# CORP\GG-Finance-RW:(I)(OI)(CI)(M)
# CORP\GG-Finance-R:(R)
# CORP\zzangsan:(DENY)(X)
```

判读要点：

- `(OI)`（对象继承）与 `(CI)`（容器继承）决定 ACE 是否下沉到子文件与子文件夹；只挂在"此文件夹"上的 ACE，新建的子目录不会自动拿到权限。
- 继承被阻断时，子目录的 ACE 里不会出现父目录那条组权限；在高级安全设置里能看到"禁用继承"，保留还是转换为显式 ACE 要想清楚。
- **显式拒绝优先于任何允许**：哪怕组里给了修改，只要账号或其所属组有一条显式 DENY，最终就是拒绝。排查"明明在组里却打不开"时，先逐条找 DENY，再看允许。
- 用真实账号验证，不要拿管理员账号测：管理员对大多数目录有隐式完全控制，测出来永远是通的，掩盖了真实问题。

```powershell
# 用普通域账号模拟网络访问，而不是当前管理员会话
runas /user:CORP\zhangsan cmd
net use Z: \\FS01\share
dir Z:\财务
```

### 共享权限与 NTFS 权限叠加：实际权限取交集

通过网络访问 `\\FS01\share\财务` 时要过两道闸门，本地登录只过 NTFS 那一道：

- **共享权限（Share）**：只约束经过网络访问的会话，在共享层面授予读取、更改或完全控制。
- **NTFS 权限（Security）**：对本地登录与网络访问都生效，是目录 ACL 的主体。

最终网络访问权限 = 共享权限与 NTFS 权限中**两者都允许的交集**（取更严格的一侧），而不是合并取并集。因此"共享给了完全控制还是打不开"，九成是 NTFS 那一层没过；反过来，NTFS 给了完全控制、共享只挂了读取，网络上照样只能读。

核对命令把两层并排看：

```powershell
# 共享层：共享名、路径与共享权限
Get-SmbShare -Name share | Select-Object Name, Path, Description
Get-SmbShareAccess -Name share

# NTFS 层：目录安全描述符
(Get-Acl \\FS01\share\财务).Access | Format-Table IdentityReference, FileSystemRights, AccessControlType, IsInherited
```

设计上的惯例是共享层尽量放宽（给 Authenticated Users 读取或更改），把精细的读写控制全部交给 NTFS 组；共享层只做粗粒度限制，避免两层各配一套、互相打架。

### gpupdate /force 后不生效的三个真实原因

刷新完策略、目录 ACL 依旧没变，按出现频率排，先查这三类：

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 目标机器完全没读到这条 GPO | 安全筛选漏了目标组，或 WMI 筛选把机器排除 | `gpresult /h` 报告里该 GPO 的筛选命中状态 |
| GPO 在别的终端生效，这台不生效 | SYSVOL 复制未完成，本机连的域控还是旧版本 | 对比各域控上 GPO 的 `ComputerVersion` |
| 权限写进了目录但账号还是打不开 | 显式拒绝 ACE 压住了允许，或继承被阻断 | `icacls` 找 `(DENY)` 与 `(I)` 缺失项 |
| 计算机配置改了却像没发生 | 设置放错到用户配置分支，或反之 | `gpresult /r /scope:computer` 与 `/scope:user` 分开看 |
| 偏好项目录权限没写进去 | 客户端扩展（CSE）被禁用，或目标路径不存在 | 事件查看器里组策略客户端扩展的报错事件 |

补充两个边界条件：计算机配置在开机与计算机策略刷新时生效，用户配置在登录与用户策略刷新时生效；把目录权限写进用户配置分支，用计算机身份的服务账号怎么刷新都不会拿到。偏好项还有"应用一次"（Apply once）这类勾选项，勾选后注销重登不再重复写入，后续在 GPMC 里改了设置，老机器也不会自动跟随。

### 落地权限设计：AGDLP 与目录骨架

权限按组给、不按人给，是长期不扯皮的前提。标准链路是 AGDLP：账号（Account）加入全局组（Global Group），全局组加入域本地组（Domain Local Group），权限直接授予域本地组；人员进出只动全局组成员关系，目录 ACE 永远不用改。

目录骨架按部门分层，每层挂一个读写组与一个只读组：顶层部门目录挂 `GG-Finance-RW` 与 `GG-Finance-R`，子目录按需继承；归档、对外交换这类特殊子目录单独建组，不继承顶层的写权限。新员工入职走"加部门全局组"，离职走"移出全局组"，不需要碰文件服务器上的任何 ACE。

### 本章要点

- 先看策略链再看目录 ACL：用 `gpresult /h` 或 `Get-GPOReport -ReportType Xml` 确认 GPO 链接、安全筛选与 WMI 筛选是否命中目标。
- 用 `icacls` 复核真实 ACE：`(I)` 是继承、`(OI)(CI)` 控制是否下沉，不带继承标记的是显式写入。
- 显式拒绝压过一切允许，排查"在组里却打不开"先找 `(DENY)` 条目。
- 网络最终权限取共享权限与 NTFS 权限的交集，共享层放宽、精细控制放 NTFS。
- 刷新不生效依次查安全筛选、WMI 筛选、SYSVOL 复制版本号，以及计算机/用户配置分支是否放错。
- 权限按 AGDLP 组驱动授予，人员变动只改组，不改目录 ACE。
