---
title: NAS、Samba 与 iSCSI：把存储接进内网
description: Samba 共享段校验与列共享命令，targetcli 建目标后端，iscsiadm 发现登录序列与常见排错。
date: 2022-06-21
tags: [存储,NFS,网络]
---

### 起因：共享盘权限对不上，块设备挂到数据库机又看不到盘

内网要给团队挂文件共享，Windows 提示权限不足，Linux 挂载后属主不符；另一路给数据库服务器挂网络存储，iSCSI 目标配好后客户端扫不到磁盘。两件事都卡在落地：共享段参数不规范、没过配置校验，目标端后端与目标没绑全，客户端发现登录缺一环。概念取舍另文讨论，本篇聚焦 Samba 与 iSCSI 的可执行配置、命令序列与排错。

### Samba 共享段与 testparm 校验

Samba 配置在 `/etc/samba/smb.conf`，全局段定工作组、安全模型，共享段定义路径、可访问用户与权限。一个最小共享段包含注释名、路径、可浏览与可写标志、合法用户：

```ini
# /etc/samba/smb.conf
[fileshare]
   comment = 团队文件共享
   path = /srv/samba/fileshare
   browseable = yes
   read only = no
   valid users = @team
   create mask = 0660
   directory mask = 0770
```

改完不要直接重启服务，先用 `testparm` 校验配置语法与加载结果：

```
$ testparm -s
# 输出全局参数与每个共享段；报错行号指向配置文件对应位置
```

`testparm` 只校验语法与参数能否解析，不校验文件系统权限。共享路径本身的属主、ACL 与 Samba 的 `valid users` 是两层判断：Samba 允许用户进入共享，底层目录还要给对应用户或组读写权限。`create mask` 与 `directory mask` 决定新建文件目录的权限位，和底层 umask 共同作用；Windows 客户端看到的权限还受 `force group` 等参数影响，跨平台权限对不上时要逐层核对。

### smbclient 列共享与可见性判断

配置生效后从客户端验证共享是否可见、账号能否访问。`smbclient -L` 列出目标主机提供的共享，加 `-U` 指定用户：

```
$ smbclient -L //10.0.0.20 -U alice
# 列出 Sharename 列表；能看到 fileshare 说明匿名或认证枚举正常
$ smbclient //10.0.0.20/fileshare -U alice
# 进入交互提示，ls、put、get 验证读写
```

排错判断分三层：`-L` 看不到共享，多为共享段 `browseable`、认证方式或网络不通；看得到但登录被拒，核对 `valid users`、密码与 PAM/域配置；能登录但读写报错，回到底层目录权限与磁盘空间。Linux 挂载用 `mount.cifs` 时指定版本、用户名与权限映射参数，Windows 侧用资源管理器或 `net use` 访问。访问走 445 端口，防火墙与安全组要放行；旧客户端协商方言问题在日志里能看到协议降级或拒绝记录。

### targetcli 建 target 与 backstore 完整序列

iSCSI 目标端用 `targetcli` 管理。落地顺序是：先建 backstore（实际存储后端，可以是块设备、文件或 LVM 卷），再建 target（iqn 目标名），把 backstore 映射到 target 的 LUN，最后绑定门户地址端口：

```
$ targetcli /backstores/block create disk1 /dev/vgdata/lv01
$ targetcli /iscsi create iqn.2026-06.local.lab:dbstorage
$ targetcli /iscsi/iqn.2026-06.local.lab:dbstorage/tpg1/luns create /backstores/block/disk1
$ targetcli /iscsi/iqn.2026-06.local.lab:dbstorage/tpg1/portals create 0.0.0.0 3260
$ targetcli saveconfig
```

顺序不能乱：没有 backstore 就建 LUN 映射会失败；target 下缺 tpg1（目标门户组）时无法对外提供服务。`saveconfig` 把配置写入持久化，重启后 target 配置不丢。后端块设备不要直接把正在使用的系统盘划给 iSCSI，避免数据重叠；多路径场景下后端盘的唯一性要在目标端和客户端两侧核对。LUN 编号从 0 开始规划，一个 target 可挂多个 LUN，分别对应不同 backstore。

### iscsiadm 发现、登录与多路径边界

客户端用 `iscsiadm` 发现目标、登录、查看会话。发现用静态发送发现指向目标门户，登录后节点信息写入本地数据库：

```
$ iscsiadm -m discovery -t st -p 10.0.0.20:3260
# 输出发现到的 iqn 列表
$ iscsiadm -m node -T iqn.2026-06.local.lab:dbstorage -p 10.0.0.20:3260 --login
$ iscsiadm -m session
# 查看已建立会话与状态
```

登录成功后系统出现新的 `/dev/sdX` 块设备，再分区、格式化、挂载。发现不到目标，先查目标端 portal 绑定地址、防火墙 3260 端口与 `targetcli` 配置；登录失败核对 ACL（initiator 名称是否被允许）、CHAP 认证与网络可达性。多路径接入时同一块存储从两条链路注册，客户端用多路径软件聚合设备，不要把两条链路当两块独立盘分别格式化，否则数据会写乱。开机自动登录在节点配置里设置 `node.startup = automatic`，否则重启后需手动登录。

### 两类落地的常见误配与排错

| 落地场景 | 对应协议 | 关键判断 |
| --- | --- | --- |
| 文件共享 | Samba | valid users 与底层目录权限两层核对 |
| 块存储 | iSCSI | 后端、LUN、portal 三层绑定完整 |
| 枚举可见 | smbclient -L | 看不到先查 browseable 与 445 连通 |
| 设备可见 | iscsiadm | 登录后核对会话与 /dev/sdX |

文件共享常见误配：共享路径权限与 Samba 用户脱节，`valid users` 写错组名，mask 过宽或过严导致新建文件不可用；跨平台换行与文件名编码问题在日志里表现为访问异常。排错先 `testparm` 过配置，再 `smbclient` 分层验证，最后看底层目录与磁盘。

Samba 用户可以映射系统本地用户或接入域，`valid users` 支持用户与组名；组名前加 `@` 表示取组内成员。客户端挂载 `mount.cifs` 时用 `uid`/`gid` 映射本地属主，`vers` 指定协商方言，旧客户端与新服务端方言不匹配会在握手阶段失败。共享目录的磁盘配额与文件数上限要按团队规模规划，满盘后写入失败和权限问题表现相近，排错时先看剩余空间。

块存储常见误配：backstore 与 LUN 没绑全、portal 只绑在回环地址、initiator ACL 没放行；客户端把多路径副本当成独立盘。目标端用 `targetcli` 查看 backstore、LUN、portal 三层是否完整，客户端用 `iscsiadm` 对照发现列表、会话状态与 `/proc/partitions` 设备。两类服务都要核对开机自启与持久化配置，避免重启后共享或目标丢失。容量规划上文件共享看文件数与配额，块设备看文件系统增长与多路径冗余，不混用同一套容量口径。

### 本章要点

- Samba 共享段写清路径、合法用户与 mask，改完先用 testparm 校验语法，再分层核对底层目录权限
- smbclient -L 看共享枚举，交互登录验证读写；看不到、登录拒、读写错分别对应配置、认证、目录权限三层
- iSCSI 落地按 backstore → target → LUN 映射 → portal 绑定顺序，saveconfig 持久化，后端盘不能与在用系统盘重叠
- iscsiadm 先 discovery 再 login，会话与 /dev/sdX 对照；多路径副本不能当独立盘格式化，开机自动登录要配 startup
- 排错先过配置校验再走命令分层验证，文件共享与块设备的容量、冗余口径分开规划
