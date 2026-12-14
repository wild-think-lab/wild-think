---
title: 第 53 章 · PXE 批量装机：DHCP + TFTP + HTTP + Kickstart 无人值守（手把手）
module: 进阶篇
summary: 先讲清一台机器"网卡启动"时发生了什么、PXE 为什么必须三件套配合，再一步一步把内核与 initrd 放进 TFTP、让 DHCP 指路、用 HTTP 提供安装源与 ks 文件；最后用 qemu 从网卡启动，完整跑一次无人值守安装，并用 tcpdump 定位"卡在 TFTP"这类故障。
minutes: 115
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker**：PXE 是网络引导 + 系统服务；测试端用 qemu 从网卡启动，不必真机。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky / Alma / CentOS 8+） | `sudo dnf install -y dhcp-server tftp-server syslinux-tftpboot httpd` | 推荐 |
| yum（CentOS 7） | `sudo yum install -y dhcp tftp-server syslinux httpd` | 已 EOL，源要换 vault |
| apt（Ubuntu / Debian） | `sudo apt update && sudo apt install -y isc-dhcp-server tftpd-hpa syslinux-common apache2` | 推荐 |
| 测试端 | `qemu-system-x86`（可无图形） | 不必真机 |

```bash
rpm -q dhcp-server tftp-server httpd 2>/dev/null; dpkg -l | grep -E 'tftpd-hpa|isc-dhcp-server' | head -3
command -v tftp qemu-system-x86_64
# 预期：显示包状态；列出工具路径
```

### 四发行版差异

| 项目 | CentOS 7 | Rocky 9 / CentOS 8+ | Ubuntu / Debian |
| --- | --- | --- | --- |
| TFTP 目录 | `/var/lib/tftpboot` | 同左 | `/srv/tftp` |
| TFTP 服务 | `tftp.socket`（xinetd 式） | `tftp.socket` | `tftpd-hpa` |
| syslinux 文件 | `/usr/share/syslinux/*` | 同左 | `/usr/lib/PXELINUX/*` |
| HTTP 根 | `/var/www/html` | 同左 | `/var/www/html` |
| DHCP 配置 | `/etc/dhcp/dhcpd.conf` | 同左 | 同左 |
| SELinux | `tftpdir_rw_t`、`httpd_sys_content_t` | 同左 | AppArmor |
| 防火墙 | `--add-service={dhcp,tftp,http}` | 同左 | `ufw allow 67/udp,69/udp,80/tcp` |

> **EOL 坑**：CentOS 7 的 `syslinux` 提供 `pxelinux.0`（BIOS 引导），但**新机器多是 UEFI**，需要 `grubx64.efi` + `shimx64.efi`，CentOS 7 的 syslinux 包里没有完整 UEFI 支持，要用 `grub2-efi-x64` 并自己摆目录结构。Rocky 9 起 `syslinux-tftpboot` 把文件直接放 `/var/lib/tftpboot`，路径与旧教程不同。Ubuntu 的 `tftpd-hpa` 默认 `TFTP_DIRECTORY=/srv/tftp`，且 AppArmor 会限制读取其他目录。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一台 PXE 服务器 | 本机即可，网段 `10.40.0.0/24`（本章用 netns 隔离） |
| 安装 ISO | CentOS Stream 9 / Rocky 9 DVD（约 2G） |
| 测试端 | qemu（从网卡启动） |

```bash
free -m | head -2; df -h /var/www | tail -1
sudo mkdir -p /srv/pxe && echo ok
# 预期：内存与磁盘余量；测试目录可建
```

## 一、先弄懂：开机那 30 秒发生了什么

### 四步接力

```text
1) 网卡 PXE ROM 发 DHCP Discover，带 "我是 PXE 客户端" 标记
2) DHCP 回 Offer：给 IP + next-server（TFTP 地址）+ filename（如 pxelinux.0）
3) 客户端用 TFTP 下载 filename，执行它
4) 引导程序再读配置（pxelinux.cfg/default），加载 kernel + initrd，
   内核参数里带 inst.repo=http://… 与 inst.ks=http://…/ks.cfg
```

三件套缺一不可：**DHCP 指路、TFTP 给引导文件、HTTP 给安装源和应答文件**。

### BIOS 与 UEFI 的差别

| 固件 | 引导文件 | 目录 |
| --- | --- | --- |
| BIOS | `pxelinux.0` + `ldlinux.c32` | `/var/lib/tftpboot` |
| UEFI | `shimx64.efi` → `grubx64.efi` + `grub.cfg` | `/var/lib/tftpboot/EFI/BOOT/` |

同一个 DHCP 可以按 `arch` 判断下发不同 `filename`（`option arch` 判断 07 = UEFI）。

### Kickstart 是什么

一个纯文本应答文件：语言、时区、分区、用户、包组、`%post` 脚本。内核参数里 `inst.ks=` 指向它，安装过程就**不再问任何问题**。

## 二、动手 A：把三件套搭起来

### 第 1 步：挂 ISO 并取出内核

```bash
sudo mkdir -p /mnt/iso
sudo mount -o loop,ro /path/to/CentOS-Stream-9-x86_64-dvd.iso /mnt/iso
ls /mnt/iso/images/pxeboot/
# 预期：能看到 vmlinuz 与 initrd.img
```

### 第 2 步：把引导文件放进 TFTP 目录

```bash
TFTP=/var/lib/tftpboot; [ -d "$TFTP" ] || TFTP=/srv/tftp
sudo mkdir -p $TFTP/pxelinux.cfg
sudo cp /usr/share/syslinux/pxelinux.0 /usr/share/syslinux/ldlinux.c32 /usr/share/syslinux/menu.c32 $TFTP/ 2>/dev/null \
  || sudo cp /usr/lib/PXELINUX/pxelinux.0 /usr/lib/syslinux/modules/bios/ldlinux.c32 $TFTP/
sudo cp /mnt/iso/images/pxeboot/vmlinuz /mnt/iso/images/pxeboot/initrd.img $TFTP/
ls $TFTP | head -8
# 预期：pxelinux.0、ldlinux.c32、vmlinuz、initrd.img 都在
```

### 第 3 步：写启动菜单

```bash
sudo tee $TFTP/pxelinux.cfg/default >/dev/null <<'EOF'
default auto
prompt 1
timeout 50

label auto
  menu label ^1) 自动安装 Rocky/CentOS Stream 9
  kernel vmlinuz
  append initrd=initrd.img inst.repo=http://10.40.0.1/iso ks=http://10.40.0.1/ks/ks.cfg ip=dhcp quiet
EOF
sudo cat $TFTP/pxelinux.cfg/default | head -6
# 预期：菜单文件写好，inst.repo 与 ks 指向 HTTP 地址
```

### 第 4 步：配 DHCP 指路

```bash
sudo tee /etc/dhcp/dhcpd.conf >/dev/null <<'EOF'
option domain-name "lab.watcher";
default-lease-time 600;
max-lease-time 7200;
authoritative;

subnet 10.40.0.0 netmask 255.255.255.0 {
  range 10.40.0.100 10.40.0.200;
  option routers 10.40.0.1;
  next-server 10.40.0.1;
  filename "pxelinux.0";
}
EOF
sudo dhcpd -t -cf /etc/dhcp/dhcpd.conf 2>&1 | tail -2
# 预期：语法通过（无 error）
```

UEFI 客户端另加一段（示例）：

```text
class "pxeclients" { match if substring (option vendor-class-identifier, 0, 9) = "PXEClient"; }
if option arch = 00:07 { filename "EFI/BOOT/shimx64.efi"; } else { filename "pxelinux.0"; }
```

### 第 5 步：起 TFTP 并确认能取文件

```bash
sudo systemctl enable --now tftp.socket 2>/dev/null || sudo systemctl enable --now tftpd-hpa
sudo ss -lunp | grep ':69'
echo get pxelinux.0 | tftp 127.0.0.1 2>&1 | head -3; ls -l pxelinux.0 2>/dev/null && rm -f pxelinux.0
# 预期：69/udp 在听；tftp 能下载到 pxelinux.0
```

### 第 6 步：HTTP 提供安装源与 ks

```bash
sudo mkdir -p /var/www/html/iso /var/www/html/ks
sudo mount --bind /mnt/iso /var/www/html/iso
curl -s -o /dev/null -w 'iso=%{http_code}\n' http://127.0.0.1/iso/.treeinfo
sudo systemctl enable --now httpd 2>/dev/null || sudo systemctl enable --now apache2
# 预期：iso=200，说明安装源可访问
```

### 第 7 步：写最小 Kickstart

```bash
sudo tee /var/www/html/ks/ks.cfg >/dev/null <<'EOF'
#version=DEVEL
text
lang en_US.UTF-8
keyboard us
timezone Asia/Shanghai --utc
rootpw --plaintext Watcher#2026
user --name=mizuno --groups=wheel --plaintext --password Watcher#2026
network --bootproto=dhcp --device=link --activate
bootloader --location=mbr
zerombr
clearpart --all --initlabel
part /boot --fstype=xfs --size=1024
part / --fstype=xfs --size=10240
reboot
%packages
@^minimal-environment
vim-enhanced
curl
%end
%post
echo "installed by watcher-pxe at $(date)" > /etc/watcher-built
%end
EOF
sudo chmod 644 /var/www/html/ks/ks.cfg
curl -s -o /dev/null -w 'ks=%{http_code}\n' http://127.0.0.1/ks/ks.cfg
# 预期：ks=200
```

### 第 8 步：隔离网段 + 服务端地址

```bash
sudo ip netns add pxe; sudo ip link add br-pxe type bridge; sudo ip link set br-pxe up
sudo ip addr add 10.40.0.1/24 dev br-pxe
# 生产就是把 br-pxe 换成真实网卡/网桥；实验用桥 + netns 客户端或 qemu tap
ip -4 addr show br-pxe | grep inet
# 预期：10.40.0.1/24 已配
```

### 第 9 步：用 qemu 从网卡启动

```bash
sudo qemu-system-x86_64 -m 2048 -netdev tap,id=n1,br=br-pxe,ifname=tap-pxe,script=no,downscript=no \
  -device virtio-net-pci,netdev=n1 -boot n -nographic -serial mon:stdio 2>&1 | head -20
# 预期：出现 PXELINUX 菜单与内核加载日志，之后进入自动安装
# 无 KVM 时加 -accel tcg（很慢，仅看前几十行日志即可）
```

### 第 10 步：抓包定位"下不到引导文件"

```bash
sudo timeout 20 tcpdump -ni br-pxe 'port 67 or port 68 or port 69' -c 20 2>/dev/null | tail -8
# 预期：能看到 DHCP Offer（含 next-server/filename）与 TFTP RRQ 请求；
#       若只有 Discover 没有 Offer → DHCP 没监听该网段；有 RRQ 没 DATA → tftp 目录/权限问题
```

## 三、动手 B：无人值守验收与 UEFI

### 第 11 步：验证安装结果（装完后）

```bash
# 在装好的机器上（或 qemu 里）执行：
# cat /etc/watcher-built; id mizuno; lsblk
echo "预期：/etc/watcher-built 存在，mizuno 用户存在，分区与 ks 一致"
```

### 第 12 步：补 UEFI 引导

```bash
sudo mkdir -p /var/lib/tftpboot/EFI/BOOT
sudo cp /mnt/iso/EFI/BOOT/grubx64.efi /mnt/iso/EFI/BOOT/shimx64.efi /var/lib/tftpboot/EFI/BOOT/ 2>/dev/null
sudo cp /mnt/iso/EFI/BOOT/grub.cfg /var/lib/tftpboot/EFI/BOOT/grub.cfg 2>/dev/null || echo "需手写 grub.cfg"
ls /var/lib/tftpboot/EFI/BOOT
# 预期：shimx64.efi、grubx64.efi、grub.cfg 就位
```

## 四、判据表（做完逐条对）

| 判据 | 命令 | 通过标准 |
| --- | --- | --- |
| DHCP 语法 | `dhcpd -t` | 无 error |
| TFTP 可取 | `tftp 127.0.0.1` get | 下载成功 |
| 安装源可访问 | `curl /iso/.treeinfo` | 200 |
| ks 可访问 | `curl /ks/ks.cfg` | 200 |
| 引导文件齐 | `ls tftpboot` | pxelinux.0 + vmlinuz + initrd |
| 客户端能引导 | qemu `-boot n` | 出现 PXELINUX 菜单 |
| 抓到 DORA | `tcpdump` | 有 Offer 且含 next-server |
| 自动装完 | 装后 `cat /etc/watcher-built` | 文件存在 |

## 五、五个坑（现象 → 原因 → 处置）

1. **客户端拿到 IP，但一直 `TFTP timeout`**
   现象：DHCP 成功，卡在下载引导文件。
   原因：`next-server`/`filename` 没配、TFTP 未启动、防火墙挡 69/udp、SELinux 不让读目录。
   处置：`ss -lunp | grep 69`；`firewall-cmd --add-service=tftp`；`chcon -R -t tftpdir_rw_t /var/lib/tftpboot`；`tcpdump port 69` 看有没有 RRQ。

2. **菜单出来了，但内核启动后报 `inst.repo` 无法访问**
   现象：进入安装程序后提示仓库不可达。
   原因：HTTP 没起、ISO 没 bind 到 web 根、或客户端网段到服务器不通。
   处置：在客户端环境 `curl http://服务器/iso/.treeinfo`；确认 `mount --bind` 还在；检查防火墙 80。

3. **UEFI 机器看不到菜单**
   现象：BIOS 机器正常，新机器直接进硬盘。
   原因：DHCP 只发了 `pxelinux.0`，UEFI 需要 `shimx64.efi`。
   处置：按 `option arch` 分流；确认 `EFI/BOOT/` 目录与文件齐全；`grub.cfg` 里路径要对。

4. **ks 里的分区把数据盘也清了**
   现象：装完发现另一块盘被格式化。
   原因：`clearpart --all` 会清所有盘。
   处置：改成 `clearpart --drives=sda --all` 或 `--none` + 精确 `part`；生产先用 `--dry-run` 思路核对盘符。

5. **多台机器同时装，DHCP 发重了地址**
   现象：两台机器 IP 冲突。
   原因：租约文件被清、或有两台 DHCP。
   处置：保留 `dhcpd.leases`；同网段只保留一台 DHCP；用 `fixed-address` 给服务器类设备。

## 六、本章要点与练习

要点：

- PXE = DHCP 指路 + TFTP 送引导 + HTTP 送安装源与 ks。
- BIOS 用 `pxelinux.0`，UEFI 用 `shimx64.efi`，同一个 DHCP 按 arch 分流。
- 无人值守的关键是 `inst.ks=`，ks 里最危险的是 `clearpart --all`。
- 排障顺序：DHCP 有没有 Offer → TFTP 有没有 DATA → HTTP 能不能取到 repo/ks。

练习：

1. 把 ks 改成"装完自动配静态 IP 并注册到 CMDB"（`%post` 里 curl 上报）。
2. 加一个"救援模式"菜单项（`inst.rescue`），说明什么时候用。
3. 用 `option arch` 同时支持 BIOS 与 UEFI，抓包确认两种客户端拿到的 filename 不同。
4. 写一份批量装机 SOP：镜像更新、ks 版本管理、装机后校验、失败重装。
