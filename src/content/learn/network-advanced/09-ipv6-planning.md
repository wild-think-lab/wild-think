---
title: 双栈与 IPv6 规划：别让"新协议"变成新故障（手把手）
module: 进阶篇
summary: 先定前缀与网段，理清 SLAAC 与 DHCPv6 分工，避开 v6 上线常见坑。本章在本机用 netns 配通双栈，验证 SLAAC 自动配置、邻居发现与"有 v6 地址却不通"的典型故障。
minutes: 185
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 不需要公网 IPv6**：用 ULA（`fd00::/8`）在 netns 里做实验，完全离线。RHEL 系与 Debian 系都要确认内核未禁用 v6。

| 系统 | 检查 v6 | 开启 v6 | 说明 |
| --- | --- | --- | --- |
| Rocky 9/8 | `sysctl net.ipv6.conf.all.disable_ipv6` | 设为 0 并 `sysctl -p` | 推荐 |
| CentOS 7 | 同上 | 同上 | 已 EOL |
| Ubuntu/Debian | 同上 | 同上（有的镜像默认禁用） | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| netns | 双栈实验 |
| `ip`、`ping6`/`ping -6`、`ss` | 验证 |
| Python 3 | 规划计算 |

```bash
sysctl net.ipv6.conf.all.disable_ipv6
ip -6 addr show | head -5
mkdir -p ~/cn-lab/net09 && cd ~/cn-lab/net09
# 预期：disable_ipv6=0，能看到 ::1
```

### 装法与发行版差异（抓包与防火墙）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 抓包 | `yum install -y tcpdump` | `dnf install -y tcpdump` | `apt install -y tcpdump` | 同 Ubuntu |
| 桥接/VLAN | `yum install -y bridge-utils`（`brctl` 已弃用，优先 `ip link`） | `dnf install -y bridge-utils` | `apt install -y bridge-utils` | 同 Ubuntu |
| 防火墙 | `yum install -y nftables`；或继续用 firewalld | `dnf install -y nftables` | `apt install -y nftables`；或 `ufw` | `apt install -y nftables` |
| 路由查看 | `ip route`（iproute 自带） | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 自带的内核与 nft 版本较旧，部分 `nft` 语法（如 `inet` 家族的某些表达式）不支持，遇到就退回 `iptables` 写等价规则；Ubuntu 20.04 之后默认 `iptables` 是 nft 后端，看到 `iptables-nft` 属正常。

## 一、先弄懂：v6 与 v4 的四个关键差别

### 四个关键差别

| 项 | IPv4 | IPv6 |
| --- | --- | --- |
| 地址长度 | 32 位 | 128 位 |
| 配置 | DHCP | SLAAC（默认）+ DHCPv6 |
| 广播 | 有 | 无（用组播） |
| NAT | 普遍 | 设计上端到端，实际仍有 NAT66 |

### 地址类型

| 类型 | 前缀 | 说明 |
| --- | --- | --- |
| 全局单播 GUA | `2000::/3` | 公网可路由 |
| 唯一本地 ULA | `fc00::/7`（常用 `fd00::/8`） | 内网，类比私网 |
| 链路本地 | `fe80::/10` | 每口自动生成，永远存在 |
| 组播 | `ff00::/8` | 替代广播 |
| 环回 | `::1/128` | 类比 127.0.0.1 |

### SLAAC vs DHCPv6

| 方式 | 谁分配 | 客户端拿到什么 |
| --- | --- | --- |
| SLAAC | 路由器通告（RA） | 前缀 + 自己生成接口 ID |
| DHCPv6 有状态 | 服务器 | 地址 + DNS + 其他 |
| DHCPv6 无状态 | 服务器只给 DNS | 地址仍由 SLAAC 生成 |

### 子网规划原则

```text
1 每个业务段一个 /64（不要小于 /64，SLAAC 要求）
2 ULA 段与 GUA 段一一对应，便于内网直连
3 互联链路用 /127（点对点）或 /64（简单统一）
4 前缀按站点+业务分层：2001:db8:site:业务::/64
```

## 二、动手 A：规划前缀并算容量

### 第 1 步：定义分段表

```bash
cat > plan6.md <<'MD'
# IPv6 分段（示例前缀 2001:db8:acad::/48，ULA fd00:acad::/48）
| 业务 | GUA /64 | ULA /64 | VLAN |
| --- | --- | --- | --- |
| OFFICE | 2001:db8:acad:10::/64 | fd00:acad:10::/64 | 10 |
| RD | 2001:db8:acad:20::/64 | fd00:acad:20::/64 | 20 |
| SERVER | 2001:db8:acad:30::/64 | fd00:acad:30::/64 | 30 |
| MGMT | 2001:db8:acad:40::/64 | fd00:acad:40::/64 | 40 |
| GUEST | 2001:db8:acad:50::/64 | fd00:acad:50::/64 | 50 |
MD
cat plan6.md
# 预期：VLAN 号直接作为第 4 段，便于记忆
```

### 第 2 步：用脚本校验 /48 切 /64

```bash
cat > plan6.py <<'PY'
import ipaddress

base = ipaddress.ip_network('2001:db8:acad::/48')
subs = list(base.subnets(new_prefix=64))
print(f'{base} 可切出 {len(subs)} 个 /64')
for i in (0x10, 0x20, 0x30, 0x40, 0x50):
    n = subs[i]
    print(f'VLAN{i:>3} → {n}  可用地址 2^64 ≈ {2**64:,}'.replace(',', ' '))

# 常见错误：把 /64 再切小
small = list(ipaddress.ip_network('2001:db8:acad:10::/64').subnets(new_prefix=72))
print(f'\n若切成 /72 会得到 {len(small)} 段 —— 但 SLAAC 要求 /64，切小会破坏自动配置')
PY
python3 plan6.py
# 预期：256 个 /64；并说明为什么不能切小
```

| 错误 | 后果 |
| --- | --- |
| 用 /72 给终端 | SLAAC 失效 |
| 一业务多段不连续 | 聚合困难 |
| ULA 与 GUA 不对应 | 排查混乱 |

### 第 3 步：地址书写规范

```bash
python3 - <<'PY'
import ipaddress
for s in ['2001:0db8:0000:0010:0000:0000:0000:0001',
          '2001:db8:0:10::1',
          '2001:DB8:0:10::1']:
    print(s, '→', ipaddress.ip_address(s).compressed)
PY
# 预期：三种写法归一到同一形式
```

## 三、动手 B：netns 配通双栈

### 第 1 步：两端加 v4 + v6

```bash
sudo ip netns add v61; sudo ip netns add v62
sudo ip link add w1 type veth peer name w2
sudo ip link set w1 netns v61; sudo ip link set w2 netns v62
for n in v61 v62; do sudo ip netns exec $n ip link set lo up; done
sudo ip netns exec v61 ip addr add 10.90.0.11/24 dev w1
sudo ip netns exec v62 ip addr add 10.90.0.12/24 dev w2
sudo ip netns exec v61 ip -6 addr add fd00:90::11/64 dev w1
sudo ip netns exec v62 ip -6 addr add fd00:90::12/64 dev w2
sudo ip netns exec v61 ip link set w1 up
sudo ip netns exec v62 ip link set w2 up
sudo ip netns exec v61 ip -6 addr show dev w1
# 预期：有 fd00:90::11/64 与自动生成的 fe80:: 链路本地地址
```

### 第 2 步：双栈互通验证

```bash
sudo ip netns exec v61 ping -c 2 10.90.0.12
sudo ip netns exec v61 ping -6 -c 2 fd00:90::12
# 预期：两种都通
sudo ip netns exec v61 ping -6 -c 2 fe80::12%w1 2>/dev/null || sudo ip netns exec v61 ping -6 -c 2 -I w1 fe80::12
# 预期：链路本地也能通（注意要指定接口/zone）
```

| 命令 | 说明 |
| --- | --- |
| `ping -6` | 强制 v6 |
| `%w1` 或 `-I w1` | 链路本地必须指定接口 |
| `ip -6 neigh` | v6 邻居表 |

### 第 3 步：看邻居发现（NDP）

```bash
sudo ip netns exec v61 ip -6 neigh show
sudo timeout 4 tcpdump -i any -n icmp6 > ndp.txt 2>&1 &
sleep 1; sudo ip netns exec v61 ping -6 -c 1 fd00:90::12 >/dev/null; wait
grep -E 'neighbor solicitation|neighbor advertisement' ndp.txt | head -3
# 预期：看到 NS/NA，等价于 v4 的 ARP
```

### 第 4 步：加路由并验证跨段

```bash
sudo ip netns add r6
sudo ip link add ra type veth peer name ra1; sudo ip link set ra netns v61
sudo ip link add rb type veth peer name rb1; sudo ip link set rb netns r6
sudo ip netns exec v61 ip addr add 10.91.0.2/24 dev ra
sudo ip netns exec r6 ip addr add 10.91.0.1/24 dev ra1
sudo ip netns exec v61 ip -6 addr add fd00:91::2/64 dev ra
sudo ip netns exec r6 ip -6 addr add fd00:91::1/64 dev ra1
sudo ip netns exec v61 ip link set ra up; sudo ip netns exec r6 ip link set ra1 up
sudo ip netns exec r6 sysctl -w net.ipv6.conf.all.forwarding=1
sudo ip netns exec v61 ip -6 route add fd00:92::/64 via fd00:91::1
sudo ip netns exec v61 ping -6 -c 2 fd00:91::1
# 预期：能到 r6 的接口地址
```

## 四、动手 C：典型故障与排查

### 第 1 步：有地址但 ping 不通

| 原因 | 验证 |
| --- | --- |
| 缺 v6 默认路由 | `ip -6 route` |
| ICMPv6 被防火墙拦（v6 依赖 ICMPv6） | `nft list ruleset` |
| 前缀不一致 | 两端 `ip -6 addr` |
| DAD 失败（地址冲突） | `ip -6 addr` 显示 `tentative`/`dadfailed` |

```bash
sudo ip netns exec v61 ip -6 addr show dev w1 | grep -E 'inet6|tentative|dadfailed'
# 预期：正常只有 inet6；若出现 dadfailed 说明地址冲突
```

> **最常见的坑**：v4 经验里"禁 ping 没关系"，在 v6 里**禁 ICMPv6 会直接断网**（NDP/PMTU 都靠它）。防火墙必须放行 `icmpv6` 的 neighbor-solicitation/advertisement、router-advertisement、packet-too-big。

### 第 2 步：SLAAC 为什么没生效

```text
SLAAC 需要路由器发 RA（Router Advertisement）
若网关是 Linux，要开：net.ipv6.conf.<if>.accept_ra / 用 radvd
若网关是交换机/防火墙，要开 RA 服务
```

```bash
sudo ip netns exec v61 sysctl net.ipv6.conf.w1.accept_ra
# 预期：1（接受 RA）；为 0 则不接受，SLAAC 不生效
```

### 第 3 步：双栈"优先走哪个"

```bash
cat /etc/gai.conf 2>/dev/null | grep -v '^#' | head -5 || echo "默认按 RFC 6724：优先 GUA v6"
getent ahosts example.com | head -4
# 预期：能看到 v4/v6 排序；必要时用 gai.conf 调偏好
```

| 现象 | 处置 |
| --- | --- |
| v6 不通但应用先试 v6，卡顿 | 修 v6 或调 `gai.conf` 优先 v4 |
| 只想监听 v4 | `bind 0.0.0.0` 而非 `::` |
| 想双栈 | `bind ::` 并开 `IPV6_V6ONLY=0` |

### 第 4 步：上线检查清单

```bash
cat > ipv6_check.md <<'MD'
- [ ] 每业务段一个 /64（不切小）
- [ ] ULA 与 GUA 对应
- [ ] 防火墙放行 ICMPv6（NDP/RA/PMTU）
- [ ] RA 服务与 SLAAC 或 DHCPv6 分工明确
- [ ] DNS 有 AAAA 记录
- [ ] 监控覆盖 v6（很多监控只测 v4）
- [ ] 双栈优先策略已确认（gai.conf / 应用配置）
- [ ] 回退方案：能单独关 v6 而不影响 v4
MD
cat ipv6_check.md
# 预期：八项
```

### 第 5 步：清理

```bash
for n in v61 v62 r6; do sudo ip netns del $n 2>/dev/null; done
rm -f ndp.txt
echo cleaned
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 有 v6 地址 ping 不通 | 缺路由/ICMPv6 被拦 | `ip -6 route`、`nft` |
| 地址显示 dadfailed | 地址冲突 | `ip -6 addr` |
| SLAAC 不生效 | RA 未发/accept_ra=0 | `sysctl` |
| 应用卡顿后回落 v4 | v6 半通 | 先修 v6 或调优先级 |
| DNS 无 AAAA | 只配了 A | `dig AAAA` |
| 监控看不到 v6 | 只测 v4 | 加 v6 探测 |

## 六、五个坑

1. **把 /64 切小**
   现象：SLAAC 失效。
   怎么避免：终端段永远 /64。

2. **禁 ICMPv6**
   现象：整个 v6 断。
   怎么避免：放行 NDP/RA/PTB。

3. **只配地址不配路由**
   现象：同段通、跨段不通。
   怎么避免：`ip -6 route` 双向都配。

4. **以为 v6 不需要防火墙**
   现象：内网设备直接暴露。
   怎么避免：v6 也做默认拒绝。

5. **只测 v4 监控**
   现象：v6 故障无人知。
   怎么避免：监控加 v6 探测。

## 七、本章要点与练习

**要点**

- 终端段必须 /64，VLAN 号可直接做第 4 段；
- ULA 与 GUA 一一对应；
- SLAAC 依赖 RA，DHCPv6 只补 DNS 等；
- ICMPv6 不能禁，NDP 等价于 ARP；
- 双栈要定优先级，监控要覆盖 v6。

**练习**

1. 用 `plan6.py` 把你的 /48 切成 /64 并列表。
2. 用 netns 配通 v4+v6 双栈，验证 ping 与 ping -6。
3. 抓一次 NDP 的 NS/NA。
4. 造"有地址不通"，用三条命令定位到 ICMPv6 被拦。
5. 用 `ipv6_check.md` 给你的环境做一次自评。
