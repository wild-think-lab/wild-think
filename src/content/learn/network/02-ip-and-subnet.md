---
title: 第 2 章 · IP 与子网：地址怎么定位一台机器（手把手，含两种划分方案）
module: 入门篇
summary: 从 32 位地址讲到 CIDR 与掩码运算，用 ipcalc 和一段 Python 验证网段判定，再给"等长划分"与"VLSM"两套方案对照，最后用 netns 加路由证明"同网段直连、跨网段转发"。
minutes: 210
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker、不需要第二台机器**：全部实验用 `ip netns` 在本机完成，地址段用私有地址，不碰你的真实网络。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky/Alma/CentOS 8+） | `sudo dnf install -y ipcalc iproute` | 推荐 |
| yum（CentOS 7） | `sudo yum install -y ipcalc iproute` | 已 EOL，源需换 vault |
| apt（Ubuntu/Debian） | `sudo apt update && sudo apt install -y ipcalc iproute2` | 推荐 |
| 不装也行 | 用本章的 `subnet.py`（纯 Python 标准库 `ipaddress`） | 任何系统 |

### 四发行版差异

| 操作 | CentOS 7 | CentOS 8+/Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装包 | `yum` | `dnf` | `apt` | `apt` |
| ip 命令包名 | `iproute` | `iproute` | `iproute2` | `iproute2` |
| 看地址 | `ip -br a`（`ifconfig` 需 net-tools） | `ip -br a` | `ip -br a` | `ip -br a` |
| 网络配置 | `network-scripts` | `NetworkManager`/`nmcli` | netplan | `/etc/network/interfaces` |

> CentOS 7 的 `ifconfig`、`route` 属于 net-tools，默认可能没装；**统一用 `ip` 系列命令**，四家都一样。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Linux 主机 | 能 `sudo`，能建 netns |
| Python 3 | 跑 `subnet.py`（可选） |

```bash
ip -V; python3 -V; which ipcalc || echo "没装 ipcalc，用 subnet.py 代替"
# 预期：打印版本；有无 ipcalc 都能继续
```

## 一、先弄懂：地址里有两部分

### IP = 网络号 + 主机号

```text
192.168.10.37/24
  → 前 24 位是网络号：192.168.10
  → 后 8 位是主机号：37
  → 网段：192.168.10.0/24，可用 .1–.254，广播 .255
```

### 掩码怎么算"在不在同一网段"

| 掩码 | 位数 | 每网段可用主机 | 典型用途 |
| --- | --- | --- | --- |
| /24 | 255.255.255.0 | 254 | 普通办公网 |
| /25 | 255.255.255.128 | 126 | 拆两半 |
| /26 | 255.255.255.192 | 62 | 小部门 |
| /30 | 255.255.255.252 | 2 | 点对点互联 |
| /32 | 255.255.255.255 | 1 | 单主机路由 |

判定规则：**两台机器各自 IP 与自己的掩码做与运算，结果相同就是同网段，直接 ARP；不同则交给网关。**

### 两个必须记住的坑

| 坑 | 说明 |
| --- | --- |
| 掩码写错 | `192.168.10.37/24` 与 `192.168.10.200/25` 看着像同段，其实不同段 |
| .0 和 .255 | /24 里 .0 是网络号、.255 是广播，都不能配给主机 |

## 二、动手 A：用工具验证网段判定

### 第 1 步：ipcalc 看一个网段

```bash
ipcalc -n -b 192.168.10.37/24
# 预期：Network=192.168.10.0/24  Broadcast=192.168.10.255  HostMin=192.168.10.1  HostMax=192.168.10.254
```

### 第 2 步：判断两个地址是否同段

```bash
cat > subnet.py <<'PY'
import ipaddress, sys

def same_net(a, b):
    na = ipaddress.ip_interface(a).network
    nb = ipaddress.ip_interface(b).network
    return na == nb, na, nb

cases = [
    ('192.168.10.37/24', '192.168.10.200/24'),
    ('192.168.10.37/24', '192.168.10.200/25'),   # 掩码不同 → 不同段
    ('10.0.0.5/30', '10.0.0.6/30'),
    ('10.0.0.5/30', '10.0.0.9/30'),
]
for a, b in cases:
    ok, na, nb = same_net(a, b)
    print(f'{a:<20}{b:<20}同段={ok}  ({na} vs {nb})')
PY
python3 subnet.py
# 预期：第 2 组为 False —— 掩码不同，网段就不同
```

### 第 3 步：算一个网段能装多少主机

```bash
python3 - <<'PY'
import ipaddress
for cidr in ('192.168.10.0/24', '192.168.10.0/26', '10.0.0.0/30', '172.16.0.0/22'):
    n = ipaddress.ip_network(cidr)
    print(f'{cidr:<20}可用主机 {n.num_addresses - 2:>5}  范围 {n[1]}–{n[-2]}')
PY
# 预期：/24 → 254，/26 → 62，/30 → 2，/22 → 1022
```

## 三、动手 B：两套划分方案

### 第 1 步：等长划分（简单但浪费）

需求：`192.168.50.0/24` 分给 4 个部门，每部门 ≤60 台。

```bash
python3 - <<'PY'
import ipaddress
base = ipaddress.ip_network('192.168.50.0/24')
subs = list(base.subnets(new_prefix=26))     # 4 个 /26
for i, s in enumerate(subs, 1):
    print(f'部门{i}  {s}  可用 {s.num_addresses-2} 台  范围 {s[1]}–{s[-2]}')
print('\n浪费：每段 62 可用，只用 60 → 看着不浪费，但如果某部门只要 10 台就很浪费')
PY
# 预期：4 段 /26，各 62 台
```

### 第 2 步：VLSM（按需分配）

需求：A 100 台、B 50 台、C 20 台、D 2 台（点对点）。

```bash
cat > vlsm.py <<'PY'
import ipaddress

base = ipaddress.ip_network('192.168.50.0/24')
need = [('A', 100), ('B', 50), ('C', 20), ('D', 2)]   # 必须按需求从大到小

free = [base]
plan = []
for name, hosts in need:
    need_size = hosts + 2                     # 网络号 + 广播
    prefix = 32 - (need_size - 1).bit_length()  # 找到刚好装下的前缀
    # 找一个足够大的空闲块
    free.sort(key=lambda n: n.prefixlen)
    for blk in free:
        if blk.prefixlen <= prefix:
            sub = next(blk.subnets(new_prefix=prefix))
            free.remove(blk)
            # 剩余部分继续放回空闲池
            free.extend(blk.address_exclude(sub))
            plan.append((name, hosts, sub))
            break

for name, hosts, sub in plan:
    used = sub.num_addresses - 2
    print(f'{name}: 需要 {hosts:>3} 台 → {str(sub):<20} 提供 {used:>3} 台  浪费 {used-hosts:>3}')
print(f'\n剩余可分配：{sum(b.num_addresses for b in free)} 个地址')
PY
python3 vlsm.py
# 预期：A=/25、B=/26、C=/27、D=/30，浪费明显小于等长划分
```

| 方案 | 优点 | 缺点 |
| --- | --- | --- |
| 等长 | 好算、好记 | 小需求也占大块 |
| VLSM | 省地址 | 必须按需求降序分配，易配错掩码 |

### 第 3 步：把方案写成配置（以 ip 命令为例）

```bash
# 演示：把 A 部门的地址配到一台 netns 上（不碰你真机）
sudo ip netns add deptA
sudo ip link add va type veth peer name vb
sudo ip link set vb netns deptA
sudo ip addr add 192.168.50.1/25 dev va
sudo ip link set va up
sudo ip netns exec deptA ip addr add 192.168.50.2/25 dev vb
sudo ip netns exec deptA ip link set vb up
sudo ip netns exec deptA ip link set lo up
ping -c2 192.168.50.2
# 预期：通（同 /25 网段，直连）
```

> 注意主机侧 `va` 是 `192.168.50.1/25`，落在 A 段 `.0–.127` 内；如果误配 `/24`，网段判定就变成整段，跨段判断会出错。

## 四、动手 C：证明"同段直连、跨段转发"

### 第 1 步：跨段不通（没有路由）

```bash
sudo ip addr add 192.168.60.1/24 dev va      # 换到另一个网段
sudo ip addr del 192.168.50.1/25 dev va
ping -c2 192.168.50.2
# 预期：Network is unreachable 或 100% packet loss（没有到 50 段的路由）
```

### 第 2 步：加一条路由就通

```bash
sudo ip route add 192.168.50.0/25 via 192.168.60.2 dev va || true
# 若本机没有 60 段的对端，改为把地址退回 50 段验证直连：
sudo ip addr del 192.168.60.1/24 dev va
sudo ip addr add 192.168.50.1/25 dev va
ping -c2 192.168.50.2
# 预期：恢复可达
ip route get 192.168.50.2
# 预期：192.168.50.2 dev va src 192.168.50.1（直连，无 via）
```

### 第 3 步：加一个网关，看"经谁转发"

```bash
sudo ip netns add gw
sudo ip link add vg type veth peer name vh
sudo ip link set vh netns gw
sudo ip addr add 192.168.70.1/24 dev vg
sudo ip link set vg up
sudo ip netns exec gw ip addr add 192.168.70.2/24 dev vh
sudo ip netns exec gw ip link set vh up
sudo ip netns exec gw ip link set lo up
sudo ip netns exec gw sysctl -w net.ipv4.ip_forward=1
sudo ip route add 192.168.80.0/24 via 192.168.70.2 dev vg
ip route get 192.168.80.10
# 预期：192.168.80.10 via 192.168.70.2 dev vg —— 有关键字 via 就是"转发"
```

| 输出 | 含义 |
| --- | --- |
| `dev va src ...` 无 via | 同网段直连 |
| `via 192.168.70.2 dev vg` | 交给网关转发 |

### 第 4 步：清理

```bash
sudo ip netns del deptA; sudo ip netns del gw
sudo ip link del va 2>/dev/null; sudo ip link del vg 2>/dev/null
sudo ip netns list
# 预期：无输出
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 同机房两台机器不通 | 掩码不一致 | 双方 `ip -br a` 的 /位数 |
| 能 ping 网关不通外网 | 缺默认路由/NAT | `ip route`、`iptables -t nat -L` |
| 配了地址仍 unreachable | 没 `up` 或没 lo | `ip -br a` 状态 |
| VLSM 后部分机器不通 | 掩码配错（用了父网段掩码） | 每台机器的 /位数 |
| 地址冲突 | 手工配了重复 IP | `arping -D` 检测 |
| 跨段通但很慢 | 走了错误的网关 | `ip route get <目标>` |

## 六、五个坑

1. **掩码不一致**
   现象：一台以为直连、一台以为要转发，互相不通。
   怎么避免：同段所有设备掩码必须一致。

2. **把 .0/.255 配给主机**
   现象：地址看着对，实际不通。
   怎么避免：只配 `.1`–`.254`（/24 时）。

3. **VLSM 不按降序分配**
   现象：大段没地方放，只能重排。
   怎么避免：先大后小。

4. **只加地址不加路由**
   现象：`Network is unreachable`。
   怎么避免：`ip route` 确认有默认路由或明细路由。

5. **改配置不验证**
   现象：以为改好了，实际没生效。
   怎么避免：`ip route get <目标>` 一眼看出走哪。

## 七、本章要点与练习

**要点**

- IP = 网络号 + 主机号，掩码决定分界；
- 同段靠 ARP 直连，跨段必须经网关；
- `ipcalc`/`ipaddress` 能验证任何判定，不靠心算；
- 等长划分好管但浪费，VLSM 省地址但要按降序分；
- `ip route get` 是判断"直连还是转发"的最快证据。

**练习**

1. 用 `subnet.py` 验证你公司两个地址是否同段。
2. 把 `192.168.50.0/24` 按 100/50/20/2 做 VLSM，写出每段范围。
3. 造两个 netns 同段互通，再把一台掩码改成 /26，解释为什么不通。
4. 用 `ip route get` 分别看一个同段地址和一个外网地址，指出 via 有无。
5. 清理 netns，确认无残留。
