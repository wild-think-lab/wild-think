---
title: BGP 入门：多线接入与路由选路（手把手）
module: 进阶篇
summary: 讲清 BGP 入门概念，AS 与对等建立、选路属性先后与多线接入常见不通原因。本章用两份配置逐行解释"为什么两条线却只走一条"，并用脚本复现选路决策顺序。
minutes: 185
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 不需要真 BGP 会话**：本章以配置解读 + 选路决策脚本为主。想真跑，可用 `bird` 或 `frr` 在本机两个 netns 之间建 eBGP（离线可行）。

| 系统 | 装 FRR | 装 bird | 说明 |
| --- | --- | --- | --- |
| Rocky 9/8 | `dnf install -y frr` | `dnf install -y bird` | 推荐 |
| CentOS 7 | `yum install -y frr` | `yum install -y bird` | 已 EOL |
| Ubuntu/Debian | `apt install -y frr` | `apt install -y bird2` | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3 | 选路决策模拟 |
| FRR/bird（可选） | 真跑会话 |
| 两台 netns（可选） | eBGP 对等 |

```bash
python3 -V; command -v vtysh bird 2>/dev/null || echo "可选：未装 FRR/bird，本章用脚本演示也可完成"
mkdir -p ~/cn-lab/net11 && cd ~/cn-lab/net11
# 预期：Python 可用即可开始
```

## 一、先弄懂：BGP 是什么、不做什么

### 一句话

```text
BGP 是"自治系统之间"交换路由的协议：告诉对方"我能到达哪些网段"
它不负责快，负责"可控与可策略" —— 选路靠属性，不靠带宽
```

### 五个基本概念

| 概念 | 含义 |
| --- | --- |
| AS | 自治系统，一个管理域，有 ASN |
| eBGP | 不同 AS 之间（跨运营商） |
| iBGP | 同一 AS 内部（传递外部路由） |
| 对等体 Peer | 建立会话的邻居 |
| 前缀 Prefix | 宣告的网段 |

### 为什么"两条线只走一条"

```text
默认 BGP 只选一条最优路径（不是负载均衡）
想双线都用，需要：
  1 本地优先级/AS-PATH 精心设计
  2 或 maximum-paths（多路径负载）
  3 或按源/目的做策略路由
```

## 二、动手 A：读懂一条 BGP 路由

### 第 1 步：解析一条真实格式的路由

```bash
cat > route.txt <<'EOF'
BGP routing table entry for 203.0.113.0/24, version 42
Paths: (2 available, best #1, table default)
  Advertised to update-groups: 3
  65001 65010
    203.0.113.1 from 203.0.113.1 (203.0.113.1)
      Origin IGP, metric 0, localpref 100, valid, external, best
      Last update: Wed Dec 10 10:00:00 2026
  65002 65020 65010
    198.51.100.1 from 198.51.100.1 (198.51.100.1)
      Origin IGP, metric 0, localpref 100, valid, external
EOF
cat route.txt
# 预期：两条路径，第一条标 best
```

| 字段 | 读法 |
| --- | --- |
| `65001 65010` | AS-PATH，越短越优 |
| `localpref 100` | 本地优先级，越大越优（仅本地有效） |
| `metric 0` | MED，向同一 AS 建议入口 |
| `external` | eBGP 学来的 |
| `best` | 当前选中 |

### 第 2 步：选路决策顺序（背下来）

```text
1 Weight（Cisco 私有，越大越优）
2 Local Preference（越大越优，AS 内传播）
3 本地始发（自己 network 宣告的优先）
4 AS-PATH 最短
5 Origin（IGP < EGP < Incomplete）
6 MED（越小越优，同 AS 间比较）
7 eBGP 优于 iBGP
8 到 Next-Hop 的 IGP metric 最小
9 最老的 eBGP 会话（稳定优先）
10 Router ID 最小
```

> 只需记住前四条能解决 80% 的"为什么走这条"。

## 三、动手 B：用脚本复现选路

### 第 1 步：实现前六条比较

```bash
cat > bestpath.py <<'PY'
paths = [
    {'name': 'ISP-A', 'weight': 0, 'localpref': 100, 'origin_local': False,
     'aspath': [65001, 65010], 'origin': 'IGP', 'med': 0, 'ebgp': True, 'igp_cost': 10},
    {'name': 'ISP-B', 'weight': 0, 'localpref': 200, 'origin_local': False,
     'aspath': [65002, 65020, 65010], 'origin': 'IGP', 'med': 0, 'ebgp': True, 'igp_cost': 20},
]

ORIGIN_RANK = {'IGP': 0, 'EGP': 1, 'Incomplete': 2}

def key(p):
    return (
        -p['weight'],
        -p['localpref'],
        0 if p['origin_local'] else 1,
        len(p['aspath']),
        ORIGIN_RANK[p['origin']],
        p['med'],
        0 if p['ebgp'] else 1,
        p['igp_cost'],
    )

for p in sorted(paths, key=key):
    print(f"{p['name']:<8} localpref={p['localpref']:<4} aspath_len={len(p['aspath'])} key={key(p)}")
print('\n最优:', sorted(paths, key=key)[0]['name'])
PY
python3 bestpath.py
# 预期：ISP-B 胜出（localpref 200 > 100，虽然 AS-PATH 更长）
```

| 结论 | 说明 |
| --- | --- |
| localpref 优先级高于 AS-PATH | 前四条顺序不能乱 |
| 想让某线优先 | 调 localpref 最直接 |

### 第 2 步：改 AS-PATH 实现"入向引流"

```bash
cat > aspath_prepend.py <<'PY'
# 想让自己从 ISP-A 进来：给 ISP-B 方向 prepend 自己的 AS
def aspath(peer, prepend=0):
    base = [65000, 65010]
    # 从对端看：对端会看到我们 prepend 的次数
    return [65000] * (1 + prepend) + [65010]

for peer, pre in (('ISP-A', 0), ('ISP-B', 3)):
    p = aspath(peer, pre)
    print(f'{peer} 看到 AS-PATH: {" ".join(map(str,p))}  长度={len(p)}')
print('\n对端选最短 → 会从 ISP-A 进来')
PY
python3 aspath_prepend.py
# 预期：ISP-B 方向长度 5，不被优先
```

> 注意：prepend 只影响**入向**（别人怎么进来）；出向由本地 localpref 决定。这是最容易搞反的一点。

### 第 3 步：想双线都用怎么办

| 方案 | 做法 | 副作用 |
| --- | --- | --- |
| 多路径 | `maximum-paths 2` | 需硬件/内核支持，可能乱序 |
| 按源分流 | 策略路由 | 维护复杂 |
| 按业务分流 | 不同网段走不同线 | 规划要求高 |
| 主备 | 备线 localpref 低 | 备线闲置 |

## 四、动手 C：多线接入常见故障

### 第 1 步：五个典型现象

| 现象 | 原因 | 证据 |
| --- | --- | --- |
| 只走一条 | 选路属性故意/无意偏置 | `show ip bgp` 的 localpref |
| 时通时断 | 双线都宣告，回程不一致 | 两端 `traceroute` |
| 外面进不来 | 未宣告前缀/被上游过滤 | 上游 `show ip bgp <prefix>` |
| 进来了但很慢 | 次优路径（绕行） | `traceroute` 跳数 |
| 断了不切换 | 无 BFD/无备用路径 | 会话状态 |

### 第 2 步：会话建立四要素

```text
1 IP 可达（底层能通，通常直连或静态路由）
2 AS 号正确（eBGP 直连默认要求同网段，或 ebgp-multihop）
3 端口 179 放行
4 认证/版本/TTL 匹配
```

```bash
cat > bgp_check.sh <<'SH'
#!/usr/bin/env bash
IP=${1:?对端IP}
echo "== 1 底层可达 =="; ping -c 2 -W 1 "$IP" | tail -1
echo "== 2 179 端口 =="; timeout 3 bash -c "echo > /dev/tcp/$IP/179" 2>/dev/null && echo "179 可连" || echo "179 不通（被拦或未监听）"
echo "== 3 路由 =="; ip route get "$IP" | head -1
echo "== 4 本机 BGP 状态（若装了 FRR）=="; vtysh -c "show bgp summary" 2>/dev/null | head -8 || echo "未装 FRR"
SH
chmod +x bgp_check.sh && ./bgp_check.sh 127.0.0.1
# 预期：四段，179 不通属正常（本机没跑 BGP）
```

### 第 3 步：FRR 最小配置（真跑时用）

```bash
cat > frr_sample.conf <<'CONF'
! 本机 AS 65000，与上游 65001 建 eBGP
router bgp 65000
 bgp router-id 10.0.0.1
 neighbor 203.0.113.1 remote-as 65001
 neighbor 203.0.113.1 description ISP-A
 !
 address-family ipv4 unicast
  network 198.51.100.0/24
  neighbor 203.0.113.1 activate
  neighbor 203.0.113.1 route-map FROM-A in
 exit-address-family
!
route-map FROM-A permit 10
 set local-preference 200
!
CONF
cat frr_sample.conf
# 预期：能对上"network 宣告 + localpref 偏置"
```

### 第 4 步：变更安全五条

```bash
cat > bgp_change.md <<'MD'
1 改前导出配置并记录当前 best path
2 先在测试 AS/实验环境验证 route-map
3 一次只改一个属性（localpref 或 prepend，别同时）
4 改后立即看：会话是否 Established、best 是否变化、业务是否通
5 准备回滚命令（no 开头）
MD
cat bgp_change.md
# 预期：五条，能直接照着做
```

### 第 5 步：读懂"为什么突然绕路"

```bash
cat > why_detour.md <<'MD'
排查顺序：
1 show ip bgp <prefix>        → 看有几条路径、谁是 best、为什么
2 比对 localpref / aspath     → 属性是否被改
3 traceroute 到目标           → 实际路径跳数
4 问上游是否调整了策略        → 最常见原因（对端变更）
5 看是否有更具体前缀（/25 抢了 /24）
MD
cat why_detour.md
# 预期：五步定位
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 只有一条路径被选 | 属性偏置 | `show ip bgp` |
| 会话 Idle/Active | 底层不可达/AS 错/179 拦 | `bgp_check.sh` |
| 宣告了但外部收不到 | 上游过滤/未宣告 | 上游侧查询 |
| 双线时通时断 | 回程不一致 | 两端 traceroute |
| 突然绕远 | 对端策略变更 | 路径属性 diff |
| 主断不切 | 无 BFD/无备路径 | 会话与 BFD 状态 |

## 六、五个坑

1. **搞反 prepend 的方向**
   现象：以为能控出向。
   怎么避免：prepend 只影响入向。

2. **同时改多个属性**
   现象：不知哪个生效。
   怎么避免：一次一个。

3. **忘了宣告前缀**
   现象：会话 up 但外部进不来。
   怎么避免：`network` 或重分发。

4. **以为 BGP 会负载均衡**
   现象：一条线跑满一条闲。
   怎么避免：显式配多路径或分流。

5. **不设最大前缀数**
   现象：对端误宣告几十万条，内存爆。
   怎么避免：`maximum-prefix`。

## 七、本章要点与练习

**要点**

- BGP 交换"可达性"，选路靠属性；
- 前四条：Weight > LocalPref > 本地始发 > AS-PATH；
- prepend 管入向，localpref 管出向；
- 会话要四要素齐备；
- 多线不全用是设计结果，不是故障。

**练习**

1. 用 `bestpath.py` 改 localpref，观察最优路径变化。
2. 用 `aspath_prepend.py` 让入向从指定 ISP 进来。
3. 用 `bgp_check.sh` 检查一个对等体的四要素。
4. 解释"双线只走一条"的三种原因。
5. 写出你环境的 BGP 变更五步安全流程。
