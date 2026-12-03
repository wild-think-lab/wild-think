---
title: 磁盘配额与目录限额：quota、xfs_quota 怎么落地
description: ext4 用户/组配额与 XFS 配额的落地路径：挂载选项、quotacheck、edquota、xfs_quota limit 与 project quota 给目录限额，以及 EDQUOT 报错的排查思路。
date: 2026-03-05
tags: [Linux,磁盘,容量]
---

### 起因：一个共享目录被日志写满，其他人全部写不进东西

`/data/share` 挂在团队服务器上，某应用把运行日志持续写进目录，几天下来占满整块盘；其他用户上传文件、写临时数据全部失败，表现为"磁盘写不进"。df/du 对不上那类问题是排查空间到底被谁占了，配额解决的是另一类问题：主动给用户、组或目录设上限，谁超了谁被拦，不会把整块盘留给一个人写满。

### 配额解决什么：和 df/du 排查不是一类问题

磁盘配额（quota）限制的是单个主体能用的块数与 inode 数。用户配额管某个账号，组配额管一组账号，XFS 还支持 project 配额给目录限额。它不替代"磁盘满了找不到文件"的排查，而是提前设好边界：超限动作直接被文件系统拒绝，报错明确，不需要事后清理。

落地前先想清楚限额对象：按人分还是按目录分。多用户共享一台机器，通常按用户限额；单机上跑多个应用、每个应用一个目录，project 目录配额更合适。

### ext4 配额落地：挂载选项到 repquota

ext4 启用用户与组配额，分四步。先在 fstab 的挂载选项里加 `usrquota,grpquota`：

```
# /etc/fstab 示例
/dev/sdb1  /data  ext4  defaults,usrquota,grpquota  0 0
```

重新挂载后生成配额文件，编辑限额并开启：

```bash
sudo mount -o remount /data
# -c 创建配额文件，-u 用户，-g 组，-m 不重新挂载只读检查
sudo quotacheck -cugm /data
# 编辑指定用户的软/硬限额
sudo edquota -u alice
# 查看全系统配额使用情况
sudo repquota -a
```

`edquota` 打开的编辑器里分块数（blocks）与 inode 数两栏，各有软限额与硬限额：软限额可临时超过并按宽限天数使用，硬限额是绝对上限。宽限期、默认块单位等以 `edquota` 与 `quota` 手册为准。改完用 `repquota` 确认限额已生效、用量在统计。

### XFS 配额：user/group 与 project quota

XFS 配额不靠 `quotacheck`，直接在挂载选项里启用，用 `xfs_quota` 管理。用户/组限额示例：

```bash
# 挂载选项 uquota,gquota；project 配额用 prjquota
sudo xfs_quota -x -c 'limit bsoft=10g bhard=12g user=alice' /data
```

给目录做 project 配额，要先在 `/etc/projects` 与 `/etc/projid` 里登记项目 ID 与目录映射，再定义项目并设置限额：

```bash
# 把项目关联到目录
sudo xfs_quota -x -c 'project -s webapp' /data
# 给项目设硬限额
sudo xfs_quota -x -c 'limit -p bhard=5g project=webapp' /data
# 查看项目配额报告
sudo xfs_quota -x -c 'report -p' /data
```

project 配额不依赖 Unix 用户归属，适合"一个目录一个应用"的隔离场景。XFS 的限额单位、参数名以所装版本 `xfs_quota` 手册为准。

| 维度 | ext4 | XFS |
| --- | --- | --- |
| 用户/组配额启用 | fstab 加 `usrquota,grpquota` | 挂载选项 `uquota,gquota`，由 `xfs_quota` 管理 |
| 配额文件 | `quotacheck` 生成 aquota.user/aquota.group | 无需 `quotacheck`，配额元数据由文件系统维护 |
| 目录限额 | 不支持 project 级 | project quota，靠 `/etc/projects`、`/etc/projid` 登记 |
| 查看用量 | `repquota -a` | `xfs_quota -x -c 'report'` |

### 超限时的报错与排查

超限后写入会被拒绝，典型报错是 `Disk quota exceeded`，对应 errno EDQUOT。排查时先区分是空间块超限还是 inode 超限：

```bash
# 查看当前用户配额与用量
quota -u alice
# XFS 下查看项目用量
xfs_quota -x -c 'report -p' /data
```

如果应用报"磁盘满了"但 `df` 还有余量，优先查配额：块数或 inode 撞到硬限额，就会出现 df 没满却写不进的现象。处理是清理超限主体的文件，或上调限额并说明理由，不要简单关掉配额了事。

### 容器与共享目录的限额思路

容器场景下，配额有两层：节点整机磁盘由宿主机文件系统配额或卷配额限制；容器写到宿主机绑定目录的部分，受目录所在文件系统的配额约束。Kubernetes 里更常见的是 ephemeral-storage 配额与 PVC 容量限制，那属于集群调度层，和文件系统 quota 不是同一套机制，不要混着配。

给单个开发容器限制磁盘，也可以在编排层设 ephemeral-storage 的 requests/limits；这层限额由 kubelet 统计容器可写层与日志用量，超出后按策略告警或驱逐，和文件系统 quota 是互补关系，不能互相替代。

共享目录（NFS/SMB）的限额取决于服务端实现：服务端文件系统设配额，客户端只看到报错；客户端本地磁盘配额不约束写到 NFS 的数据。规划共享存储时，限额要落在真正持有文件的那一侧。

### 本章要点

- 配额是主动设边界：限制用户、组或目录的块数与 inode 数，超限直接拒绝，和 df/du 占用排查是两类问题
- ext4 走 fstab 挂载选项 `usrquota,grpquota`，再 `quotacheck`、`edquota`、`repquota` 全流程
- XFS 用 `xfs_quota` 管理，project 配额靠 `/etc/projects`、`/etc/projid` 登记目录，适合按应用目录隔离
- 软限额可宽限、硬限额是上限；超限报 `Disk quota exceeded`（EDQUOT），df 有余量也要查配额
- 容器磁盘限制分节点文件系统配额与集群 ephemeral-storage/PVC 两层，机制不同不要混用
- NFS 等共享目录的限额落在服务端文件系统，客户端本地配额不约束远端写入
