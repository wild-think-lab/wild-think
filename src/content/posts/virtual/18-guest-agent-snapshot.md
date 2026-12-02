---
title: qemu-guest-agent 与快照一致性：数据库虚拟机怎么拍快照
description: 讲清磁盘与文件系统一致性差别，覆盖 guest-agent 安装、quiesce 冻结、数据库备份与恢复校验。
date: 2026-09-20
tags: [虚拟化, 备份, KVM, 运维]
---

### 起因：拍完快照回滚，数据库起不来

一台跑数据库的虚拟机做了快照，升级失败后回滚到快照，数据库启动时报崩溃恢复相关错误，日志里有事务未提交完、redo 未落盘的痕迹。虚拟化层拍快照默认抓的是磁盘当前状态，客户机内部正在写入的数据未必已经落盘；没有 guest-agent 配合，快照只能保证磁盘块层面一致，保证不了文件系统与数据库一致。这篇讲清两层一致性的差别、guest-agent 的安装配合，以及数据库快照前后要做的动作。

### 没有 guest-agent：磁盘一致不等于文件系统一致

虚拟化快照抓取磁盘时，客户机内存里可能还有脏页未刷盘，文件系统的日志（如 ext4/XFS 的 journal）可能处于半完成状态，数据库的 redo log 可能有已提交但未 fsync 的记录。直接基于这种磁盘状态启动，文件系统需要日志重放，数据库需要崩溃恢复，遇到未完成的事务就可能报错甚至损坏。

所谓"磁盘一致"是指快照里的磁盘块是某个时间点的镜像；"文件系统一致"是指内部写操作都已落盘、日志已收尾，挂载后不需要抢救。两者之间差的就是客户机内部配合做的冻结与刷盘动作。怎么验证生效：对比未装 agent 的快照与装 agent 后 quiesce 的快照，回滚后前者可能触发文件系统检查，后者能直接挂载读写。

### 安装 qemu-guest-agent

guest-agent 是装在客户机内部的代理进程，宿主机通过它通知客户机执行冻结、查询状态等动作。Linux 客户机用包管理器安装：

```bash
# Debian/Ubuntu 客户机内安装并开机启动
sudo apt install -y qemu-guest-agent
sudo systemctl enable --now qemu-guest-agent
```

RHEL/CentOS 系对应包名为 `qemu-guest-agent`，用 `yum` 或 `dnf` 安装。Windows 客户机从 virtio-win 驱动介质中安装 `qga`（QEMU Guest Agent）组件，安装后服务列表中能看到对应服务。宿主机侧还要在虚拟机配置里挂上 guest-agent 通道，agent 进程在客户机内跑着，宿主机才能连上。怎么验证生效：`systemctl status qemu-guest-agent` 为 active，宿主机侧能查询到客户机代理在线。

### PVE 与 libvirt 侧的配合

Proxmox VE 中在虚拟机选项里启用 agent（`agent: 1`），之后才能通过 agent 通道下发命令；在线备份、快照时依赖 agent 做文件系统冻结。libvirt 路线用 `virsh` 配合 `--quiesce` 参数，冻结文件系统后再创建快照：

```bash
# 通知客户机冻结文件系统，创建一致性快照
virsh snapshot-create-as vm-db snap-before-upgrade --quiesce
```

`--quiesce` 依赖客户机内 agent 响应冻结命令；agent 未安装或通道未接通，冻结不生效，快照退回到仅磁盘层面。PVE 中通过 `qemu-agent-command` 也可以直接向 agent 下发查询或冻结类命令。快照链的磁盘膨胀与合并问题引用本站 Proxmox 快照链一篇，这里只讲一致性口径。怎么验证生效：创建快照过程中 agent 成功响应冻结，宿主机快照记录里标记了 quiesce 状态，回滚后文件系统干净挂载。

| 层次 | 一致性口径 | 别这么用 |
| --- | --- | --- |
| 无 agent 快照 | 仅磁盘块时间点镜像，可能含未落盘数据 | 回滚后不经检查直接接业务 |
| 文件系统冻结 | 日志收尾、元数据一致，可干净挂载 | 冻结后就认定数据库备份可用 |
| 数据库备份模式 | 刷缓存、记备份起点，配合快照使用 | 用虚拟机快照替代数据库自身备份 |
| 恢复后校验 | 控制页与表检查通过再上线 | 未校验就在快照副本上跑业务 |

### 数据库层还要再走一步

文件系统冻结只保证目录与文件元数据一致，数据库自身的缓存、事务状态需要数据库层配合进入备份模式。PostgreSQL 可以用 `pg_start_backup` / `pg_stop_backup` 进入与退出在线备份模式；MySQL 用 `FLUSH TABLES WITH READ LOCK` 类语句配合一致性快照。这一层只讲一致性口径：让数据库把共享缓冲区刷到磁盘、记录备份起点，快照之后再释放锁。

具体备份工具、PITR 与日志归档引用站内数据库备份相关文章，本篇不展开。要点是：只做文件系统冻结，不代表数据库备份可用；只拍虚拟机快照，也替代不了数据库自身的备份流程。怎么验证生效：备份模式语句执行后返回备份起点信息，快照完成后退出备份模式或解锁，数据库状态正常。

### 快照不是备份，恢复后必须校验

快照与虚拟机通常放在同一套存储上，存储整体故障（磁盘损坏、阵列失效、机房断电）时，快照和虚拟机一起丢失，所以快照不是独立备份。回滚到快照后，必须做一致性校验，确认数据库能正常打开：

```bash
# PostgreSQL：查看控制页状态与最近检查点
pg_controldata /var/lib/postgresql/16/main

# MySQL：检查表与数据一致性
mysqlcheck --check 库名
```

`pg_controldata` 输出控制页状态、最新检查点与日志位置；`mysqlcheck --check` 对指定库做表检查。路径随发行版与版本不同，先定位实际数据目录。校验发现不一致时，再走数据库自身的恢复流程，不要在未校验的快照副本上直接接业务。怎么验证生效：控制页状态正常、检查表无报错，数据库能完成启动并连上业务连接。

### 本章要点

- 无 agent 快照只保证磁盘块一致，脏页、未落盘 redo 与未完成 fsync 会让回滚后需要抢救
- guest-agent 装在客户机内：Linux 用包管理器装 `qemu-guest-agent`，Windows 走 virtio-win 的 qga 组件，宿主机还要接通通道
- PVE 启用 `agent: 1`，libvirt 用 `snapshot-create-as --quiesce` 冻结文件系统，agent 不通则冻结不生效
- 文件系统冻结不等于数据库一致，数据库要再走备份模式（`pg_start_backup`、`FLUSH TABLES WITH READ LOCK` 类）
- 快照与虚拟机共存储，不是独立备份；恢复后必须用 `pg_controldata`、`mysqlcheck --check` 校验再上线
