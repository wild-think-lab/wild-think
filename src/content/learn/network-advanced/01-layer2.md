---
title: 二层：交换机、VLAN 与"同一个网段"到底指什么
module: 入门篇
summary: 交换机靠 MAC 地址转发帧，VLAN 把一台物理交换机切成互相隔离的几段，本章讲清配了 VLAN 仍不通的常见原因。
minutes: 25
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「network-advanced」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

把交换机想象成一栋写字楼的楼层分拣台：每封邮件（数据帧，二层传输的最小单元）上写着收件人的门牌（MAC 地址，一块网卡在网络上的硬件编号），分拣员只看门牌，决定从哪个窗口递出去；门牌不认识的，就在本层所有窗口各递一份（泛洪，即向除入口外的所有端口复制一份）。

这一章讲**同一个网段到底指什么**：报文从 A 到同网段 B 在二层怎么走、ARP 怎么把 IP 解析成 MAC、VLAN 标签打在哪、STP 为什么会让端口阻塞。接入层的端口准入、供电、收敛比是接入层那一章的运维视角，这里不重复。

二层就是数据链路层，它只在同一个广播域内工作。广播域是指一次广播帧能传到的全部机器范围；同一台交换机默认所有端口在一个广播域里，一台机器发广播，整台交换机上的机器都能收到。**同网段**不仅指 IP 前缀相同，还要求二层可达：在同一广播域、VLAN 放行、链路未被阻塞。

### 交换机怎么转发一个帧

```
1) 收到帧，记下源 MAC 与来源端口，写进 MAC 地址表
2) 查目的 MAC：表里有，只从对应端口发出；表里没有，泛洪
3) 广播帧（目的 MAC 为 ff:ff:ff:ff:ff:ff）永远泛洪
```

### ARP：从 IP 到 MAC 的对照

同网段通信前，主机先要知道目标 IP 对应的 MAC：本机查 ARP 表，没有就发 ARP 请求（广播），目标回 ARP 应答（单播），双方把对方 IP→MAC 写进邻居表。ARP 解析不出来，帧就发不出去；跨网段则把帧发给网关 MAC，由三层设备继续转。

### VLAN 做了什么

VLAN（虚拟局域网）就是把一台物理交换机在逻辑上切成几台互不相通的小交换机。接入端口（access 口，只接一台终端的端口）只能属于一个 VLAN；Trunk 口（交换机之间或连路由器的通道）可以同时承载多个 VLAN，帧上带 802.1Q 标签（VLAN 标记）。本征 VLAN（native VLAN）是 Trunk 上不打标签的那个 VLAN，两端必须一致。

### STP 为什么会阻塞端口

交换机之间接了冗余链路就可能成环，广播帧在环里无限循环把全网打满。生成树（STP）通过选举根桥、阻塞冗余端口，逻辑上剪断环路；被阻塞的端口不转发用户流量，这是保护行为，不是故障。

### 为什么配了 VLAN 还是不通

VLAN 之间默认隔离，这正是设计目的；两个 VLAN 要互通，必须经过三层设备（路由器、三层交换机的 SVI 或防火墙）做转发。常见卡点有三类：两端 native VLAN 不一致导致串网；Trunk 没放行目标 VLAN；缺少三层网关。

一套合格的二层判断与一套不合格的，差别在帧路径清楚、按证据定位卡点：

- 合格：能说清 A 到 B 的帧经过哪些端口，ARP/MAC 表、Trunk 放行、STP 状态逐项核对。
- 不合格：把 VLAN 当互通手段，漏看 Trunk 放行与 native 不一致，忽略被阻塞端口。

**底线：VLAN 目的是隔离，互通必须过三层；Trunk 放行与 native 两端一致；STP 阻塞端口先确认是不是预期环路。**

## 二、动手：核对端口、VLAN 归属与 Trunk 放行

1. 在 Linux 主机上看本机网卡与邻居表：

```
$ ip link show ens192
3: ens192: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500
    link/ether 52:54:00:7a:3c:11 brd ff:ff:ff:ff:ff:ff

$ ip neigh show
10.0.5.22 dev ens192 lladdr 52:54:00:9f:1a:07 REACHABLE
10.0.5.1  dev ens192 lladdr 52:54:00:00:0a:01 REACHABLE
```

预期：网卡状态为 UP；同一网段的邻居出现在邻居表中，状态为 REACHABLE；邻居表学不到对端 MAC，先查二层是否被隔离。

2. 从主机侧验证二层连通性：先 ping 对端，再观察邻居表是否学到 MAC：

```
$ ping -c 3 10.0.5.22
PING 10.0.5.22: 56 data bytes
64 bytes from 10.0.5.22: seq=1 ttl=64 time=0.9 ms
64 bytes from 10.0.5.22: seq=2 ttl=64 time=0.6 ms

$ ip neigh show 10.0.5.22
10.0.5.22 dev ens192 lladdr 52:54:00:9f:1a:07 REACHABLE
```

预期：ping 有回包，对端 IP 对应的 MAC 出现在邻居表；ping 不通且邻居表为空，问题在二层可达性。

3. 交换机侧依次查看 VLAN 与端口归属、Trunk 放行列表、生成树状态：

```
SW-L2-01# show vlan brief
VLAN  ID   名称        状态     端口
110   DEV       active   Gi1/1-8
120   TEST      active   Gi1/9-16

SW-L2-01# show interfaces trunk
端口       模式        状态         放行 VLAN
Gi1/28     on          trunking     110,120,130

SW-L2-01# show spanning-tree vlan 110
  Gi1/8   Desg FWD  100 128.8   Connected
  Gi1/16  Altn BLK  100 128.16  Connected
```

观察点：端口所在 VLAN 与规划一致；Trunk 放行列表包含目标 VLAN；生成树端口状态为转发（FWD）而非阻塞（BLK）。

**演练要求**：接入端口 VLAN 归属与规划表一致；Trunk 放行列表含所有跨设备 VLAN；两端 native VLAN 一致；互通 VLAN 有三层网关；MAC 表能学到各终端；单 VLAN 主机数合理；无意外阻塞端口。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 同 VLAN 两台机器 ping 不通 | 端口归属 VLAN 不一致或链路未起 | 端口状态与 VLAN 归属表 |
| Trunk 两端能通、跨交换机的 VLAN 不通 | Trunk 未放行该 VLAN | Trunk 放行 VLAN 列表 |
| 未打标签的帧串到别的 VLAN | 两端 native VLAN 配置不一致 | 两端 Trunk 的 native VLAN |
| 不同 VLAN 互访失败 | 缺少三层网关或网关未配置 | 三层设备上的 SVI 与路由 |
| 邻居表学不到对端 MAC | 二层被隔离或链路被丢弃 | 交换机 MAC 地址表与端口计数 |
| 高峰期广播变多、整体卡顿 | 单个 VLAN 主机过多，泛洪面太大 | VLAN 内主机数量与广播包计数 |
| 某条链路接好却不通 | 被 STP 阻塞为冗余端口 | 生成树端口状态与接线环路 |
| ARP 表出现错误 MAC | 同网段 MAC 漂移或 ARP 欺骗 | 端口 MAC 学习记录与来源端口 |

## 四、五个坑

1. **把 VLAN 当成互通手段**
   现象：两个 VLAN 之间怎么配都 ping 不通。
   原因：VLAN 的设计目的就是隔离，互通必须经过三层设备。
   怎么避免：规划阶段就明确哪些段要互通，提前在三层设备上配好网关。

2. **Trunk 放行列表漏了 VLAN**
   现象：接入端口配置正确，跨交换机仍不通。
   原因：Trunk 只转发放行列表内的 VLAN 帧。
   怎么避免：新增 VLAN 后同步检查所有 Trunk 的放行列表。

3. **两端 native VLAN 不一致**
   现象：帧时通时断，或串到错误的网段。
   原因：未打标签的帧被两端翻译到不同 VLAN。
   怎么避免：两端 Trunk 的 native VLAN 写成同一个值，配置核对时逐项比对。

4. **一个 VLAN 塞几百台机器**
   现象：高峰期广播泛洪打满链路，整体卡顿。
   原因：广播域过大，一次 ARP 泛洪波及全部主机。
   怎么避免：按业务切 VLAN，单个 VLAN 控制在两三百个活跃主机以内。

5. **忽略生成树阻塞端口**
   现象：某条链路明明接好却不通，端口处于阻塞状态。
   原因：存在环路，STP 阻塞了其中一个端口。
   怎么避免：检查接线是否成环；接入终端的端口按边缘端口处理，不要把交换机接到终端口上。

## 五、检查清单

```
[ ] 每个接入端口的 VLAN 归属与规划表一致
[ ] Trunk 放行列表包含所有需要跨设备的 VLAN
[ ] 两端 Trunk 的 native VLAN 一致
[ ] 需要互通的 VLAN 在三层设备上有对应网关
[ ] 交换机 MAC 地址表能学到各终端 MAC
[ ] 同网段 ARP 邻居表状态为 REACHABLE
[ ] 单个 VLAN 主机数量在合理范围内
[ ] 生成树端口状态正常，无意外阻塞
[ ] 未使用的端口已关闭或划入隔离 VLAN
[ ] 同网段通信路径的端口与标签已逐项核对
```
