---
title: 排障：不通的十种情形与对应证据
module: 熟练篇
summary: 把最模糊的不通拆成十种具体情形，从物理链路到应用层逐层给出第一条能定论的证据与命令。
minutes: 35
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「network-advanced」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

"不通"是最模糊的描述：有人指网页打不开，有人指接口超时，有人指连接被拒绝。排障的第一步不是猜哪个设备坏了，而是把不通拆成具体情形，每种情形只找一条能定论的证据。这一章站在**设备侧**（交换机/路由器）看十种不通情形与对应计数器；主机本机视角的 `ip addr`、`ss`、`conntrack` 等命令在网络层排错那一章，路由表理论在路由那一章，这里不复述。

顺序上由近及远（本机到同网段到跨网段到公网）、由下往上（链路、网络、传输、应用）、由静到动（先核对静态配置，再看动态计数器）。跳步是浪费时间的主要原因：还没确认端口状态，就去查公网映射，结论一定不可靠。

### 十种设备侧情形

| # | 情形 | 本质 | 先取的证据 |
| --- | --- | --- | --- |
| 1 | 端口 down | 物理或协议层未启用 | 端口状态与错包计数 |
| 2 | VLAN 未放行 | 端口不在目标 VLAN 或 trunk 漏放 | 端口 VLAN 归属与 trunk 列表 |
| 3 | STP 阻塞 | 冗余链路被生成树阻塞 | 生成树阻塞端口 |
| 4 | ACL 拒绝 | 策略命中 DENY | ACL 命中计数 |
| 5 | 缺路由 | 设备不知道去目的网段的路 | 路由表与下一跳 |
| 6 | ARP 未解析 | 下一跳 MAC 没学到 | ARP 表与 MAC 地址表 |
| 7 | NAT 无回程 | 出去能转，回来没路 | NAT 会话与回程路由 |
| 8 | MTU 不匹配 | 大包被分片丢弃 | 禁止分片大包探测 |
| 9 | 聚合不一致 | LACP 两端成员/模式不匹配 | 聚合组状态 |
| 10 | 双工不匹配 | 速率双工协商错误 | 接口速率双工与错包 |

链路层先看端口、邻居表与聚合；网络层看路由与 ARP；策略层看 ACL 与 NAT；传输层才回到主机与应用。每种情形先拿到一条设备侧证据再下结论，不靠猜。

### 计数器怎么读

设备侧计数器按累积值看趋势：错误、丢弃、CRC、冲突计数持续增长才是问题；出厂以来的累计值要结合时间窗对比。端口 up/down 次数、MAC 漂移、ARP 缺失都是动态证据，比配置文本更能说明现场。

一套合格的设备侧排障与一套不合格的，差别在每种情形都有定论证据、不跳步：

- 合格：由近及远逐层取计数器，每种不通对应一条设备侧命令，结论写清证据来源。
- 不合格：听到不通就翻公网映射，ping 通就当全通，错包与阻塞被忽略。

**底线：先确认端口与 VLAN，再看策略与路由；计数器持续增长才下结论；应用层响应码回到主机侧查，不再改动网络规则。**

## 二、动手：十种情形逐条取设备侧证据

1. 端口是否 up、有无错包：

```
SW-ACC1# show interfaces status
Port      Name       Status       VLAN       Duplex  Speed   Type
Gi0/12    to-ap-03   connected    10         a-full  a-1000  10/100/1000
Gi0/13    to-pc-07   notconnect   10         auto    auto    10/100/1000
```

预期：Status 为 connected；notconnect 先查网线、对端设备与端口使能。

```
SW-ACC1# show interfaces counters errors
Port      InAlign-Err  InFCS-Err  OutDiscard  InCRC
Gi0/12    0            0          0           0
Gi0/13    124          98         0           121
```

预期：CRC、FCS、对齐错误持续增长，指向线缆、双工或端口硬件问题。

2. VLAN 归属与 trunk 放行：

```
SW-ACC1# show interfaces trunk
Port        Mode         Encapsulation  Status        Native vlan
Gi0/48      on           802.1q         trunking      1
Port        Vlans allowed on trunk
Gi0/48      10,20,30
```

预期：目标 VLAN 在放行列表内；trunk 漏放某 VLAN，该 VLAN 流量过不来。

3. STP 阻塞端口：

```
SW-ACC1# show spanning-tree vlan 10
VLAN0010
  Spanning tree enabled
  Gi0/12  Desg FWD  100 128.12  Connected
  Gi0/24  Altn BLK  100 128.24  Connected
```

预期：被 BLK 的端口不转发用户流量；链路接错形成冗余时，流量被阻塞是预期行为，不是故障。

4. ACL 命中计数：

```
SW-CORE# show access-lists 101
Extended IP access list 101
    10 permit ip 10.0.10.0/24 any (84321 matches)
    20 deny   ip 10.0.30.0/24 any (12 matches)
```

预期：拒绝条目有 match 增长，说明策略在丢包；确认这条 DENY 是否符合规划。

5. 路由是否存在：

```
SW-CORE# show ip route 10.1.2.15
Routing entry for 10.1.2.0/24
  Known via "static", distance 1, metric 0
  Redistributing via ospf 1
  Gateway of last resort is 10.0.0.1 to network 0.0.0.0
  * 10.0.0.254 via 10.0.0.1, GigabitEthernet0/1
```

预期：有明确下一跳；查不到明细再看是否只有默认路由兜底。

6. ARP 与 MAC 地址表：

```
SW-ACC1# show arp | include 10.0.0.10
10.0.0.10   00:1b:44:aa:bb:cc  Gi0/12   ARPA

SW-ACC1# show mac address-table address 00:1b:44:aa:bb:cc
VLAN    Mac Address       Type        Ports
10      001b.44aa.bbcc    DYNAMIC     Gi0/12
```

预期：下一跳有对应 MAC；ARP 解析不出来，同网段先查网关与二层可达。

7. NAT 会话与回程：

```
FW-EDGE# show ip nat translations
Pro Inside global      Inside local       Outside local      Outside global
tcp 203.0.113.20:80    10.0.0.10:80       10.0.2.15:51332    10.0.2.15:51332
```

预期：会话表有对应转换条目；只看到去程转换、回程无路由，会表现为单向不通。

8. MTU 大包探测：

```
$ ping -M do -s 1400 10.1.2.15
PING 10.1.2.15 (10.1.2.15) 1400(1428) bytes of data.
From 10.0.0.1: icmp_seq=1 Frag needed and DF set (mtu 1400)
```

预期：禁止分片大包通不过而小包正常，链路 MTU 偏小或分片被拦。

9. 聚合组一致性：

```
SW-ACC1# show etherchannel summary
Flags:  D - down        P - bundled in port-channel
Group  Port-channel  Protocol  Ports
1      Po1(SU)       LACP      Gi0/47(P) Gi0/48(P)
```

预期：成员口都为 bundled；一端 LACP 一端静态、成员速率不一致，聚合会部分 down。

10. 速率双工：

```
SW-ACC1# show interfaces gi0/12 status
Port      Speed   Duplex  Type
Gi0/12    1000    full    10/100/1000
```

预期：两端速率双工一致；半双工或协商错误伴随大量冲突与错包。

**演练要求**：每种情形先取设备侧证据再下结论；计数器结合时间窗对比增长；配置与动态状态一起核对；应用层响应码回到主机侧归档。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 端口 notconnect 或 err-disable | 线缆、对端未启或被 BPDU 防护关闭 | `show interfaces status` 与错包计数 |
| 端口 up 但同 VLAN 不通 | VLAN 未放行或端口归属错误 | 端口 VLAN 与 trunk 放行列表 |
| 冗余链路只有一条有流量 | 另一条被 STP 阻塞 | `show spanning-tree` 阻塞端口 |
| 策略命中后丢包 | ACL 拒绝条目在生效 | ACL 命中计数与条目顺序 |
| 跨网段去不了目标 | 设备缺明细路由 | 路由表与下一跳 |
| 有路由但帧发不出去 | 下一跳 ARP/MAC 未学到 | ARP 表与 MAC 地址表 |
| 出去能转、回来不通 | NAT 有去程无回程 | NAT 会话表与回程路由 |
| 小包通、大包断 | MTU 过大或分片被拦 | 禁止分片大包探测与沿途 MTU |
| 聚合口时通时断 | LACP 模式或成员不一致 | `show etherchannel summary` |
| 半双工伴随大量冲突 | 双工协商不匹配 | 接口速率双工与错包计数 |

## 四、五个坑

1. **听到不通就直接查公网**
   现象：跳过本机与内网，先翻边界设备配置。
   原因：忽略由近及远的顺序，问题可能就在端口与 VLAN。
   怎么避免：固定从端口状态与 VLAN 开始，逐层往外推。

2. **把 ping 通当成链路全通**
   现象：ICMP 有回包，业务端口仍连不上。
   原因：ping 只证明 ICMP 可达，不代表 TCP 端口与策略放行。
   怎么避免：ping 之后用端口探测与 ACL 计数单独验证传输层。

3. **只看配置文本，不看动态计数器**
   现象：配置看起来正确，错包与丢弃一直在涨。
   原因：没核对端口错误计数、ARP 表与会话表等动态证据。
   怎么避免：每种情形取一条设备侧计数器，按时间窗看增长趋势。

4. **不区分小包通与大包通**
   现象：小请求正常，传文件或大页面时断掉。
   原因：链路 MTU 偏小，禁止分片的大包被丢弃。
   怎么避免：用禁止分片的大包探测定位，再核对沿途 MTU 与分片策略。

5. **应用层错误归到网络层**
   现象：连接已建立，业务仍返回 401、403 或业务错误。
   原因：鉴权、权限或协议问题属于应用层，网络本身正常。
   怎么避免：看到响应码后回到应用日志与鉴权配置，不再改动网络规则。

## 五、检查清单

```
[ ] 先确认端口状态、速率双工与错误计数
[ ] 端口 VLAN 归属与 trunk 放行列表核对过
[ ] 冗余链路的 STP 阻塞端口已确认是预期行为
[ ] ACL 拒绝条目有命中计数，顺序符合规划
[ ] 跨网段路由存在，下一跳可达
[ ] 下一跳 ARP/MAC 已解析，二层可达
[ ] NAT 会话与回程路由双向核对过
[ ] 大包 MTU 探测完成，分片策略已确认
[ ] 聚合组成员与 LACP 模式两端一致
[ ] 应用层响应码与网络层问题分开归档
```
