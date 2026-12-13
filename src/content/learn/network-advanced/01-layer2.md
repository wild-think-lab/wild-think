---
title: 二层：交换机、VLAN 与"同一个网段"到底指什么（手把手）
module: 入门篇
summary: 交换机靠 MAC 地址转发帧，VLAN 把一台物理交换机切成互相隔离的几段，本章讲清配了 VLAN 仍不通的常见原因。全程用 Linux 网桥与 veth 在本机复现交换、VLAN 打标与隔离，不需要真实交换机。
minutes: 170
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：本章用 `ip`/`bridge`（iproute2）+ 网络命名空间。**不需要真实交换机，也不需要 Docker**；如果你连 netns 都不想动，第 D 节给了"只读命令 + 读输出"的降级路径。

| 系统 | 装 iproute2 | 装 tcpdump | 说明 |
| --- | --- | --- | --- |
| Rocky 9/8 | 自带 | `dnf install -y tcpdump` | 推荐 |
| CentOS 7 | 自带 | `yum install -y tcpdump` | 可用 |
| Ubuntu/Debian | 自带 | `apt install -y tcpdump` | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| root 或 sudo | 建网桥/veth 需要 |
| 一个干净实验机或虚机 | 本机改网络可能断 SSH |
| Kernel 支持 netns | 2.6.24+ 默认支持 |

```bash
ip -V; ip netns list; bridge -V 2>/dev/null || echo "bridge 命令来自 iproute2"
sudo ip netns add probe-test 2>/dev/null && sudo ip netns del probe-test && echo "netns 可用"
# 预期：能创建/删除 netns，说明可以开始实验
```

> ⚠️ 本章会创建网桥与 veth。不要在承载远程 SSH 的那块网卡上做 `brctl addif` 类操作；建议用一台虚机，或至少先记下当前 `ip addr` 输出。

```bash
ip -br addr > /tmp/net-before.txt
cat /tmp/net-before.txt
# 预期：记下现有地址，便于实验后核对没改坏
```

## 一、先弄懂：二层到底在做什么

### "同一个网段"指什么

```text
同网段 = 两台机器之间不需要路由器（三层）转发，靠二层就能到达
两层含义：
  1 地址层面：IP + 掩码算出来在同一 prefix（如 192.168.10.0/24）
  2 链路层面：真的在同一个广播域（同一个 VLAN / 同一个网桥）
两者都对，才算"同网段能通"
```

**最常见的坑**：IP 配成同网段，但一个口在 VLAN 10、一个口在 VLAN 20，广播域不同 → ARP 到不了 → 不通。

### 交换机怎么转发

| 表 | 学什么 | 怎么用 |
| --- | --- | --- |
| MAC 地址表（FDB） | 源 MAC 从哪个口进来 | 目的 MAC 命中就单播转发 |
| 未知单播 | 表里没有 | 泛洪到同 VLAN 所有口 |
| 广播 | `ff:ff:ff:ff:ff:ff` | 泛洪到同 VLAN 所有口 |

### VLAN 的三种口

| 口类型 | 行为 | 用在 |
| --- | --- | --- |
| Access | 只属于一个 VLAN，进出不带标签 | 接终端 |
| Trunk | 允许多个 VLAN，带 802.1Q 标签 | 交换机之间 |
| Hybrid | 混合（华为/华三常用） | 特殊场景 |

### Linux 里的对应概念

| 交换机 | Linux |
| --- | --- |
| 交换机 | `linux bridge`（`ip link add br0 type bridge`） |
| Access 口 | veth 接进网桥，不打标签 |
| Trunk 口 | `type vlan` 子接口 + `bridge vlan add vid X` |
| FDB | `bridge fdb show` |

## 二、动手 A：本机造一台"交换机"

### 第 1 步：建网桥与两个"主机"

```bash
sudo ip link add br0 type bridge
sudo ip link set br0 up
sudo ip netns add h1
sudo ip netns add h2
sudo ip link add veth1 type veth peer name veth1-br
sudo ip link add veth2 type veth peer name veth2-br
sudo ip link set veth1 netns h1
sudo ip link set veth2 netns h2
sudo ip link set veth1-br master br0
sudo ip link set veth2-br master br0
sudo ip link set veth1-br up
sudo ip link set veth2-br up
bridge link show
# 预期：veth1-br、veth2-br 都在 br0 下，state 为 forwarding
```

| 命令 | 作用 |
| --- | --- |
| `ip link add br0 type bridge` | 造虚拟交换机 |
| `veth pair` | 一根"网线"，两头各接一个设备 |
| `master br0` | 把端口插进交换机 |

### 第 2 步：配同网段地址并验证通

```bash
sudo ip netns exec h1 ip addr add 192.168.10.11/24 dev veth1
sudo ip netns exec h1 ip link set veth1 up
sudo ip netns exec h1 ip link set lo up
sudo ip netns exec h2 ip addr add 192.168.10.12/24 dev veth2
sudo ip netns exec h2 ip link set veth2 up
sudo ip netns exec h2 ip link set lo up

sudo ip netns exec h1 ping -c 2 192.168.10.12
# 预期：2 个包收到，RTT < 0.2ms
```

### 第 3 步：看 MAC 表是怎么学出来的

```bash
bridge fdb show br br0 | grep -v permanent
sudo ip netns exec h1 ping -c 1 192.168.10.12 >/dev/null
bridge fdb show br br0 | grep -v permanent
# 预期：出现两条动态表项，MAC 分别指向 veth1-br / veth2-br
```

**读法**：`bridge fdb` 里 `master br0` 表示该 MAC 在 br0 这个广播域；`permanent` 是静态配置。

### 第 4 步：验证"掩码不同就不通"

```bash
sudo ip netns exec h2 ip addr del 192.168.10.12/24 dev veth2
sudo ip netns exec h2 ip addr add 192.168.20.12/24 dev veth2
sudo ip netns exec h1 ping -c 2 -W 1 192.168.20.12
# 预期：100% packet loss（h1 认为 192.168.20.12 不在本网段，且没有网关）
sudo ip netns exec h1 ip route
# 预期：只有 192.168.10.0/24 dev veth1，没有默认路由
```

## 三、动手 B：VLAN 隔离

### 第 1 步：把 br0 变成"带 VLAN 过滤的交换机"

```bash
sudo ip link set br0 type bridge vlan_filtering 1
sudo bridge vlan add vid 10 dev veth1-br pvid untagged
sudo bridge vlan add vid 20 dev veth2-br pvid untagged
bridge vlan show
# 预期：veth1-br 只有 10（PVID），veth2-br 只有 20（PVID）
```

| 参数 | 含义 |
| --- | --- |
| `vlan_filtering 1` | 开启 VLAN 过滤（交换机模式） |
| `pvid` | 端口默认 VLAN（进来的无标签帧打上这个 VID） |
| `untagged` | 出去时去掉标签（Access 口行为） |

### 第 2 步：恢复同网段地址，再看是否通

```bash
sudo ip netns exec h2 ip addr flush dev veth2
sudo ip netns exec h2 ip addr add 192.168.10.12/24 dev veth2
sudo ip netns exec h1 ping -c 2 -W 1 192.168.10.12
# 预期：100% packet loss —— 同网段、同网桥，但 VLAN 不同，广播域隔离
```

### 第 3 步：定位这类问题的三条命令

```bash
bridge vlan show
bridge fdb show br br0 | grep -v permanent
sudo ip netns exec h1 ip neigh
# 预期：h1 的邻居表里没有 192.168.10.12 的 MAC（ARP 没回）
```

**判据**：`ip neigh` 里目标显示 `INCOMPLETE` 或压根没有 → ARP 没通 → 先查二层（VLAN / 端口 / 网桥），不要先去查路由和防火墙。

### 第 4 步：把 h2 挪到 VLAN 10，验证恢复

```bash
sudo bridge vlan del vid 20 dev veth2-br
sudo bridge vlan add vid 10 dev veth2-br pvid untagged
bridge vlan show | grep veth2-br
sudo ip netns exec h1 ping -c 2 192.168.10.12
# 预期：恢复连通
```

### 第 5 步：Trunk 口长什么样

```bash
sudo bridge vlan add vid 10,20 dev veth1-br
sudo bridge vlan add vid 10,20 dev veth2-br
bridge vlan show | grep -E 'veth1-br|veth2-br'
# 预期：两个口都允许 10 和 20；这就是"允许通过的 VLAN 列表"
```

> 真实交换机上等价命令：Cisco `switchport trunk allowed vlan 10,20`；华为 `port trunk allow-pass vlan 10 20`。

## 四、动手 C：抓包看清标签与广播

### 第 1 步：抓 ARP 广播

```bash
sudo ip netns exec h2 timeout 5 tcpdump -i veth2 -n -e arp &
sleep 1
sudo ip netns exec h1 ping -c 1 192.168.10.12
wait
# 预期：看到 ARP request（broadcast）与 reply，含源/目的 MAC
```

| 看到 | 说明 |
| --- | --- |
| `Request who-has 192.168.10.12 tell 192.168.10.11` | ARP 请求 |
| `Reply 192.168.10.12 is-at xx:xx:...` | ARP 应答 |
| 只有 request 没有 reply | 对端没收到/没回 → 二层隔离或对端未配 |

### 第 2 步：看 802.1Q 标签

```bash
sudo modprobe 8021q 2>/dev/null || true
sudo ip netns exec h2 timeout 5 tcpdump -i veth2 -n -e vlan &
sleep 1
sudo ip netns exec h1 ping -c 1 192.168.10.12
wait
# 预期：加上 vlan 过滤后，若走 trunk 带标签路径会看到 vlan 10；access 口则看不到标签
```

### 第 3 步：降级路径（没有 root / 不想动网络）

```bash
# 只看现有系统的二层信息，不改任何配置
ip -br link
bridge link show 2>/dev/null || echo "无网桥"
ip neigh
# 读法：link 看 up/down 与 master；neigh 看 ARP 是否学全
```

**在没有实验机时**，用上面三条命令 + 下面这张"故障 → 看什么"表完成本章练习。

| 现象 | 先看 | 结论 |
| --- | --- | --- |
| 同网段 ping 不通，`ip neigh` 无对端 | `bridge vlan show` | VLAN 不一致 |
| 端口 up 但学不到 MAC | `bridge link show` | 端口未加入广播域 |
| 能 ping 网关不能 ping 同网段 | `ip addr` 掩码 | 掩码不一致 |
| 交换机口灯亮但不通 | Trunk 允许列表 | 缺 VLAN |

### 第 4 步：清理实验环境

```bash
sudo ip netns del h1 2>/dev/null; sudo ip netns del h2 2>/dev/null
sudo ip link del br0 2>/dev/null
ip -br addr | diff /tmp/net-before.txt - && echo "主机网络已复原"
# 预期：无差异
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 同网段不通，ARP 无应答 | VLAN 不一致 | `bridge vlan show` |
| 学不到 MAC | 端口没进网桥/没 up | `bridge link show` |
| 一个网段内部分能通 | 掩码配错 | `ip addr` |
| 跨交换机同 VLAN 不通 | Trunk 未放行该 VLAN | 允许列表 |
| 大量广播卡顿 | 广播域过大/环路 | STP、VLAN 划分 |
| 换了交换机后通不了 | Access/Trunk 配错 | 端口模式 |

## 六、五个坑

1. **"IP 同网段就能通"**
   现象：配了同网段仍不通。
   为什么：广播域由 VLAN 决定，不是 IP。
   怎么避免：先确认在同一 VLAN。

2. **Trunk 忘了放行新 VLAN**
   现象：新业务上线就不通。
   怎么避免：新增 VLAN 时同步改允许列表。

3. **PVID 配错**
   现象：终端拿到错网段地址。
   怎么避免：核对 `bridge vlan show` 的 PVID。

4. **双网卡同网段**
   现象：回包走错口，时通时不通。
   怎么避免：一个网段一个口，或用策略路由。

5. **环路没开 STP**
   现象：广播风暴，整网瘫痪。
   怎么避免：接入层开 STP/RSTP，别自己接成环。

## 七、本章要点与练习

**要点**

- "同网段"要同时满足：IP/掩码同 prefix **且** 在同一广播域；
- 交换机靠 MAC 表转发，未知单播与广播会泛洪；
- Access 打 PVID 去标签，Trunk 带 802.1Q 标签；
- 排查顺序：`ip neigh` → `bridge vlan show` → `bridge fdb`；
- Linux 网桥可以完整复现交换机行为，便于实验。

**练习**

1. 用 `br0 + 两个 netns` 复现"同网段能通"。
2. 开启 `vlan_filtering`，把两端放不同 VLAN，验证隔离。
3. 用 `tcpdump -e` 抓一次 ARP，指出源/目的 MAC。
4. 给一个"新业务 VLAN 30 不通"的场景，写出三步定位命令。
5. 把你所在环境"终端 → 接入交换机 → 核心"的 VLAN 规划画出来。
