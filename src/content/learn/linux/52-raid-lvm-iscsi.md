---
title: 第 52 章 · 存储三件套：RAID、LVM 与 iSCSI 共享盘（手把手）
module: 进阶篇
summary: 先讲清 RAID 级别、LVM 的 PV/VG/LV 分层，再一步一步用 loop 设备做 RAID1、在上面建 LVM 并在线扩容；然后用 targetcli 把一块盘导出成 iSCSI 目标，在另一侧用 iscsiadm 发现登录、格式化挂载，最后演练"坏一块盘"的降级与重建。
minutes: 115
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker**：全部是内核块设备能力；没有额外磁盘就用 loop 文件模拟，效果一样。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky / Alma / CentOS 8+） | `sudo dnf install -y mdadm lvm2 targetcli iscsi-initiator-utils` | 推荐 |
| yum（CentOS 7） | `sudo yum install -y mdadm lvm2 targetcli iscsi-initiator-utils` | 已 EOL，源要换 vault |
| apt（Ubuntu / Debian） | `sudo apt update && sudo apt install -y mdadm lvm2 targetcli-fb open-iscsi` | 推荐 |
| 只用 LVM | 只装 `lvm2` | 云盘扩容场景 |

```bash
mdadm --version 2>&1 | head -1; pvs --version 2>&1 | head -1; targetcli --version 2>&1 | head -1
lsblk -o NAME,SIZE,TYPE,FSTYPE,MOUNTPOINT | head -10
# 预期：打印三者版本；列出当前块设备（本章用 loop 设备，不动真实盘）
```

### 四发行版差异

| 项目 | CentOS 7 | Rocky 9 / CentOS 8+ | Ubuntu / Debian |
| --- | --- | --- | --- |
| RAID 工具 | `mdadm` | 同左 | 同左 |
| LVM | `lvm2` | 同左 | 同左 |
| iSCSI target | `targetcli`（python3-targetcli） | `targetcli` | `targetcli-fb` |
| iSCSI initiator | `iscsi-initiator-utils`（`iscsid`） | 同左 | `open-iscsi`（`iscsid`） |
| initiator 名 | `/etc/iscsi/initiatorname.iscsi` | 同左 | 同左 |
| 服务名 | `iscsid`、`target` | 同左 | `iscsid`、`rtslib-fb-targetctl` |
| 防火墙 | `--add-port=3260/tcp` | 同左 | `ufw allow 3260/tcp` |
| 文件系统工具 | `xfs_growfs` | 同左 | `resize2fs`（ext4）/`xfs_growfs` |

> **EOL 坑**：CentOS 7 的 `targetcli` 是 python2 版本，`targetcli saveconfig` 的行为与新版不同（新版自动保存到 `/etc/target/saveconfig.json`，7 上要手动 `saveconfig` 并确认 `target.service` 能恢复）。Ubuntu 的 `targetcli-fb` 服务名是 `rtslib-fb-targetctl`，不是 `target`，`systemctl enable target` 会报不存在。另外 XFS **只能扩不能缩**，规划 LV 时别把"以后缩小"当选项。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 两台 Linux（或一台机器两端） | 本章用一台机器：RAID+LVM 在本机，iSCSI target 与 initiator 也用 `127.0.0.1` |
| 4 个 loop 文件 | 2 个做 RAID1，2 个做 iSCSI 后端 |
| 磁盘余量 | ≥ 2G |

```bash
df -h /var/tmp | tail -1
sudo mkdir -p /srv/disk-lab
modprobe loop 2>/dev/null; lsmod | grep -c loop
# 预期：空间充足；loop 模块已加载
```

## 一、先弄懂：三层存储抽象

### RAID：把多块盘当一块用

| 级别 | 最少盘 | 容错 | 容量利用率 | 适用 |
| --- | --- | --- | --- | --- |
| RAID0 | 2 | 无 | 100% | 临时/缓存 |
| RAID1 | 2 | 坏 1 块 | 50% | 系统盘、小容量高可靠 |
| RAID5 | 3 | 坏 1 块 | (n-1)/n | 读多写少 |
| RAID10 | 4 | 各镜像坏 1 | 50% | 数据库 |

`mdadm` 管的是"软 RAID"，`/proc/mdstat` 是它唯一可信的状态面板。

### LVM：在盘上再抽一层

```text
物理卷 PV   = 一块盘/一个分区/一个 RAID 设备（pvcreate）
卷组 VG     = 多个 PV 组成一个池（vgcreate）
逻辑卷 LV   = 从池里切出来的"虚拟分区"（lvcreate）
文件系统    = 建在 LV 上，可在线扩容
```

好处：**扩容不用停机**（LVM 扩 + 文件系统扩），坏盘替换也不必改挂载点。

### iSCSI：把远端磁盘变成"本地块设备"

| 角色 | 软件 | 关键概念 |
| --- | --- | --- |
| target（服务端） | `targetcli` | backstore、target IQN、portal、LUN、ACL |
| initiator（客户端） | `iscsiadm` | 发现（discovery）、登录（login）、设备 `/dev/sdX` |

它传的是**块**，不是文件——客户端会把它格式化成自己的文件系统，所以**绝不能两个客户端同时挂同一个非集群文件系统**。

## 二、动手 A：RAID1 + LVM 在线扩容

### 第 1 步：用 loop 文件造两块"盘"

```bash
cd /srv/disk-lab
for i in 1 2; do sudo fallocate -l 512M disk$i.img; done
for i in 1 2; do sudo losetup -f --show disk$i.img; done
lsblk -o NAME,SIZE,TYPE | grep loop
# 预期：出现 loop0、loop1，各 512M
```

### 第 2 步：建 RAID1

```bash
sudo mdadm --create /dev/md0 --level=1 --raid-devices=2 /dev/loop0 /dev/loop1 --run
cat /proc/mdstat
sudo mdadm --detail /dev/md0 | grep -E 'State|Raid Devices|Active Devices'
# 预期：md0 状态 active，两块盘都在；首次同步可能显示 resync 百分比
```

### 第 3 步：在 RAID 上建 LVM

```bash
sudo pvcreate /dev/md0
sudo vgcreate vg_watcher /dev/md0
sudo lvcreate -n lv_data -L 300M vg_watcher
sudo pvs; sudo vgs; sudo lvs
# 预期：PV 为 /dev/md0，VG 为 vg_watcher，LV 为 lv_data 300M（VG 剩余可继续切）
```

### 第 4 步：格式化并挂载

```bash
sudo mkfs.xfs /dev/vg_watcher/lv_data
sudo mkdir -p /data
sudo mount /dev/vg_watcher/lv_data /data
df -h /data | tail -1
echo "storage lab" | sudo tee /data/probe.txt
# 预期：/data 挂上，容量约 300M；文件写入成功
```

### 第 5 步：在线扩容（LV + 文件系统）

```bash
sudo lvextend -L +100M /dev/vg_watcher/lv_data
sudo xfs_growfs /data
df -h /data | tail -1
# 预期：容量从 300M 增到约 400M，无需卸载
# ext4 则用：sudo resize2fs /dev/vg_watcher/lv_data
```

### 第 6 步：演练"坏一块盘"并重建

```bash
sudo mdadm /dev/md0 --fail /dev/loop1
cat /proc/mdstat
sudo mdadm /dev/md0 --remove /dev/loop1
sudo mdadm --detail /dev/md0 | grep -E 'State|Active Devices'
# 预期：状态变为 degraded，Active Devices 1；数据仍可读
cat /data/probe.txt
# 预期：内容还在（RAID1 的意义）
```

### 第 7 步：把"新盘"加回去并观察重建

```bash
sudo losetup -d /dev/loop1 2>/dev/null; sudo fallocate -l 512M /srv/disk-lab/disk1.img
NEWLOOP=$(sudo losetup -f --show /srv/disk-lab/disk1.img); echo "新盘: $NEWLOOP"
sudo mdadm /dev/md0 --add $NEWLOOP
cat /proc/mdstat
# 预期：出现 recovery 百分比，完成后状态回到 active
```

## 三、动手 B：iSCSI 导出与挂载

### 第 8 步：准备后端"盘"

```bash
sudo fallocate -l 400M /srv/disk-lab/iscsi.img
sudo losetup -f --show /srv/disk-lab/iscsi.img
lsblk -o NAME,SIZE,TYPE | tail -3
# 预期：多出一个 loop 设备（如 loop2），400M
```

### 第 9 步：用 targetcli 建 target

```bash
BACKSTORE=$(losetup -j /srv/disk-lab/iscsi.img | cut -d: -f1)
sudo targetcli /backstores/block create name=watcher_disk dev=$BACKSTORE
sudo targetcli /iscsi create iqn.2026-12.lan.watcher:storage
sudo targetcli /iscsi/iqn.2026-12.lan.watcher:storage/tpg1/luns create /backstores/block/watcher_disk
sudo targetcli /iscsi/iqn.2026-12.lan.watcher:storage/tpg1/portals create 0.0.0.0 3260
sudo targetcli /iscsi/iqn.2026-12.lan.watcher:storage/tpg1 set attribute authentication=0
sudo targetcli saveconfig
sudo targetcli ls /iscsi | head -8
# 预期：target 下有 tpg1、lun0 指向 watcher_disk、portal 0.0.0.0:3260
```

生产必须开 CHAP（`set attribute authentication=1` + `userid_mutual`），本章为单机实验先关掉，实验完记得改回。

### 第 10 步：起服务并放行端口

```bash
sudo systemctl enable --now target 2>/dev/null || sudo systemctl enable --now rtslib-fb-targetctl
sudo systemctl enable --now iscsid
sudo ss -lntp | grep 3260
sudo firewall-cmd --permanent --add-port=3260/tcp 2>/dev/null && sudo firewall-cmd --reload 2>/dev/null
# 预期：3260 在监听；防火墙已放行（ufw 则 ufw allow 3260/tcp）
```

### 第 11 步：客户端发现并登录

```bash
sudo iscsiadm -m discovery -t st -p 127.0.0.1
sudo iscsiadm -m node -T iqn.2026-12.lan.watcher:storage -p 127.0.0.1 --login
lsblk -o NAME,SIZE,TYPE | grep -E 'sd[b-z]|loop' | tail -4
sudo iscsiadm -m session -P 3 | grep -E 'Target:|State:' | head -4
# 预期：发现到目标；登录成功；多出一个新的块设备（如 sdb，400M）
```

### 第 12 步：格式化、挂载并写 fstab（带 nofail）

```bash
DEV=$(lsblk -dno NAME,SIZE | awk '$2=="400M"{print "/dev/"$1}' | tail -1); echo "设备: $DEV"
sudo mkfs.ext4 -F "$DEV"
sudo mkdir -p /mnt/iscsi
sudo mount "$DEV" /mnt/iscsi && echo "iscsi data" | sudo tee /mnt/iscsi/hello.txt
df -h /mnt/iscsi | tail -1
# 预期：挂载成功，容量约 400M，文件写入
# fstab 写法（用 UUID 更稳）：UUID=... /mnt/iscsi ext4 _netdev,nofail 0 0
# _netdev 等网络就绪，nofail 防 iSCSI 不可达时开机卡死
```

### 第 13 步：清理（避免残留影响后续实验）

```bash
sudo umount /mnt/iscsi
sudo iscsiadm -m node -T iqn.2026-12.lan.watcher:storage -p 127.0.0.1 --logout
sudo iscsiadm -m node -T iqn.2026-12.lan.watcher:storage -p 127.0.0.1 -o delete
sudo umount /data; sudo lvremove -f vg_watcher 2>/dev/null
sudo mdadm --stop /dev/md0; sudo mdadm --zero-superblock /dev/loop0 2>/dev/null
for l in $(losetup -j /srv/disk-lab/iscsi.img | cut -d: -f1); do sudo losetup -d $l; done
lsblk | grep -c md0
# 预期：清理完成，md0 不存在
```

## 四、判据表（做完逐条对）

| 判据 | 命令 | 通过标准 |
| --- | --- | --- |
| RAID 正常 | `cat /proc/mdstat` | active，成员齐全 |
| PV/VG/LV | `pvs/vgs/lvs` | 层级对应正确 |
| 挂载可用 | `df -h /data` | 有容量 |
| 在线扩容 | `df -h /data`（扩容后） | 容量增加 |
| 降级可读 | fail 一块后 `cat` | 数据仍可读 |
| 重建完成 | `/proc/mdstat` | 无 recovery 字样 |
| iSCSI 监听 | `ss -lntp \| grep 3260` | 有监听 |
| 客户端登录 | `iscsiadm -m session` | 有 session |
| 新设备出现 | `lsblk` | 多一块对应容量 |

## 五、五个坑（现象 → 原因 → 处置）

1. **`mdadm --create` 后设备没出现**
   现象：`/dev/md0` 不存在，`/proc/mdstat` 无内容。
   原因：成员盘上有旧 RAID 元数据，或设备正被占用。
   处置：`mdadm --zero-superblock /dev/loopX` 清元数据；`wipefs -a` 清文件系统签名；确认没挂载。

2. **扩容后 `df` 没变**
   现象：`lvextend` 成功，`df` 容量不变。
   原因：只扩了 LV，没扩文件系统。
   处置：XFS 用 `xfs_growfs /mount`（对挂载点，不是设备）；ext4 用 `resize2fs /dev/vg/lv`。

3. **iSCSI 登录成功但没有新磁盘**
   现象：`iscsiadm` 显示登录，`lsblk` 没变化。
   原因：LUN 没映射、ACL 未放通、或 `iscsid` 需重启扫描。
   处置：`targetcli ls` 确认 lun0 存在；`iscsiadm -m session --rescan`；`dmesg | tail` 看是否报 `rejecting I_T nexus`。

4. **开机卡在挂载 iSCSI 盘**
   现象：重启后卡在 emergency mode。
   原因：`fstab` 里没有 `_netdev,nofail`，网络未就绪就尝试挂载。
   处置：加 `_netdev,nofail`；已卡住时进单用户注释该行；用 systemd 的 `x-systemd.automount` 做按需挂载。

5. **两块机器同时挂同一 iSCSI 盘，文件系统坏了**
   现象：文件丢失、`fsck` 报错。
   原因：ext4/XFS 不是集群文件系统，多客户端并发写必然损坏。
   处置：一台挂载、其他用 NFS/Samba 共享；或改用 GFS2/OCFS2 + 集群锁；至少用 ACL 只放通一台 initiator。

## 六、本章要点与练习

要点：

- RAID 解决"盘坏"，LVM 解决"扩容与灵活切分"，iSCSI 解决"远端块设备"。
- LVM 扩容必须"LV + 文件系统"两步，XFS 只能扩不能缩。
- iSCSI 传块不传文件，**同一时刻只允许一个客户端挂载**。
- `fstab` 挂网络盘必须 `_netdev,nofail`。

练习：

1. 用 3 个 loop 设备做 RAID5，算可用容量并与 `df` 对照。
2. 在 VG 上做快照（`lvcreate -s`），改文件后回滚，观察 `dmesg` 提示。
3. 给 iSCSI 开 CHAP（单向 + 双向），验证错误密码时登录被拒。
4. 写一份存储规划：系统盘、数据盘、备份盘分别用什么 RAID 级别、是否上 LVM、为什么。
