---
title: MTU 与分片：VPN 通了但网页打不开
description: MTU 与分片：PMTUD 与 DF 位，ping 大包探测，隧道封装开销，MSS clamp 与黑洞卡死。
date: 2023-05-19
tags: [网络,VPN,排障]
---

### 起因：ping 网关和外网都通，HTTPS 页面却卡住

一台 VPN 接入后的机器，ping 网关通、ping 外网 IP 也通，但访问 HTTPS 页面卡住，SSH 登录后传数据卡死，小文件能传、大文件传到一半断。这种"小包通、大包卡"是典型 MTU 不匹配：小包 64 字节能过，超过路径 MTU 的大包被丢弃，而 ICMP"需要分片"反馈又被防火墙拦掉，发送方一直重传，应用层表现为卡死。排查先分清小包与大包两条路径，再按封装开销核对 MTU，最后用 MSS 钳制或改 MTU 收口。

### MTU 与分片基础：DF 位与 PMTUD

标准以太网 MTU 1500，指链路层帧可承载的最大 IP 包。IP 包超过出接口 MTU 时，若设置了 DF（不分片）位，路由器不能分片，就丢弃并回 ICMP type 3 code 4"需要分片"；发送方依据反馈调低报文大小，这就是路径 MTU 发现（PMTUD）。

```text
大包 → 加封装后超过物理 MTU → 被丢弃
→ ICMP "需要分片" 被防火墙拦掉（很常见）
→ 发送方收不到反馈，一直重传 → 应用层卡住
```

PMTUD 依赖 ICMP 反馈可达；一旦中间设备丢弃 ICMP 差错报文，发送方不知道该减小包长，形成 MTU 黑洞。TCP 靠 MSS 在握手时协商段大小，UDP 和 ICMP 则直接受路径 MTU 约束。

分片发生在发送方还是中间路由器取决于 DF 位：DF 清零时超 MTU 的包由路由器分片，接收方重组；DF 置位时路由器只能丢弃并回报差错。现代链路多以 DF 置位发送，靠 PMTUD 协商。要注意分片包被丢一片则整包重传，且分片重组有超时；路径上任何一跳 MTU 变小都会成为瓶颈，PMTU 取整条路径最小 MTU，而不是发送方出接口值。

### 封装开销：VXLAN/GRE/IPSec/WireGuard

隧道会在原始包外再加封装头，隧道内可用 MTU 相应减小。常见开销：VXLAN 约加 50 字节（UDP/VXLAN/外层以太与 IP）；GRE 约加 24；IPSec 约 50–70；WireGuard 约 80（含额外封装与 CRC）。

```text
物理 MTU 1500
VXLAN 封装 −50  → 隧道内 MTU 1450
GRE   封装 −24  → 隧道内 MTU 1476
IPSec 封装 −50~70 → 隧道内 MTU 1430–1450
WireGuard       → 隧道内 MTU 1420
```

如果隧道内还按 1500 发包，加封装后超过物理 MTU，大包被丢。两端 MTU 必须和封装类型对齐；叠加多层隧道（如 VXLAN 再加密）时开销要逐层扣减，不能只按单层算。

### 检测：DF 探测、tracepath、抓包与 HTTP 实测

第一种方法是 ping 带 DF 标志二分找最大包。`-M do` 设置不分片，`-s` 是 ICMP 负载大小；负载加 28 字节（IP 头 20 + ICMP 头 8）才是整包长度。

```bash
# 1472 + 28 = 1500；逐步减小，找到刚好不通的临界点
ping -M do -s 1472 -c 3 8.8.8.8
ping -M do -s 1400 -c 3 8.8.8.8
ping -M do -s 1200 -c 3 8.8.8.8
```

典型输出：1472 不通时报 `Frag needed and DF set` 或 `Message too long`；1400 通说明临界点在两者之间。第二种用 `tracepath` 直接看路径 MTU：

```bash
tracepath -n 8.8.8.8
# 输出含 pmtu 1500 或 pmtu 1450，以及 asymm 不对称提示
```

第三种抓包看大包与重传：`tcpdump -i eth0 -nn 'tcp and greater 1472'`，大量大包重传即 MTU 嫌疑。第四种最贴近真实，直接测 HTTP 大文件：`curl -v --max-time 10 https://example.com/large-file`，卡在 expecting response 阶段优先怀疑 MTU。

判读探测结果时区分三种不通：包长在临界点之上所有尺寸都失败，是 MTU 问题；小包也不通，是链路或路由问题；大包偶发不通，可能是拥塞丢包而非 MTU。ping 探测只反映 ICMP 路径，TCP 实际段大小还要结合 MSS 协商；UDP 应用（DNS、视频、隧道）不经过 MSS 协商，必须在发包侧把包长控制在路径 MTU 以内，否则应用层会出现断续而非握手失败。

### MSS clamp 配法与计算

MSS 是 TCP 段载荷上限，握手 SYN 包里协商。标准解法是在转发设备上做 MSS clamp，按路径 PMTU 改写 SYN 中的 MSS 选项，不用逐台改主机：

```bash
# 路由器/网关 mangle 表，对 SYN 包钳制 MSS 到 PMTU 对应值
iptables -t mangle -A FORWARD -p tcp --tcp-flags SYN,RST SYN \
  -j TCPMSS --clamp-mss-to-pmtu
```

MSS 计算：MSS = MTU − 20（IP 头）− 20（TCP 头）。1500 对应 MSS 1460，1450 对应 1410，1400 对应 1360，1492（PPPoE）对应 1452。clamp 到 PMTU 会让 TCP 段不超过隧道可用大小，从握手阶段避免大包卡死。

### 黑洞、云环境与 K8s 误配

MTU 黑洞的确认：小包通而大包不通，ICMP type 3 code 4 被中间设备丢弃，发送方收不到减小包长的反馈。放行这类 ICMP 差错报文，PMTUD 才能正常工作。

| 环境 | 典型 MTU | 备注 |
| --- | --- | --- |
| 标准以太网 | 1500 | 裸链路默认值 |
| VXLAN（K8s overlay） | 1450 | 扣 VXLAN 封装 50 |
| IPSec VPN | 1400 或更低 | 按加密封装实测 |
| PPPoE 拨号 | 1492 | 家庭宽带最常见的坑 |
| WireGuard | 1420 | 含额外封装与校验 |
| 部分云内网/巨型帧 | 1500 或 9000 | jumbo 需交换机网卡全支持 |

云环境注意：主机内网 MTU 可能 1500，走隧道后实际 1450；容器 overlay 网络通常设 1450；跨云专线 MTU 可能更小；安全组/ACL 可能丢 ICMP 造成黑洞。K8s 场景 Calico VXLAN 默认自动计算 MTU，必要时手工指定 `veth_mtu=1450` 防止算错。

临时改 MTU 用 `ip link set dev eth0 mtu 1450`，永久配置按 NetworkManager 或 systemd-networkd 写入。改小是安全的，性能略降；改大到 jumbo frame 必须确认整条链路交换机、网卡都支持。排查顺序：小包通不通 → 大包通不通 → 哪个尺寸开始不通（二分）→ 是否隧道与封装类型 → 中间设备是否丢 ICMP → 加 MSS clamp 或改 MTU。

MTU 误配的反例是把一侧链路 MTU 改大、另一侧仍是 1500，或 overlay 节点 veth 与物理网卡取值不一致；表现为跨节点通信大包随机失败，单节点内部正常。封装层层叠时开销要逐层相加：外层隧道再加内层 VXLAN，可用 MTU 比单层更小。交换机、路由器端口也要核对 jumbo 开关，云主机安全组若丢弃 ICMP 类型 3 报文，PMTUD 失效，需要在安全组放行该类差错报文。不要在不掌握全链路支持情况时盲目改大 MTU，改小并配合 MSS clamp 是最稳妥的兜底。

### 本章要点

- 小包通大包卡是 MTU 不匹配，PMTUD 依赖 ICMP type 3 code 4 反馈，反馈被丢即形成黑洞
- 隧道封装扣减可用 MTU：VXLAN −50、GRE −24、IPSec −50~70、WireGuard 约 −80，多层隧道逐层扣
- DF 探测用 `ping -M do -s`，负载加 28 为整包长；配合 tracepath、tcpdump 大包重传与 curl 大文件实测
- MSS = MTU − 20 IP − 20 TCP，网关用 TCPMSS --clamp-mss-to-pmtu 统一钳制，不必逐台改主机
- 常见值：以太网 1500、VXLAN 1450、PPPoE 1492、WireGuard 1420；jumbo 改大需全链路支持
- 放行 ICMP 差错报文，云专线与 overlay 按实测封装核对 MTU，K8s 必要时手工固定 veth MTU
