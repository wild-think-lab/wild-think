---
title: KVM 与 libvirt：不用面板管理虚拟机
description: KVM 命令行日常管理、磁盘镜像创建转换、网桥与 NAT 网络、建机参数与串口登录，以及快照和磁盘合并的边界。
date: 2023-04-20
tags: [KVM,虚拟化,Linux]
---

### 起因：面板连不上，只剩 shell 还得把虚拟机救回来

虚拟化面板日常点几下很方便，但面板服务故障、浏览器进不去或网络受限时，真正能把机器救回来的还是命令行。KVM 与 libvirt 提供了一套不依赖面板的管理方式：用 virsh 查状态、看配置、启停机器，用 qemu-img 管理磁盘镜像，用 virt-install 建机。本文按日常命令、磁盘、网络、建机登录和快照边界的顺序整理，让人在没有面板时也能把虚拟机管住。

### virsh 常用子命令：list、dominfo、dumpxml、define

virsh 是 libvirt 的命令行入口。`list --all` 列出所有机器及状态，运行、关机、暂停一目了然；`dominfo` 查看单机概要，包括 CPU、内存、状态与 Id；`dumpxml` 导出机器的 XML 配置，是排查设备、网卡、磁盘挂载的依据；`define` 把一份 XML 登记为持久化机器，`undefine` 则取消登记。注意 `destroy` 是强制断电，不是删除；删除机器要 undefine，加 `--remove-all-storages` 才一并删磁盘。

```bash
virsh list --all
virsh dominfo web01
virsh dumpxml web01 > web01.xml
virsh define web01.xml
virsh shutdown web01
virsh destroy web01
```

```bash
virsh start web01
virsh reboot web01
virsh suspend web01
virsh resume web01
virsh domblklist web01
virsh domiflist web01
```

配置改动优先编辑 XML 或用 `virsh edit`，改完重新 define 生效。日常排错先 list 确认状态，再 dominfo 看资源，dumpxml 核对设备与网络配置，不要凭记忆判断机器结构。

### qemu-img 创建与转换磁盘

磁盘镜像用 qemu-img 管理。`create` 按格式创建 qcow2 或 raw 镜像；`info` 查看镜像大小、格式与 backing file；`convert` 在格式之间转换，也能把稀疏镜像转成固定大小。qcow2 支持快照与稀疏分配，raw 性能直接但不支持内部快照。创建时指定容量与格式，挂载前确认路径与权限。

```bash
qemu-img create -f qcow2 /var/lib/libvirt/images/web01.qcow2 40G
qemu-img info /var/lib/libvirt/images/web01.qcow2
qemu-img convert -f qcow2 -O raw web01.qcow2 web01.raw
```

转换与扩容前先备份原镜像，扩容磁盘还要在客户机内扩展文件系统。镜像链上 backing file 不能随意移动，否则快照与差分盘会找不到底层。磁盘驱动优先选 virtio，IO 性能比 IDE 或模拟网卡高一个量级。

### br0 网桥与 NAT 网络

libvirt 网络分网桥与 NAT 两类。网桥把虚拟机接到宿主机物理网卡所在的局域网，虚机与宿主机同网段，局域网可直接访问，适合对外提供服务的服务器；NAT 是默认私有段，虚机通过宿主机地址转发出网，开箱即用，适合测试与开发机，外部访问需要配端口转发。

| 网络模式 | IP 特征 | 适用场景 |
| --- | --- | --- |
| 网桥 br0 | 与宿主机同网段，局域网可见 | 服务器、需对外提供服务的虚机 |
| NAT default | 192.168.122.x 私有段，经宿主机转发 | 测试机、开发机、临时实验 |
| 隔离网络 | 不接外部网络，仅虚机互通 | 内部实验、安全隔离环境 |
| 桥接加 VLAN | 接入指定虚拟局域网，与宿主机同段 | 多网段隔离的生产虚机 |

```yaml
network:
  version: 2
  renderer: networkd
  ethernets:
    enp1s0:
      dhcp4: no
  bridges:
    br0:
      interfaces: [enp1s0]
      addresses: [192.168.1.20/24]
      gateway4: 192.168.1.1
```

网桥配置改动会影响宿主机网络，远程操作前要准备好控制台或救援通道，避免改断后连不回来。NAT 端口转发写进 libvirt hook 或防火墙规则并持久化，重启后不丢失。

### virt-install 建机参数与 virsh console 串口

`virt-install` 一条命令完成建机，关键参数包括名称、内存、vCPU、磁盘路径与格式、网络模式、系统类型、安装介质与显示方式。`--os-variant` 决定默认设备与时钟配置，可通过 `virt-install --osinfo list` 查询；`--noautoconsole` 让命令直接返回，不挂在控制台上；磁盘与网卡尽量指定 virtio 驱动。

```bash
virt-install \
  --name web01 \
  --memory 4096 --vcpus 2 \
  --disk path=/var/lib/libvirt/images/web01.qcow2,size=40,format=qcow2,bus=virtio \
  --network bridge=br0,model=virtio \
  --os-variant ubuntu24.04 \
  --cdrom /iso/ubuntu-24.04.iso \
  --graphics vnc,listen=127.0.0.1 \
  --console pty,target_type=serial \
  --noautoconsole
```

VNC 只绑本机时，用 SSH 隧道转发端口再连客户端。串口登录用 `virsh console web01`，退出按 Ctrl 加右方括号；进不去通常是客户机没配串口或 XML 缺 serial 设备，已装好的机器可通过 `virsh edit` 在 devices 段补上串口配置。

### 快照与 blockcommit 的边界

快照是同一台机器在某个时间点的状态，存在同一个 qcow2 镜像内，可回退到升级或变更前。但快照链越长，读性能越差，每次读取都要沿链式回溯；长期依赖快照不是可靠备份，正式做法是克隆或镜像备份。`blockcommit` 把差分盘的数据合并回底层盘，用于收敛快照链，避免链无限增长。

```bash
virsh snapshot-create-as web01 before-upgrade --description "升级前"
virsh snapshot-list web01
virsh snapshot-revert web01 before-upgrade
virsh snapshot-delete web01 before-upgrade
```

快照回退会丢弃快照之后的写入，操作前确认没有需要保留的数据。克隆一台新机器后，必须改主机名、IP、machine-id 与 SSH host key，否则同网段出现 IP/MAC 冲突，SSH 报 host key 变更。blockcommit 合并时核对底层盘与差分盘关系，合并完成再删除对应快照，不要在链未收敛前盲目删盘。

建机前确认 CPU 虚拟化已开启、kvm 模块加载，安装 qemu-kvm 与 libvirt 套件并启用守护进程；镜像路径、存储池权限与网桥状态先核对，避免 virt-install 中途报错。环境检查可依次查看 cpuinfo 虚拟化标记、已加载模块与 virsh 版本，确认宿主机具备创建虚机的条件。

### 本章要点

- virsh 用 list、dominfo、dumpxml、define 完成状态查询、信息核对、配置导出与登记。
- qemu-img 负责创建、查看与转换磁盘，扩容后还要在客户机内扩展文件系统。
- 网桥同网段对外可见，NAT 私有段转发出网，改网桥前先准备救援通道。
- virt-install 按名称、资源、磁盘、网络、系统介质参数建机，串口经 virsh console 登录。
- 快照不是长期备份，blockcommit 用于收敛差分链，克隆后必须重做主机标识与密钥。
