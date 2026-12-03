---
title: Proxmox VE 上手：装系统、建虚拟机、桥接网络
description: qm 建机与配置核对，网桥 VLAN 隔离，virtio、ballooning，快照边界与 vzdump 备份。
date: 2022-07-04
tags: [虚拟化,Proxmox,实验,云计算]
---

### 起因：新虚机装好系统，网络拿不到地址也找不到硬盘

一台新虚机在 PVE 上创建后，装系统时既找不到硬盘，装好后网卡也拿不到地址。逐项核对发现两处：磁盘控制器选了 IDE，Windows 安装镜像里没有对应驱动；网桥 `bridge-ports` 填成不存在的虚拟网卡，虚机流量没接到物理网卡。这类卡点大多不是 PVE 故障，而是建机参数、网桥绑定和驱动选择没对上。

### qm create 与 qm config：命令行建机的参数口径

Web 界面建机背后也是一套 `qm` 命令。命令行的好处是参数可见、可复核、可重复。创建虚机时指定内存、核数、操作系统类型、网卡与磁盘控制器：

```bash
qm create 101 --name web-test --memory 2048 --cores 2 \
  --ostype l26 \
  --net0 virtio,bridge=vmbr0 \
  --scsihw virtio-scsi-pci

# 导入安装镜像并挂为系统盘与光驱
qm importdisk 101 /var/lib/vz/template/iso/ubuntu-22.04.iso local-lvm
qm set 101 --scsi0 local-lvm:vm-101-disk-0
qm set 101 --ide2 local-lvm:vm-101-disk-0,media=cdrom
qm set 101 --boot order=scsi0
qm start 101
```

`qm config 101` 随时回读当前配置，核对网卡网桥、磁盘控制器、启动顺序有没有写错。参数口径上：`--memory` 单位 MB，`--cores` 是单节点核数；`--ostype` 影响默认驱动与时钟，Windows 选对应 Windows 类型，Linux 选 `l26` 这类版本项。建完先 `qm config` 核对再启动，比开机报错再回头改省事。机号（VMID）在单台 PVE 内唯一，迁移与备份都靠它标识，不要随意改动。

### 网桥配置：/etc/network/interfaces 写法

`vmbr0` 是 PVE 默认虚拟网桥，物理网卡、虚机网卡都挂在它上面，虚机像插在同一台交换机上，直接拿局域网地址。网桥配置写在 `/etc/network/interfaces`：

```ini
auto vmbr0
iface vmbr0 inet static
    address 192.168.1.10/24
    gateway 192.168.1.1
    bridge-ports enp3s0
    bridge-stp off
    bridge-fd 0
```

`bridge-ports` 必须填真实存在的物理网卡名（用 `ip link` 核对），填错是虚机不通最常见原因。`bridge-stp off` 关闭生成树、`bridge-fd 0` 缩短转发延迟，单机网桥场景通常这样配。改完网络配置要重启网络或节点生效，改之前记下原配置，避免把管理口一起断开。多网卡主机要确认接网线的那块网卡名与配置一致，配错空闲网卡会表现为虚机网络完全不通。

### VLAN aware 与多网段隔离

需要把虚机按网段隔离时，有两种做法。一是新建独立网桥 `vmbr1`，不接网关、只连指定虚机，等于一台独立交换机；二是在现有网桥上开启 VLAN aware，让网桥按 VLAN 标签区分流量，虚机网卡或上游交换机打标签。

```ini
auto vmbr1
iface vmbr1 inet manual
    bridge-ports none
    bridge-stp off
    bridge-fd 0
```

`vmbr1` 不设地址和网关，只做内部隔离；接入 VLAN 时在虚机网卡配置里写 `tag=10`，或由上联交换机划 VLAN。判断隔离是否生效：跨网桥虚机互 ping 不通、同网段内互通；管理网桥与业务网桥分开，避免实验虚机流量直接暴露到办公网。VLAN 配置两端要一致：网桥侧开了 VLAN aware，虚机或交换机侧标签也要对上，否则标签被剥离后流量进错网段。

内部隔离网桥上的虚机如果需要访问外网，另走指定出口或 NAT，而不是把隔离网桥直接挂到办公网段；这样实验和测试环境出问题时不会冲击生产与办公网络。

### 磁盘与网卡：virtio、virtio-scsi 与 ballooning

磁盘和网卡选 virtio 性能最好，但要注意驱动前提。网卡 `virtio` 比半虚拟化模拟网卡吞吐高、延迟低；磁盘用 `virtio-scsi`，比 IDE 快一个数量级。Windows 安装时必须先挂 virtio-win 驱动 ISO，否则安装程序找不到硬盘和网卡；Linux 内核一般自带 virtio 驱动。

ballooning（内存气球）允许宿主机在内存紧张时回收虚机空闲内存，配置上给虚机设内存上限与最小预留：

```bash
# memory 为上限，balloon 为可被回收的最小值（MB）
qm set 101 --memory 2048 --balloon 1024
```

ballooning 不是越大越好：设得过小，虚机在宿主机内存紧张时被压到很低，出现卡顿；关键服务要预留足够下限。查看当前内存分配与气球状态，用 `qm config 101` 结合宿主机内存监控核对。磁盘总线选择上，系统盘优先 virtio-scsi，数据盘可按存储类型选择；IDE 只留给光驱这类低速设备，不要作为系统盘总线。

### 快照的适用边界：后悔药不是备份

`qm snapshot` 是同一存储上的状态点，用于变更前留后悔药：升级内核、改配置、装大软件前打快照，出问题 `qm rollback` 回退。它的边界要清楚：快照依赖原存储与磁盘链，存储损坏或磁盘被删除时快照一并失效；快照链过长会拖慢读写并占用空间；跨存储迁移、磁盘缩容等操作前不能依赖快照兜底。

```bash
qm snapshot 101 pre-upgrade      # 变更前打快照
qm rollback 101 pre-upgrade      # 回退到快照
qm clone 101 102 --full          # 完整克隆一台做测试
vzdump 101 --dumpdir /backup --mode snapshot   # 真正的备份
```

`vzdump` 才是备份：导出到独立存储或外部位置，可在原系统损坏时恢复。快照用于短期回退，备份用于灾难恢复，两者不能互相替代。定期用 `vzdump` 并验证可恢复，不要把快照当备份策略。快照适合小步变更前打点；大版本升级、批量改配置前，更稳妥的做法是先做一份 `vzdump` 再打快照。

### 常见卡点与验证

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 虚机网络不通 | 网桥 `bridge-ports` 填错或网卡名不符 | `ip link` 核对物理网卡名，修正 interfaces 后重启网络 |
| 装 Windows 找不到硬盘 | 缺 virtio-scsi 驱动 | 挂载 virtio-win ISO，安装时加载驱动 |
| 虚机运行极慢 | BIOS 未开 VT-x/AMD-V | 进 BIOS 开启硬件虚拟化，确认 CPU 支持 |
| 快照后空间异常占用 | 快照链增长、写副本累积 | 查看快照链与存储占用，及时合并或转备份 |
| 内存被压得很低 | ballooning 下限设太小 | 调高 `--balloon` 预留，关键服务不允许过度回收 |

验证顺序：`qm list` 看状态，`qm config` 核对网卡网桥与磁盘控制器，`ip link` 核对物理网卡，虚机内测地址与连通性；管理口 8006 只允许管理网段访问，开启双因素认证，PVE 底座按 Debian 渠道定期更新。

### 本章要点

- `qm create` 定内存、核数、系统类型、网卡与控制器，建完用 `qm config` 回读核对再启动
- 网桥 `bridge-ports` 必须是真实物理网卡，改 interfaces 前留原配置，避免断开管理口
- 隔离网段用独立无网关网桥，或在网桥上开 VLAN aware 并按标签划分，两端标签一致
- 磁盘网卡优先 virtio/virtio-scsi，Windows 需先挂 virtio-win 驱动；ballooning 要留足内存下限
- 快照是同存储短期回退点，不是备份；灾难恢复靠 `vzdump` 导出并验证可恢复
- 卡点按状态、配置、网卡名、驱动顺序验证，管理口不暴露公网并开启 TFA
