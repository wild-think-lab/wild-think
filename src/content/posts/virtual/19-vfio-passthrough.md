---
title: VFIO 直通实战：IOMMU 分组、ACS 与直通后的宿主
description: IOMMU 分组与 ACS 怎么查，vfio-pci 绑定，直通后宿主显卡约束，virsh 与 PVE 配置。
date: 2025-01-09
tags: [虚拟化,GPU,内核]
---

### 起因：把独显直通给虚拟机后，宿主画面黑了、虚拟机里也点不亮

一开始想把一块独立显卡直通给 Windows 虚拟机打游戏，做完配置后宿主显示器直接黑屏，虚拟机设备管理器里显卡带感叹号。顺着查下去才发现，问题不在虚拟机配置，而在宿主侧：IOMMU 没在 BIOS 里打开、显卡和它所在的设备被分在同一组、vfio-pci 没绑上去。本篇按内核参数、分组查看、绑定、ACS 约束、宿主显卡安排和工具配置六步把直通链路讲清；三种 GPU 虚拟化方式的概览放在另一篇 GPU 直通文章里，这里只展开具体配置。

### 内核参数：intel_iommu 与 amd_iommu 怎么开

直通的前提是内核启用 IOMMU。在 GRUB 配置里给内核命令行加参数，Intel 平台：

```
GRUB_CMDLINE_LINUX_DEFAULT="... intel_iommu=on iommu=pt"
```

AMD 平台对应：

```
GRUB_CMDLINE_LINUX_DEFAULT="... amd_iommu=on iommu=pt"
```

`iommu=pt` 表示绕过模式下设备直接直通，减少不使用 DMA 重映射设备的开销；如果有设备不兼容 pt，可以先去掉只保留 `=on` 观察。改完 `update-grub`（Debian/Ubuntu 系）重启。还要确认 BIOS/UEFI 里开启了 VT-d（Intel）或 IOMMU（AMD），只改内核参数不够。

### vfio-pci 绑定与 driver_override，IOMMU 分组怎么查

先定位设备 BDF（总线:设备.功能）和网卡、音频等附属功能：

```bash
lspci -nnk -s 01:00.0
```

查看它属于哪个 IOMMU 分组、同组还有哪些设备：

```bash
for g in /sys/kernel/iommu_groups/*; do
  echo "== $g"; ls "$g/devices"
done
```

直通要求同组设备要么一起直通，要么该组只有这一个设备。绑定方式有两种：启动参数里用 `vfio-pci.ids=10de:1xxx,10de:1xxx` 按设备 ID 绑定；运行时用 `driver_override` 把设备从原驱动解绑再挂到 vfio-pci：

```bash
echo "vfio-pci" > /sys/bus/pci/devices/0000:01:00.0/driver_override
echo 0000:01:00.0 > /sys/bus/pci/drivers/nvidia/unbind 2>/dev/null || true
echo 0000:01:00.0 > /sys/bus/pci/drivers/vfio-pci/bind
```

绑定后用 `lspci -k` 确认 Kernel driver 显示 `vfio-pci`。设备 ID 以 `lspci -nn` 输出为准，不要照抄示例里的厂商号。

### ACS：分组拆不开时的处理

IOMMU 分组由 ACS（Access Control Services）能力决定，有些芯片组下游端口不支持 ACS，多个设备被强行归到一组。组里有网卡、USB 控制器这类不能一起直通的设备时，标准做法是换主板/插槽让显卡独占一组；内核参数 `pcie_acs_override=downstream,multifunction` 可以强制拆分分组，但属于绕过手段，可能影响 DMA 隔离安全性，生产环境要评估风险。

判断能不能拆：先看同组设备清单，再看主板手册该插槽是否直连 CPU PCIe 通道。直连 CPU 的显卡插槽通常更容易独占一组；挂在芯片组下游的端口常和其他设备共组。

### 直通后宿主不能再用这块卡：第二块显卡或核显

显卡一旦绑定 vfio-pci 交给虚拟机，宿主就无法再驱动它，显示器必须接到另一块输出上。常见安排：

- 有核显：显示器接主板视频口，核显供宿主，独显直通虚拟机。
- 双独显：一块留宿主，一块直通。
- 只有一块独显：宿主没有显示输出，只能靠 SSH 远程管理，调试时非常被动。

另外注意 Resizable BAR、显卡 ROM 镜像、音频功能是否一起直通；Windows 虚拟机里显卡驱动安装失败，先回宿主确认 vfio 绑定状态和分组是否干净。

### virsh nodedev-detach 与 PVE hostpci0 配置

libvirt 侧先把设备从宿主 detach，再挂到虚拟机：

```bash
virsh nodedev-list --cap pci
virsh nodedev-detach pci_0000_01_00_0
```

虚拟机 XML 里加 hostdev 设备。PVE 侧在虚拟机配置里加 PCI 设备，典型写法：

```
hostpci0: 01:00,pcie=1,x-vga=1
```

`pcie=1` 用 PCIe 设备槽，`x-vga=1` 标记为主显卡；音频、USB 控制器等附属功能按分组情况一并加上。PVE 也可以在 Web 界面的 Hardware 里添加 PCI Device，勾上 PCI Express 和 Primary GPU。

### 常见报错对照

| 报错/现象 | 根因 | 处理方向 |
| --- | --- | --- |
| IOMMU 未启用 / 设备不可直通 | BIOS 没开 VT-d/IOMMU 或内核参数缺失 | 先开 BIOS 选项，再补内核参数重启 |
| 同组含网卡/USB 控制器 | ACS 不支持，设备被共组 | 换插槽或直连 CPU 通道；ACS override 仅作绕过 |
| lspci 显示仍挂原驱动 | vfio-pci 未绑定成功 | 检查 driver_override、unbind/bind 顺序与设备 ID |
| 宿主黑屏无输出 | 唯一显卡被直通 | 接核显或第二块显卡供宿主 |
| 虚拟机显卡带感叹号 | ROM/BAR 或驱动问题 | 核对 Resizable BAR、ROM 镜像，重装对应驱动 |

### 本章要点

- 直通先开 BIOS 的 VT-d/IOMMU，内核加 intel_iommu=on 或 amd_iommu=on，iommu=pt 按兼容性取舍
- 用 lspci 定位 BDF，查 /sys/kernel/iommu_groups 确认同组设备，vfio-pci 可按 ids 或 driver_override 绑定
- 分组拆不开先看 ACS 与插槽拓扑，ACS override 是安全绕过手段，生产要评估
- 直通后宿主不能再用该卡，必须有核显或第二块显卡接显示器
- libvirt 用 nodedev-detach，PVE 用 hostpci0 配置；报错先回宿主核对分组、绑定和 BAR 状态
