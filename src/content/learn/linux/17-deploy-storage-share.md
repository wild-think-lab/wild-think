---
title: 第 17 章 · 文件共享与备份：Samba / NFS / rsync
module: 熟练篇
summary: 搭建 Samba 与 NFS 共享目录，用 rsync 增量备份，掌握权限映射与备份原则。
minutes: 45
---

## 一、先弄懂它是什么

把文件共享想成公用储物柜：Samba 面向 Windows 与跨网客户端走 SMB，NFS 面向 Linux 客户端走内核挂载，两者都要把目录、账号、权限这三层对齐，才能既共享得出去又不被越权拿走。备份则是给储物柜留副本：原件在一处，副本在别处，定期核对副本可读、能恢复，而不是跑完传输就当完成。本章讲 Samba 共享段与账号、权限与 SELinux 布尔、NFS 导出与 root 映射风险、rsync 增量同步与 `--delete` 的危险，以及三二一备份原则落到脚本与校验。共享链路的协议细节不是重点，重点是权限边界、同步语义与备份可恢复性。

### Samba 共享段与账号

Samba 配置写在 `smb.conf`，全局段定工作组、安全级别，每个共享段声明共享名、路径、可读写用户与可见性。访问 Samba 用独立的 Samba 账号，`smbpasswd` 为系统用户设置 Samba 口令；账号要先在系统存在，再加入 Samba 密码库。共享段里 `valid users` 限定允许登录的用户，`read only`、`writable` 控制读写开关。客户端按 `\\主机\共享名` 访问；段里路径不存在或用户未列入 valid users，表现为能连接但看不到、进不去共享。

### 共享权限与 SELinux

共享权限是两层叠加：文件系统的属主、属组与读写位是一层，Samba 段声明的可读写与用户映射是另一层；两层都放开，客户端才能写入。开启 SELinux 的主机上，共享目录还要打正确的上下文标签，相关布尔值允许 Samba 读写用户家目录或共享目录，否则目录权限对了仍被拒。改完目录权限或标签后用 `testparm` 校验配置语法，再重启 Samba 服务。排查顺序先看段配置与账号，再看文件权限，最后看 SELinux 上下文与拒绝日志，不要一上来就关 SELinux。

### NFS 导出与 root 映射

NFS 在服务端 `/etc/exports` 用 `导出路径 客户端(选项)` 声明谁能挂、以什么权限挂。`ro`、`rw` 控制读写，`sync` 保证写盘后再应答。默认开启 root 压缩：客户端 root 挂载后被映射成匿名用户，不能在导出目录里为所欲为；`no_root_squash` 关闭压缩，客户端 root 直接对应服务端 root，风险高，只在完全可信的内网环境按需使用。导出后执行 `exportfs -ra` 重读配置，`showmount -e` 看导出列表。挂载侧的权限看到的是服务端映射后的身份，两边 uid 不一致会出现能看不能写。

### rsync 增量与 --delete

rsync 按增量同步：只传输差异部分，适合目录镜像与定时备份。`-a` 保留权限、属主、时间戳与目录结构，`-v` 输出过程。`--delete` 会在目标侧删除源端已不存在的文件，保持两边严格一致；这个选项在备份场景很危险：源端误删文件，备份跟着删掉，等于把错误同步到副本。备份目录默认不加 `--delete`，只追加保留版本；做镜像卷、可接受目标严格跟随源时才用。目标路径末尾的斜杠决定是否把目录本身一起复制，写错斜杠容易多套一层目录。

### 备份三二一原则

三二一指三份副本、两种介质、一份异地。一份是生产原件，两份是不同介质上的副本，其中一份放在不同物理位置或离线环境，防主机故障、机房灾害与误删。副本不能和原件跑在同一块盘、同一台机；只在本机留两份，磁盘损坏时一起丢。定时备份要落地成脚本加计划任务，明确备份频率、保留份数与轮换策略，旧备份滚动覆盖，避免磁盘被历史副本写满。数据库类备份要先保证一致性，再走文件同步，不能直接拷贝运行中的数据文件。

### 备份校验与保留轮换

备份跑完不等于能恢复：要定期抽查副本能否解开、文件完整、关键数据可读。校验手段包括比对校验和、抽样还原到临时位置启动验证、记录备份日志与失败告警。保留策略按日、周、月分层：近期保留多份，历史按周或月归档，过期自动清理。只传不验，真正要恢复时才发现副本损坏。备份脚本要记录每次成败，失败触发告警；长期不验证的副本，可信度随时间下降。

## 二、动手：从建目录到跑通第一条备份

1. 配 Samba 共享段并设置 Samba 账号：

先建目录与系统用户，再写共享段，账号用 smbpasswd 单独设口令。

```bash
mkdir -p /srv/share && useradd -s /sbin/nologin shareuser
smbpasswd -a shareuser
# 预期：为系统用户设置 Samba 口令；未建系统用户先 useradd
```

```ini
[files]
   path = /srv/share
   valid users = shareuser
   writable = yes
   browseable = yes
   create mask = 0660
```

```bash
testparm
# 预期：语法通过；报错按行号回 smb.conf 修正
systemctl restart smb nmb
```

2. 对齐文件权限与 SELinux 布尔：

文件权限、Samba 段、SELinux 上下文三层都要放开，写入才成功。

```bash
chown shareuser:shareuser /srv/share
chmod 0770 /srv/share
# SELinux 主机：打共享标签并放开对应布尔，具体策略以发行版为准
semanage fcontext -a -t samba_share_t '/srv/share(/.*)?'
restorecon -R /srv/share
getsebool -a | grep samba
```

写入被拒时查 `audit.log` 的 SELinux 拒绝记录；优先补标签与布尔，而不是直接关闭强制模式。

3. 导出 NFS 目录并核对挂载映射：

exports 声明客户端与选项，root 默认压缩，no_root_squash 谨慎使用。

```bash
# /etc/exports
/srv/nfs  192.168.1.0/24(rw,sync,no_root_squash=no)
```

```bash
exportfs -ra
showmount -e 127.0.0.1
# 预期：列出导出路径与允许网段；客户端 mount 后按映射身份访问
```

跨机器读写失败时先看两边 uid 映射，再核对导出选项与防火墙；非完全可信环境不要开 no_root_squash。

4. 用 rsync 跑第一条备份，配脚本、校验与保留：

备份目录不加 --delete，先增量复制，再校验并滚动保留。

```bash
rsync -av /srv/share/ /backup/share/
# 预期：增量复制差异；末尾斜杠表示复制目录内容，不多套一层
find /backup/share -type f -exec md5sum {} \; > /backup/share.md5
# 预期：生成校验和清单，恢复前可逐条比对
```

```bash
# 定时脚本按日备份，保留最近 7 份，旧副本滚动清理
rsync -av /srv/share/ /backup/share-$(date +%F)/
find /backup -maxdepth 1 -name 'share-*' -mtime +7 -exec rm -rf {} \;
```

数据库先做一致性快照再同步；抽查还原到临时目录验证可读，备份失败要进告警。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 能连 Samba 但看不到共享 | valid users 未列入或段配置错 | testparm 读段，核对用户与共享名 |
| 目录权限对了仍写不进 | SELinux 上下文或布尔未放开 | 查 audit.log 拒绝记录，补 fcontext 与布尔 |
| NFS 挂载后能看不能写 | uid 映射不一致或导出为 ro | 比对两边身份，核对 exports 读写选项 |
| 备份跟着删掉源端文件 | 误用 --delete 镜像语义 | 检查 rsync 参数，备份目录去掉 --delete |
| 副本占满磁盘 | 未配保留轮换，历史副本堆积 | 看备份目录数量，按日周月分层清理 |
| 恢复时文件损坏无法读取 | 只传未校验，副本早已损坏 | 用校验和清单比对，抽样还原验证 |
| NFS 客户端挂不上 | 导出网段不符或防火墙拦截 | showmount -e 看导出列表，核对网段与端口 |

## 四、五个坑

1. **Samba 权限只放开一层**
   现象：文件系统权限给了，客户端仍无法写入。
   原因：Samba 段未开 writable，或账号不在 valid users，或 SELinux 拦截。
   怎么避免：段配置、文件权限、SELinux 三层逐层核对，用 testparm 与 audit 日志定位。

2. **NFS 导出随手开 no_root_squash**
   现象：客户端 root 可在导出目录随意改文件、属主错乱。
   原因：关闭 root 压缩，客户端管理员直连服务端 root 身份。
   怎么避免：默认保留 root_squash，仅完全可信内网按需开启，并限定客户端网段。

3. **备份命令加了 --delete**
   现象：源端误删的文件在备份里也被删掉，无法找回。
   原因：把备份目录当成镜像卷，用 --delete 严格跟随源端。
   怎么避免：备份默认不删目标文件，只追加与保留版本；镜像场景才用 --delete 并单独确认。

4. **副本和原件放同一台机同一块盘**
   现象：磁盘损坏或主机故障后，原件与副本一起丢失。
   原因：没遵循三二一，副本介质与位置都没分开。
   怎么避免：保留两份不同介质副本，其中一份异地或离线，定期轮换。

5. **只传输不校验备份**
   现象：真正要恢复时才发现副本不完整或已损坏。
   原因：没生成校验和，也没做过抽样还原验证。
   怎么避免：每次备份生成校验清单，定期抽样还原到临时位置验证可读，失败进告警。

## 五、检查清单

1. [ ] 会在 smb.conf 写共享段，用 smbpasswd 设置 Samba 账号
2. [ ] 能用 valid users、writable、create mask 控制共享访问
3. [ ] 知道文件权限、Samba 段、SELinux 三层叠加并逐层排查
4. [ ] 会写 /etc/exports 并用 exportfs、showmount 核对导出
5. [ ] 理解 root_squash 作用，谨慎使用 no_root_squash
6. [ ] 会用 rsync -a 做增量同步，注意末尾斜杠对目录层级的影响
7. [ ] 备份目录不加 --delete，清楚 --delete 只用于可接受的镜像场景
8. [ ] 能把三二一原则落到副本数量、介质区分与异地存放
9. [ ] 备份脚本带校验和清单、保留轮换与失败告警
10. [ ] 会抽样还原验证副本可读，不只看传输命令成功
