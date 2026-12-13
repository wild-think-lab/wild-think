---
title: 路由：一台机器"怎么知道往哪发"（手把手）
module: 入门篇
summary: 路由表是本机决定数据包走哪个接口、交给哪个下一跳的决策表，本章讲清掩码、默认路由、最长前缀匹配与回程缺失。用多路由表 + 策略路由在本机复现"为什么走错了出口"。
minutes: 180
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：都用 `ip route`（iproute2 自带）。CentOS 7 与 Rocky 9 都支持 `ip rule`/多路由表；**不需要 Docker，也不需要第二台机器**，用 netns 造"三个路由器"。

| 系统 | iproute2 | 持久化方式 | 说明 |
| --- | --- | --- | --- |
| Rocky 9 | 自带 | NetworkManager `nmcli` | 推荐 |
| Rocky 8 | 自带 | NetworkManager | 可用 |
| CentOS 7 | 自带 | `network-scripts` 里的 `route-*` | EOL，2024 已停更 |
| Ubuntu 18+/Debian 10+ | 自带 | netplan | 推荐 |

> **EOL 提醒**：CentOS 7 已停止维护，`network-scripts` 已移除（CentOS 8 起）；Rocky/Ubuntu 新版本请用 NetworkManager 或 netplan，不要照抄 `route-eth0` 文件写法。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| root/sudo | 改路由需要 |
| netns 可用 | 复现实验 |
| `ip`、`ping`、`traceroute` | 观察 |

```bash
ip -V; which ping traceroute 2>/dev/null; sudo ip netns add r-test && sudo ip netns del r-test && echo netns-ok
# 预期：工具齐全，netns 可用
```

### 装法与发行版差异（抓包与防火墙）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 抓包 | `yum install -y tcpdump` | `dnf install -y tcpdump` | `apt install -y tcpdump` | 同 Ubuntu |
| 桥接/VLAN | `yum install -y bridge-utils`（`brctl` 已弃用，优先 `ip link`） | `dnf install -y bridge-utils` | `apt install -y bridge-utils` | 同 Ubuntu |
| 防火墙 | `yum install -y nftables`；或继续用 firewalld | `dnf install -y nftables` | `apt install -y nftables`；或 `ufw` | `apt install -y nftables` |
| 路由查看 | `ip route`（iproute 自带） | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 自带的内核与 nft 版本较旧，部分 `nft` 语法（如 `inet` 家族的某些表达式）不支持，遇到就退回 `iptables` 写等价规则；Ubuntu 20.04 之后默认 `iptables` 是 nft 后端，看到 `iptables-nft` 属正常。

## 一、先弄懂：路由表是一张"决策表"

### 一条路由的五个要素

| 要素 | 例子 | 含义 |
| --- | --- | --- |
| 目的前缀 | `10.20.0.0/16` | 匹配谁 |
| 下一跳 | `via 192.168.1.1` | 交给谁 |
| 出接口 | `dev eth0` | 从哪出去 |
| 度量 | `metric 100` | 多路径时选谁 |
| 表 | `table main` | 在哪个表里 |

### 最长前缀匹配（最重要）

```text
目的 10.20.30.40，路由表里有：
  10.0.0.0/8      via A
  10.20.0.0/16    via B
  10.20.30.0/24   via C
  0.0.0.0/0       via D
命中：/24 最长 → 走 C。掩码越长越优先，与顺序无关。
```

### 三种特殊路由

| 类型 | 写法 | 用途 |
| --- | --- | --- |
| 默认路由 | `default via X` | 兜底 |
| 直连 | `10.0.0.0/24 dev eth0` | 同网段 |
| 黑洞 | `blackhole 10.99.0.0/16` | 主动丢弃 |

### 回程路由

```text
A → B 能通，需要：
  A 有到 B 的路由
  B 有回 A 的路由（回程）
只有单向 = ping 不通但 B 的抓包能看到请求
```

## 二、动手 A：读路由表与验证最长匹配

### 第 1 步：读本机路由表

```bash
ip route show
ip route show table all | head -20
# 预期：main 表含 default + 直连网段；all 表还会看到 local 表
```

| 输出片段 | 读法 |
| --- | --- |
| `default via 192.168.1.1 dev eth0 proto dhcp metric 100` | 默认路由，DHCP 下发 |
| `192.168.1.0/24 dev eth0 proto kernel scope link src 192.168.1.20` | 直连，内核自动生成 |
| `10.20.0.0/16 via 192.168.1.254 dev eth0` | 静态，走网关 |

### 第 2 步：造三个网段验证最长前缀

```bash
sudo ip netns add r1
sudo ip netns exec r1 ip link set lo up
# 用 dummy 接口模拟三条不同掩码的出口
for i in 8 16 24; do
  sudo ip netns exec r1 ip link add d$i type dummy
  sudo ip netns exec r1 ip link set d$i up
done
sudo ip netns exec r1 ip route add 10.0.0.0/8 dev d8
sudo ip netns exec r1 ip route add 10.20.0.0/16 dev d16
sudo ip netns exec r1 ip route add 10.20.30.0/24 dev d24
sudo ip netns exec r1 ip route get 10.20.30.40
# 预期：dev d24（最长前缀 /24 命中）
sudo ip netns exec r1 ip route get 10.20.99.1
# 预期：dev d16
sudo ip netns exec r1 ip route get 10.99.1.1
# 预期：dev d8
```

**`ip route get` 是排查"到底走哪"的第一条命令**，比读整张表快。

### 第 3 步：加默认路由后看变化

```bash
sudo ip netns exec r1 ip route add default dev d8
sudo ip netns exec r1 ip route get 8.8.8.8
# 预期：走 default（d8）
sudo ip netns exec r1 ip route get 10.20.30.40
# 预期：仍走 d24 —— 默认路由不会抢最长前缀
```

## 三、动手 B：三节点链路与回程缺失

### 第 1 步：造 A—R—B 三节点

```bash
sudo ip netns add A; sudo ip netns add R; sudo ip netns add B
# A-R 之间
sudo ip link add a0 type veth peer name r0
sudo ip link set a0 netns A; sudo ip link set r0 netns R
# R-B 之间
sudo ip link add r1 type veth peer name b0
sudo ip link set r1 netns R; sudo ip link set b0 netns B

sudo ip netns exec A ip addr add 10.1.0.2/24 dev a0
sudo ip netns exec R ip addr add 10.1.0.1/24 dev r0
sudo ip netns exec R ip addr add 10.2.0.1/24 dev r1
sudo ip netns exec B ip addr add 10.2.0.2/24 dev b0
for ns in A R B; do sudo ip netns exec $ns ip link set lo up; done
sudo ip netns exec A ip link set a0 up
sudo ip netns exec R ip link set r0 up; sudo ip netns exec R ip link set r1 up
sudo ip netns exec B ip link set b0 up
# 开转发（R 当路由器）
sudo ip netns exec R sysctl -w net.ipv4.ip_forward=1
# 预期：ip_forward = 1
```

### 第 2 步：只配单向路由，观察"不通"

```bash
sudo ip netns exec A ip route add 10.2.0.0/24 via 10.1.0.1
sudo ip netns exec A ping -c 2 -W 1 10.2.0.2
# 预期：100% loss（B 没有回 A 的路由）
```

### 第 3 步：在 B 上抓包确认"请求到了，回不来"

```bash
sudo ip netns exec B timeout 4 tcpdump -i b0 -n icmp &
sleep 1
sudo ip netns exec A ping -c 2 -W 1 10.2.0.2 >/dev/null
wait
# 预期：能看到 request，看不到 reply —— 典型回程缺失
```

| 抓包现象 | 结论 |
| --- | --- |
| 有 request 无 reply | 回程路由或防火墙丢 |
| 连 request 都没有 | 去程路由或二层不通 |
| request 有、reply 有但仍 loss | 中间设备丢（策略/限速） |

### 第 4 步：补回程路由，验证恢复

```bash
sudo ip netns exec B ip route add 10.1.0.0/24 via 10.2.0.1
sudo ip netns exec A ping -c 2 10.2.0.2
# 预期：通
sudo ip netns exec A traceroute -n 10.2.0.2 2>/dev/null || sudo ip netns exec A tracepath -n 10.2.0.2
# 预期：一跳 10.1.0.1，两跳到 10.2.0.2
```

## 四、动手 C：多路由表与策略路由

### 第 1 步：为什么需要多表

```text
场景：一台机器两块外网卡（电信 100M + 联通 200M）
需求：来自电信口的流量，回程必须走电信口
问题：main 表只有一条 default，回程会走错口 → 时通时不通
解法：策略路由（ip rule）+ 独立路由表
```

### 第 2 步：造两张表并按源地址选表

```bash
sudo ip netns exec R ip route add 10.9.0.0/24 dev lo table 100
sudo ip netns exec R ip route add 10.8.0.0/24 dev lo table 200
sudo ip netns exec R ip rule add from 10.1.0.2 table 100 priority 1000
sudo ip netns exec R ip rule add from 10.2.0.2 table 200 priority 1001
sudo ip netns exec R ip rule show
# 预期：两条 from 规则，priority 1000/1001，都在 main(32766) 之前
```

| 优先级 | 规则 | 含义 |
| --- | --- | --- |
| 0 | local | 本机地址 |
| 1000 | from 10.1.0.2 → table 100 | 源地址匹配走表 100 |
| 32766 | main | 默认表 |
| 32767 | default | 兜底 |

### 第 3 步：验证选表生效

```bash
sudo ip netns exec R ip route get 10.9.0.5 from 10.1.0.2
# 预期：table 100，dev lo
sudo ip netns exec R ip route get 10.9.0.5 from 10.2.0.2
# 预期：走 main（table 100 不匹配源），可能 unreachable
```

### 第 4 步：策略路由排错三连

```bash
ip rule show
ip route show table 100
ip route get <目的IP> from <源IP>
# 顺序不能反：先看规则命中哪张表，再看那张表里有什么，最后 get 验证
```

### 第 5 步：黑洞路由挡住不该出的流量

```bash
sudo ip netns exec R ip route add blackhole 10.66.0.0/16
sudo ip netns exec R ip route get 10.66.1.1
# 预期：输出含 blackhole
sudo ip netns exec R ip route del blackhole 10.66.0.0/16
```

### 第 6 步：持久化（发行版差异，必看）

| 系统 | 静态路由持久化 | 备注 |
| --- | --- | --- |
| Rocky 9 / CentOS 8+ | `nmcli con mod <con> +ipv4.routes "10.2.0.0/24 10.1.0.1"` | NetworkManager |
| CentOS 7 | `/etc/sysconfig/network-scripts/route-eth0` | 已 EOL |
| Ubuntu 18+ | netplan `routes:` 段 | `netplan apply` |
| Debian 10+ | `/etc/network/interfaces` 的 `up ip route add` | 或 systemd-networkd |

```bash
# Rocky/RHEL 系示例（只演示语法，不改本机）
# nmcli con mod eth0 +ipv4.routes "10.2.0.0/24 10.1.0.1"
# nmcli con up eth0
echo "按上表选择你系统的持久化方式：$(cat /etc/os-release | grep ^ID= )"
```

> **`ip route add` 重启即失效**。生产必须走持久化配置，否则重启后"路由没了"是最常见的低级事故。

### 第 7 步：清理

```bash
for ns in A R B r1; do sudo ip netns del $ns 2>/dev/null; done
echo cleaned
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| ping 不通，B 侧能看到请求 | 回程路由缺失 | `ip route` on B |
| 走错出口 | 多表/策略冲突 | `ip rule` + `ip route get ... from` |
| 重启后路由消失 | 未持久化 | nmcli/netplan |
| 某些源地址不通 | 策略路由只匹配部分源 | `ip rule show` |
| 目标不可达但网关正常 | 掩码配错 | `ip addr` |
| 路由存在却不生效 | 优先级被更具体路由覆盖 | `ip route get` |

## 六、五个坑

1. **只配去程**
   现象：单向通。
   怎么避免：双向都配，抓包确认。

2. **以为默认路由万能**
   现象：内网被默认路由带走。
   怎么避免：内网写明细路由。

3. **`ip route add` 忘了持久化**
   现象：重启后失联。
   怎么避免：nmcli/netplan 落盘。

4. **两条 default 无 metric**
   现象：出口随机漂移。
   怎么避免：设不同 metric 或用策略路由。

5. **策略路由规则顺序错**
   现象：规则永不命中。
   怎么避免：`ip rule show` 看 priority，小者先匹配。

## 七、本章要点与练习

**要点**

- 路由 = 前缀 + 下一跳 + 出接口 + 表；
- 最长前缀优先，与添加顺序无关；
- `ip route get` 是排查"走哪"的利器；
- 单向通 = 缺回程，抓包能定位；
- 多出口用 `ip rule` + 独立表，规则按 priority 匹配。

**练习**

1. 用 `ip route get` 验证三条不同掩码路由的命中。
2. 造 A—R—B 链路，故意只配单向路由，用 tcpdump 证明"请求到了回不去"。
3. 给一台双出口机器设计策略路由（写出 rule + table）。
4. 在你的发行版上把一条静态路由做成持久化并验证重启仍生效。
5. 解释为什么 `ip route add blackhole` 在高安全环境里有用。
