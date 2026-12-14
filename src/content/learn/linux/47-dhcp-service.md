---
title: 第 47 章 · DHCP 服务：自动发地址、保留 IP 与中继（手把手）
module: 进阶篇
summary: 先讲清 DORA 四步和 67/68 端口谁在广播，再一步一步装 dhcpd、写 subnet 与 range、指定监听网卡、用 netns 造一个"真客户端"验证拿到地址；然后加固定保留地址、看租约文件，最后用 relay 说明跨网段为什么必须转发。
minutes: 95
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker**：dhcpd 是系统服务；本章用 `ip netns` 造一个虚拟客户端，不污染你现有网络。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky / Alma / CentOS 8+） | `sudo dnf install -y dhcp-server` | 推荐（RHEL 8+ 包名变了） |
| yum（CentOS 7） | `sudo yum install -y dhcp` | 已 EOL，源要换 vault |
| apt（Ubuntu / Debian） | `sudo apt update && sudo apt install -y isc-dhcp-server` | 推荐 |
| Kea（新版替代） | `sudo dnf install -y kea` / `sudo apt install -y kea-dhcp4-server` | 新部署、要 JSON 配置 |

```bash
rpm -q dhcp-server dhcp 2>/dev/null; dpkg -l | grep -E 'isc-dhcp-server|kea-dhcp4' | head -3
command -v dhcpd || echo "dhcpd 未装"
# 预期：显示包状态；未装时打印提示
```

### 四发行版差异

| 项目 | CentOS 7 | Rocky 9 / CentOS 8+ | Ubuntu / Debian |
| --- | --- | --- | --- |
| 包名 | `dhcp` | `dhcp-server` | `isc-dhcp-server` |
| 主配置 | `/etc/dhcp/dhcpd.conf` | 同左 | 同左 |
| 监听网卡 | `/etc/sysconfig/dhcpd` 的 `DHCPDARGS` | 同左 | `/etc/default/isc-dhcp-server` 的 `INTERFACESv4` |
| 服务名 | `dhcpd` | `dhcpd` | `isc-dhcp-server` |
| 租约文件 | `/var/lib/dhcpd/dhcpd.leases` | 同左 | `/var/lib/dhcp/dhcpd.leases` |
| 防火墙 | `firewall-cmd --add-service=dhcp` | 同左 | `ufw allow 67/udp` |
| SELinux | `dhcpd_t` 可写租约 | 同左 | AppArmor profile |

> **EOL 坑**：CentOS 7 的 `dhcp` 包是 4.2.5，配置与新版基本一致，但 `dhcpd.service` 默认读 `/etc/sysconfig/dhcpd`，**不写 `DHCPDARGS` 就会在所有网卡上监听**，很容易给不该发的网段发地址。Ubuntu 22.04 的 `isc-dhcp-server` 安装时若不写 `INTERFACESv4` 会直接启动失败（报 `Not configured to listen on any interfaces`），这不是配置错，是漏了这一步。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一台 Linux | 能 `sudo`，本章假设服务端网卡 `eth0` 为 `10.20.0.1/24` |
| 一个隔离测试网段 | 本章用 netns + veth 造 `10.20.0.0/24`，不影响真实网络 |
| 测试客户端 | netns 里的 `dhclient` |

```bash
ip -4 -o addr show | awk '{print $2, $4}'
ip netns list 2>/dev/null || echo "暂无 netns（后面会建）"
# 预期：打印现有地址；netns 为空是正常的
```

## 一、先弄懂：DORA 四步与广播

### 四步握手

| 步骤 | 谁发 | 目的 | 目标地址 |
| --- | --- | --- | --- |
| Discover | 客户端 | "有人能给我地址吗" | 255.255.255.255 |
| Offer | 服务端 | "这个地址给你" | 广播/单播 |
| Request | 客户端 | "我要这个地址" | 广播 |
| Ack | 服务端 | "确认，租约生效" | 广播/单播 |

端口：服务端 **67/udp**，客户端 **68/udp**。因为客户端还没有 IP，**全靠广播**——这就是"DHCP 不能跨路由器"的根源。

### 跨网段必须靠 relay

```text
客户端 --广播--> 本网段路由器（dhcp relay，giaddr=本网段IP）
             --> 单播到 DHCP 服务器 67/udp
服务器根据 giaddr 判断该发哪个 subnet 的地址
```

所以"总部一台 DHCP、分部拿不到地址"，差的不是服务器，是分部的 relay（`dhcrelay` 或三层设备上的 `ip helper-address`）。

### 租约与保留

| 概念 | 配置 | 说明 |
| --- | --- | --- |
| 地址池 | `range 10.20.0.100 10.20.0.200;` | 只在这个范围发 |
| 租期 | `default-lease-time 3600;` / `max-lease-time 7200;` | 到期前客户端续租 |
| 网关/DNS | `option routers` / `option domain-name-servers` | 发下去的关键选项 |
| 固定保留 | `host printer { hardware ethernet …; fixed-address …; }` | 按 MAC 固定 |

## 二、动手 A：起一个能发地址的 DHCP

### 第 1 步：造隔离测试网段（不动真实网络）

```bash
sudo ip netns add dhcp-client
sudo ip link add veth-srv type veth peer name veth-cli
sudo ip link set veth-cli netns dhcp-client
sudo ip addr add 10.20.0.1/24 dev veth-srv && sudo ip link set veth-srv up
sudo ip netns exec dhcp-client ip link set veth-cli up
sudo ip netns exec dhcp-client ip link set lo up
ip -4 addr show veth-srv | grep inet
# 预期：veth-srv 上有 10.20.0.1/24；客户端侧此时还没有地址
```

### 第 2 步：写 dhcpd.conf（先备份）

```bash
sudo cp -a /etc/dhcp/dhcpd.conf /etc/dhcp/dhcpd.conf.bak.$(date +%F) 2>/dev/null || true
sudo tee /etc/dhcp/dhcpd.conf >/dev/null <<'EOF'
option domain-name "watcher.lan";
option domain-name-servers 10.20.0.1;
default-lease-time 3600;
max-lease-time 7200;
authoritative;

subnet 10.20.0.0 netmask 255.255.255.0 {
  range 10.20.0.100 10.20.0.150;
  option routers 10.20.0.1;
  option subnet-mask 255.255.255.0;
  option broadcast-address 10.20.0.255;
}
EOF
sudo dhcpd -t -cf /etc/dhcp/dhcpd.conf 2>&1 | tail -3
# 预期：无输出或仅提示 "Internet Systems Consortium DHCP Server"，表示语法通过
```

### 第 3 步：限定监听网卡

```bash
# RHEL 系
echo 'DHCPDARGS=veth-srv' | sudo tee /etc/sysconfig/dhcpd >/dev/null 2>&1 || true
# Debian 系
sudo sed -i 's/^INTERFACESv4=.*/INTERFACESv4="veth-srv"/' /etc/default/isc-dhcp-server 2>/dev/null || true
grep -h 'DHCPDARGS\|INTERFACESv4' /etc/sysconfig/dhcpd /etc/default/isc-dhcp-server 2>/dev/null
# 预期：能看到 veth-srv 这一行（不同发行版文件不同，有一个即可）
```

**必须在配置里显式指定网卡**，否则它会尝试在所有网卡上服务，误发地址是生产事故。

### 第 4 步：启动并确认它在听

```bash
sudo systemctl enable --now dhcpd 2>/dev/null || sudo systemctl enable --now isc-dhcp-server
systemctl is-active dhcpd 2>/dev/null || systemctl is-active isc-dhcp-server
sudo ss -lunp | grep ':67'
# 预期：active；67/udp 有 dhcpd 监听
```

`failed` 时看 `journalctl -u dhcpd -n 30`：常见是 `No subnet declaration for ...`（网卡地址不在任何 subnet 里）。

### 第 5 步：放行防火墙与 SELinux

```bash
sudo firewall-cmd --permanent --add-service=dhcp 2>/dev/null && sudo firewall-cmd --reload 2>/dev/null
getenforce 2>/dev/null || echo "无 SELinux"
sudo semanage port -l 2>/dev/null | grep '^dhcp' | head -2
# 预期：防火墙服务列表含 dhcp；SELinux 已把 67/udp 归 dhcp_port_t
```

### 第 6 步：用真客户端拿一次地址

```bash
sudo ip netns exec dhcp-client dhclient -v veth-cli 2>&1 | tail -6
sudo ip netns exec dhcp-client ip -4 addr show veth-cli | grep inet
sudo ip netns exec dhcp-client ip route
# 预期：日志出现 DHCPOFFER/DHCPACK；地址在 10.20.0.100-150 之间；默认路由指向 10.20.0.1
```

这一步走的就是真实 DORA，比"看配置文件对不对"可靠得多。

### 第 7 步：看租约到底记了什么

```bash
sudo cat /var/lib/dhcpd/dhcpd.leases 2>/dev/null | tail -12 || sudo cat /var/lib/dhcp/dhcpd.leases | tail -12
# 预期：出现 lease 10.20.0.1xx { starts …; ends …; hardware ethernet …; client-hostname …; }
```

排障时"客户端说没拿到"和"租约里有记录"是两回事：有记录说明服务端发了，问题在链路/客户端。

## 三、动手 B：固定保留与中继说明

### 第 8 步：按 MAC 固定一个地址

```bash
CLIMAC=$(sudo ip netns exec dhcp-client cat /sys/class/net/veth-cli/address)
echo "客户端 MAC: $CLIMAC"
sudo tee -a /etc/dhcp/dhcpd.conf >/dev/null <<EOF

host watcher-fixed {
  hardware ethernet $CLIMAC;
  fixed-address 10.20.0.50;
}
EOF
sudo dhcpd -t -cf /etc/dhcp/dhcpd.conf >/dev/null 2>&1 && echo "语法 OK"
sudo systemctl restart dhcpd 2>/dev/null || sudo systemctl restart isc-dhcp-server
# 预期：语法 OK；服务重启成功
```

### 第 9 步：让客户端重新要地址，验证保留生效

```bash
sudo ip netns exec dhcp-client dhclient -r veth-cli >/dev/null 2>&1
sudo ip netns exec dhcp-client dhclient -v veth-cli 2>&1 | grep -i 'bound to' | tail -2
sudo ip netns exec dhcp-client ip -4 addr show veth-cli | grep inet
# 预期：拿到 10.20.0.50（保留地址），不再是池里的随机地址
```

### 第 10 步：说明中继（不做实验也能讲清）

```bash
# 在有 DHCP 服务器的网段上（示例，勿在生产直接跑）：
# sudo dhcrelay -4 10.20.0.1 -i eth1
# 预期：dhcrelay 会把 eth1 收到的广播转成单播发给 10.20.0.1，
#       服务器据 giaddr 判断该发哪个 subnet
ip netns exec dhcp-client ip route | head -2
# 预期：默认路由仍指向 10.20.0.1，说明客户端只认本网段网关
```

收尾清理（避免残留影响后续实验）：

```bash
sudo ip netns exec dhcp-client dhclient -r veth-cli >/dev/null 2>&1
sudo ip netns del dhcp-client; sudo ip link del veth-srv 2>/dev/null
ip netns list; ip link show veth-srv 2>&1 | head -1
# 预期：netns 已删；veth-srv 不存在
```

## 四、判据表（做完逐条对）

| 判据 | 命令 | 通过标准 |
| --- | --- | --- |
| 语法正确 | `dhcpd -t -cf /etc/dhcp/dhcpd.conf` | 无报错 |
| 服务在跑 | `systemctl is-active dhcpd` | `active` |
| 端口在听 | `ss -lunp \| grep :67` | dhcpd 监听 |
| 客户端拿到地址 | netns 内 `ip -4 addr` | 在 range 内 |
| 网关正确 | `ip route` | 指向 subnet 的 routers |
| 保留生效 | 重租后看地址 | 等于 fixed-address |
| 租约有记录 | `tail dhcpd.leases` | 有 lease 段 |
| 只监听指定网卡 | `ss -lunp` | 只有一个 veth-srv |

## 五、五个坑（现象 → 原因 → 处置）

1. **启动失败：`No subnet declaration for eth0`**
   现象：服务起不来，日志提示没有对应 subnet。
   原因：`dhcpd.conf` 里没有该网卡所在网段的 `subnet` 段，或网卡地址与 subnet 不匹配。
   处置：`ip -4 addr` 确认网卡地址，补对应 `subnet … netmask …`，`dhcpd -t` 再重启。

2. **客户端一直 `DHCPDISCOVER`，没有 OFFER**
   现象：客户端日志只刷 Discover。
   原因：服务端没监听该网卡（`DHCPDARGS`/`INTERFACESv4` 没配）、防火墙挡了 67/udp、或不在同一广播域。
   处置：`ss -lunp | grep 67` 看绑定地址；`tcpdump -ni veth-srv port 67 or 68` 直接看包。

3. **Ubuntu 上服务起来就退出：`Not configured to listen on any interfaces`**
   现象：`isc-dhcp-server` 反复重启。
   原因：`/etc/default/isc-dhcp-server` 里 `INTERFACESv4=""`。
   处置：写入实际网卡名后重启；确认网卡名与 `ip link` 完全一致。

4. **地址发重复 / 与静态 IP 冲突**
   现象：某台机器网络时通时断。
   原因：`range` 与手工静态地址重叠；或两台 DHCP 在同一网段（比如旧路由还在发）。
   处置：`range` 避开静态段；用 `nmap -sn` 或 `arp-scan` 扫一遍；关掉多余 DHCP。

5. **分部拿不到地址，总部日志毫无记录**
   现象：总部 dhcpd 完全没有该网段的请求。
   原因：跨网段广播不转发，缺 relay。
   处置：在分部三层设备配 `ip helper-address <DHCP服务器IP>`，或部署 `dhcrelay`；确认 67/udp 在中间链路上放行。

## 六、本章要点与练习

要点：

- DORA 全靠广播，67/68 端口，跨网段必须 relay。
- `dhcpd.conf` 的 `subnet` 必须覆盖服务端网卡地址，否则起不来。
- 一定显式指定监听网卡，避免误发。
- 保留地址按 MAC 绑定，租约文件才是"到底发没发"的证据。

练习：

1. 给 `range` 改成两个不连续地址段（`range … ; range … ;`），验证都能发到。
2. 用 `tcpdump -ni veth-srv port 67 or 68 -c 20` 抓一次完整 DORA，标出四个包的方向与源目地址。
3. 把 `default-lease-time` 设为 60 秒，观察客户端多久开始续租（`dhclient -v` 日志）。
4. 对比 dnsmasq 做 DHCP（第 18 章）与 isc-dhcp 的差异：什么规模用哪个？各写 3 条。
