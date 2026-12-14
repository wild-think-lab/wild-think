---
title: 第 50 章 · KVM 虚拟化：装 libvirt、建虚机、桥接网络与快照（手把手）
module: 进阶篇
summary: 先讲清 KVM 与 QEMU、libvirt 的分工，以及桥接与 NAT 的差别，再一步一步检查虚拟化支持、装 libvirt、用 qcow2 造磁盘、用 virt-install 起一台虚机；然后配 br0 让虚机"和物理机同网段"、做快照与回滚、限额 CPU 与磁盘、设置开机自启。
minutes: 110
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker**：KVM 是内核模块 + QEMU 进程，libvirt 只是管理层；本章不碰任何容器。
> **硬件要求**：物理机的 VT-x/AMD-V 已开启；在云主机里做实验需要宿主开启嵌套虚拟化，否则 `/dev/kvm` 不存在，只能用 `qemu -accel tcg`（慢，不建议）。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky / Alma / CentOS 8+） | `sudo dnf install -y qemu-kvm libvirt virt-install libguestfs-tools` | 推荐 |
| yum（CentOS 7） | `sudo yum install -y qemu-kvm libvirt virt-install libguestfs-tools` | 已 EOL，源要换 vault |
| apt（Ubuntu / Debian） | `sudo apt update && sudo apt install -y qemu-system-x86 libvirt-daemon-system virtinst` | 推荐 |
| 图形化 | 再加 `virt-manager` | 有桌面环境时方便 |

```bash
egrep -c '(vmx|svm)' /proc/cpuinfo
ls -l /dev/kvm 2>/dev/null || echo "无 /dev/kvm（BIOS 未开或未嵌套虚拟化）"
systemctl is-active libvirtd 2>/dev/null
# 预期：CPU 标志数 > 0；有 /dev/kvm；libvirtd 可能未装/未启动
```

### 四发行版差异

| 项目 | CentOS 7 | Rocky 9 / CentOS 8+ | Ubuntu / Debian |
| --- | --- | --- | --- |
| 虚拟化包 | `qemu-kvm` | `qemu-kvm`（`qemu-kvm-core`） | `qemu-system-x86` |
| 管理服务 | `libvirtd` | `virtqemud` + `libvirtd`（模块化） | `libvirtd` |
| 默认网络 | `default` NAT 192.168.122.0/24 | 同左 | 同左 |
| 存储池 | `/var/lib/libvirt/images` | 同左 | 同左 |
| 防火墙 | `libvirt` zone/服务 | 同左 | ufw 一般无需额外放行 |
| 强制访问控制 | SELinux `svirt` | 同左 | AppArmor |

> **EOL 坑**：CentOS 7 的 `libvirtd` 是单体守护进程，`systemctl start libvirtd` 即可；Rocky 9 拆成 `virtqemud.socket` 等模块化服务，只起 `libvirtd` 也能用但会有告警。CentOS 7 默认 `qemu-kvm` 无 `virtio-blk` 多队列支持，盘性能差一截。Ubuntu 的 AppArmor 会给 `/var/lib/libvirt/images` 之外的自定义镜像路径加限制，镜像放错目录会报 permission denied，需要改 profile 或把镜像放到默认路径。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一台支持虚拟化的 Linux | 能 `sudo`，内存 ≥ 4G |
| 一个安装源 | ISO 或 cloud image（本章两条路都给） |
| 网络 | 一个能桥接的物理网卡（如 `eth0`） |

```bash
free -m | head -2; df -h /var/lib/libvirt 2>/dev/null | tail -1 || df -h / | tail -1
ip -4 -o addr show | awk '{print $2, $4}' | head -5
# 预期：内存/磁盘余量；列出网卡与地址（记下要做桥接的那块）
```

## 一、先弄懂：KVM、QEMU、libvirt 各干什么

### 三层分工

```text
KVM     = 内核模块，提供 CPU 虚拟化（vmx/svm）与内存映射，本身不是完整虚拟机
QEMU    = 用户态进程，模拟设备（磁盘、网卡、VGA），一台虚机 = 一个 qemu 进程
libvirt = 管理层，统一 API/XML 定义，管网络、存储池、快照、开机自启（virsh/virt-install）
```

所以"装 KVM"实际装的是 `qemu-kvm` + `libvirt`；`virsh list` 看到的是 libvirt 里的域（domain）。

### 网络：NAT 还是桥接

| 模式 | 虚机 IP | 外部能否直接访问 | 适用 |
| --- | --- | --- | --- |
| NAT（default） | 192.168.122.x，由 libvirt 的 dnsmasq 发 | 不能，需端口转发 | 本地实验、上网即可 |
| 桥接（br0） | 与物理机同网段 | 能，像一台独立机器 | 要当服务器用 |
| 隔离 | 仅虚机之间 | 不能 | 安全实验 |

桥接的本质是**把物理网卡挂到网桥上**，虚机 vnet 也挂上去，交换机看到的就是两个独立 MAC。

### 磁盘格式

| 格式 | 特点 | 用途 |
| --- | --- | --- |
| qcow2 | 稀疏、支持快照、可压缩 | 默认首选 |
| raw | 性能略好、不支持快照 | 追求 IO 时可选 |

`qemu-img info` 能看 `virtual size`（虚机看到的容量）与 `disk size`（实际占用），两者差很多是正常的（稀疏文件）。

## 二、动手 A：起第一台虚机（NAT）

### 第 1 步：装并启动 libvirt

```bash
sudo systemctl enable --now libvirtd 2>/dev/null || sudo systemctl enable --now virtqemud.socket
systemctl is-active libvirtd 2>/dev/null || systemctl is-active virtqemud
sudo virsh net-list --all
# 预期：libvirt 运行；net-list 里有 default（可能 inactive）
```

### 第 2 步：启动默认 NAT 网络

```bash
sudo virsh net-start default 2>/dev/null || echo "已启动"
sudo virsh net-autostart default
sudo virsh net-list
sudo ip -4 addr show virbr0 | grep inet
# 预期：default active；virbr0 上有 192.168.122.1/24
```

### 第 3 步：造 qcow2 磁盘

```bash
sudo qemu-img create -f qcow2 /var/lib/libvirt/images/watcher01.qcow2 10G
sudo qemu-img info /var/lib/libvirt/images/watcher01.qcow2 | grep -E 'virtual size|disk size|file format'
# 预期：virtual size 10 GiB，disk size 很小（稀疏），格式 qcow2
```

### 第 4 步：用 cloud image 起一台（最快，不用装系统）

```bash
cd /var/lib/libvirt/images
sudo curl -sSLO https://cloud.centos.org/centos/9-stream/x86_64/images/CentOS-Stream-GenericCloud-9-latest.x86_64.qcow2 2>/dev/null \
  || sudo curl -sSLO https://cloud-images.ubuntu.com/jammy/current/jammy-server-cloudimg-amd64.img
ls -lh *.qcow2 *.img 2>/dev/null | tail -2
# 预期：下载到一个 cloud 镜像（几十到几百 MB）
```

### 第 5 步：写 cloud-init 并注入（免交互登录）

```bash
cat > /tmp/user-data <<'EOF'
#cloud-config
users:
  - name: mizuno
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    ssh_authorized_keys:
      - __PUBKEY__
ssh_pwauth: false
EOF
PUB=$(cat ~/.ssh/id_ed25519.pub 2>/dev/null || cat ~/.ssh/id_rsa.pub 2>/dev/null)
[ -n "$PUB" ] && sed -i "s#__PUBKEY__#$PUB#" /tmp/user-data || echo "无公钥：先 ssh-keygen 生成"
printf 'instance-id: watcher01\nlocal-hostname: watcher01\n' > /tmp/meta-data
# 预期：user-data 里已替换为你的公钥（或提示先生成）
```

### 第 6 步：virt-install 起虚机

```bash
IMG=$(ls /var/lib/libvirt/images/*.qcow2 /var/lib/libvirt/images/*.img 2>/dev/null | grep -v watcher01 | head -1)
sudo cp "$IMG" /var/lib/libvirt/images/watcher01-root.qcow2
sudo virt-install --name watcher01 --memory 2048 --vcpus 2 \
  --disk path=/var/lib/libvirt/images/watcher01-root.qcow2,format=qcow2,bus=virtio \
  --disk path=/var/lib/libvirt/images/watcher01-seed.iso,device=cdrom \
  --network network=default,model=virtio \
  --import --os-variant detect=on --noautoconsole 2>&1 | tail -5
# 预期：输出 "Domain creation completed"（seed.iso 不存在会失败，可先跳过 cloud-init，用默认镜像密码）
```

没有 cloud-init 种子盘时，用 ISO 安装更直观：

```bash
# sudo virt-install --name watcher02 --memory 2048 --vcpus 2 \
#   --disk /var/lib/libvirt/images/watcher02.qcow2,format=qcow2 \
#   --cdrom /var/lib/libvirt/images/CentOS-9-x86_64-dvd.iso \
#   --network network=default --graphics vnc,listen=0.0.0.0 --noautoconsole
echo "ISO 路线：用 virt-viewer 或 VNC 连 console 完成安装"
# 预期：打印提示；安装完成后 virsh list 能看到 running
```

### 第 7 步：看虚机状态与 IP

```bash
sudo virsh list --all
sudo virsh dominfo watcher01 | head -12
sudo virsh domifaddr watcher01 2>/dev/null || sudo virsh net-dhcp-leases default
# 预期：running；dominfo 显示 vCPU/内存；domifaddr 或租约表给出 192.168.122.x
```

### 第 8 步：进控制台（无 SSH 时的救命通道）

```bash
sudo virsh console watcher01
# 预期：进入串口控制台；退出按 Ctrl + ]
# 若无输出，说明镜像未配 console=ttyS0，改用 virt-viewer 或 SSH
```

## 三、动手 B：桥接、快照与限额

### 第 9 步：做 br0 桥接（让虚机与物理机同网段）

```bash
# 用 nmcli 建桥（RHEL 系；Debian 用 /etc/network/interfaces 或 netplan）
sudo nmcli con add type bridge ifname br0 con-name br0 2>/dev/null
sudo nmcli con add type bridge-slave ifname eth0 master br0 2>/dev/null
sudo nmcli con mod br0 ipv4.method manual ipv4.addresses 10.30.0.10/24 ipv4.gateway 10.30.0.1 ipv4.dns 10.30.0.1 2>/dev/null
sudo nmcli con up br0 2>/dev/null
ip -4 addr show br0 | grep inet; bridge link show 2>/dev/null | head -3
# 预期：br0 拿到 10.30.0.10；eth0 显示为 bridge slave
```

> **警告**：桥接会短暂中断网络，远程操作前先确认有带外/控制台可用；网卡名与地址按实际环境替换，别照抄。

### 第 10 步：让虚机用桥接网卡并做快照

```bash
sudo virsh detach-interface watcher01 --type network --config 2>/dev/null
sudo virsh attach-interface watcher01 --type bridge --source br0 --model virtio --config
sudo virsh reboot watcher01 2>/dev/null || sudo virsh start watcher01
sudo virsh domiflist watcher01
# 预期：接口类型为 bridge，source br0

sudo virsh snapshot-create-as watcher01 snap-before-change "改动前基线"
sudo virsh snapshot-list watcher01
# 预期：快照列表出现 snap-before-change
sudo virsh snapshot-revert watcher01 snap-before-change
# 预期：回滚成功（虚机会回到快照状态，当前改动丢失）
```

### 第 11 步：限额与开机自启

```bash
sudo virsh setmem watcher01 1536M --live 2>/dev/null; sudo virsh dominfo watcher01 | grep -i 'memory'
sudo virsh setvcpus watcher01 1 --live 2>/dev/null; sudo virsh dominfo watcher01 | grep -i 'CPU(s)'
sudo virsh autostart watcher01
sudo virsh dominfo watcher01 | grep -i autostart
# 预期：内存/CPU 变化生效（需 guest 支持热插拔）；Autostart 为 enable
```

### 第 12 步：回收与清理

```bash
sudo virsh shutdown watcher01; sleep 5; sudo virsh list --all | grep watcher01
sudo qemu-img info /var/lib/libvirt/images/watcher01.qcow2 | grep 'disk size'
sudo virt-sparsify --in-place /var/lib/libvirt/images/watcher01.qcow2 2>/dev/null || echo "virt-sparsify 未装，物理占用不会自动回收"
# 预期：虚机 shut off；sparsify 后 disk size 下降（删除过大量文件的镜像才明显）
```

## 四、判据表（做完逐条对）

| 判据 | 命令 | 通过标准 |
| --- | --- | --- |
| 硬件支持 | `ls /dev/kvm` | 设备存在 |
| libvirt 在跑 | `systemctl is-active libvirtd` | `active` |
| NAT 网络 | `virsh net-list` | default active |
| 虚机运行 | `virsh list` | running |
| 拿到 IP | `virsh domifaddr` | 有 192.168.122.x |
| 控制台可用 | `virsh console` | 能进系统 |
| 桥接生效 | `virsh domiflist` | type bridge / br0 |
| 快照可回滚 | `virsh snapshot-list` + revert | 有快照且能恢复 |
| 开机自启 | `virsh dominfo \| grep Autostart` | enable |

## 五、五个坑（现象 → 原因 → 处置）

1. **`virt-install` 报 `Failed to connect socket to '/var/run/libvirt/libvirt-sock'`**
   现象：命令连不上 libvirt。
   原因：`libvirtd` 没启动，或当前用户不在 `libvirt` 组（非 root 时）。
   处置：`systemctl enable --now libvirtd`；`sudo usermod -aG libvirt $USER` 后重新登录。

2. **虚机起不来：`KVM: not found` 或极慢**
   现象：日志提示无 KVM 加速。
   原因：BIOS 未开 VT-x/AMD-V，或在云主机里未开嵌套虚拟化（`kvm_intel nested=1`）。
   处置：物理机进 BIOS 开启；云主机换支持嵌套的实例规格；临时用 `--virt-type qemu` 跑（很慢，仅验证流程）。

3. **桥接后宿主机断网，SSH 掉了**
   现象：配完 br0 就失联。
   原因：把物理网卡当 slave 后，原 IP 还在网卡上未迁移到 br0，或网关/DNS 没配到 br0。
   处置：带外控制台登录；`nmcli con mod br0 ipv4...` 配全；确认 `eth0` 上不再有 IP；必要时 `nmcli con down/up`。

4. **磁盘满了，删文件也不释放**
   现象：虚机里删了大量文件，`du` 下降但宿主机 `df` 不降。
   原因：qcow2 是稀疏分配，删除不会自动回收块。
   处置：`virt-sparsify --in-place`；或定期 `fstrim`（虚机内）+ 磁盘加 `discard=unmap`。

5. **自定义镜像目录虚机起不来（permission denied）**
   现象：镜像放到 `/data/images` 后启动失败。
   原因：SELinux 标签不是 `virt_image_t`，或 Ubuntu 的 AppArmor 限制路径。
   处置：`semanage fcontext -a -t virt_image_t "/data/images(/.*)?" && restorecon -Rv /data/images`；Ubuntu 把镜像放回默认目录或改 AppArmor profile。

## 六、本章要点与练习

要点：

- KVM 是内核能力，QEMU 是进程，libvirt 是管理层，三者别混。
- NAT 适合实验，桥接适合当服务器；桥接会短暂断网，远程操作要留后路。
- qcow2 稀疏 + 支持快照，删除文件不会自动回收宿主机空间。
- 快照是"回滚点"，不是备份（同一存储坏了就一起没）。

练习：

1. 用 ISO 完整装一台 CentOS Stream 9，配好静态 IP 并 SSH 登录。
2. 给虚机加一块 5G 数据盘（`virsh attach-disk`），在虚机内分区挂载。
3. 写一个脚本：批量创建 3 台虚机（名称/内存/IP 从列表读），并 `autostart`。
4. 对比 KVM 与容器：隔离性、启动速度、资源开销、适用场景各写 3 条。
