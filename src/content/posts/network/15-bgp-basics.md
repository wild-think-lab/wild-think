---
title: BGP 路由策略：route-map、prefix-list 与 AS-PATH 过滤怎么配
description: 从 in/out 方向讲清 route-map 的 match/set、prefix-list 精确宣告自有 /24、AS-PATH 过滤与 prepend 对回程的影响，附 Cisco IOS 与 FRR 语法对照和 soft reset 验证口径。
date: 2023-10-16
tags: [路由交换,网络,排障]
---

### 起因：配完宣告，对端却收到了不该有的网段

一次双线割接，出口路由器只在出方向挂了策略，把自有 /24 宣告给上游；入方向没做任何过滤。几天后 looking glass 上看到，这台设备把从另一条线学到的明细也往外送，同时把上游发来的更具体前缀全盘收下，路由表越攒越杂，个别用户回程绕到了异常链路。这类问题不是 BGP 邻居没起来，而是策略方向配反、过滤只做了一半。这篇只讲运维侧的策略配置：怎么用 prefix-list 圈定宣告范围，用 route-map 做 match/set，用 AS-PATH 过滤和 prepend 影响选路，以及改完配置怎么用 soft reset 验证，不重复选路规则的科普。

### 方向先分清：in 管收，out 管发

BGP 策略最容易栽在方向上。`in` 作用于从邻居收到的路由，决定哪些前缀被本机接受、哪些直接丢弃；`out` 作用于向邻居发出的路由，决定本机把哪些前缀宣告出去。一条 route-map 挂在 in 还是 out，语义完全不同，挂反了等于没配。

企业里最常见的疏漏就是"只配了 out 没配 in"：出方向限制了自己宣告什么，入方向却来者不拒。上游如果推送了更具体的前缀、或者一条被泄露的默认路由，本机照单全收，轻则路由表膨胀，重则流量被引到错误路径。稳妥做法是两侧都配：out 只宣告注册在自己名下的前缀，in 只接受对等方应当发来的前缀范围。

### prefix-list：把"只宣告自己的 /24"写死

前缀过滤比 distribute-list 精确，能同时匹配地址和掩码长度。只宣告自有网段时，先写一条精确匹配的 prefix-list，再挂到出方向。

Cisco IOS：

```
ip prefix-list OWN-PREFIX seq 5 permit 203.0.113.0/24
! 其余前缀默认拒绝，不必再写 deny
router bgp 65001
 neighbor 203.0.113.1 remote-as 65002
 neighbor 203.0.113.1 prefix-list OWN-PREFIX out
```

FRR（vtysh 配置）：

```
ip prefix-list OWN-PREFIX seq 5 permit 203.0.113.0/24
router bgp 65001
 neighbor 203.0.113.1 remote-as 65002
 neighbor 203.0.113.1 prefix-list OWN-PREFIX out
```

需要放通一段地址范围时，prefix-list 可以用 `ge`、`le` 限定掩码区间；只写地址不带长度则精确匹配该 /24。配完先在本地看 advertised-routes，确认出去的只有目标网段，再去对端或 looking glass 核对。

### route-map：match 挑路由，set 改属性

prefix-list 负责"哪些前缀"，route-map 负责"挑出来之后做什么"。route-map 由序号从小到大逐条匹配，命中一条就按该条的动作执行；末尾隐含一条 deny。match 可以挂前缀列表、AS-PATH 列表、度量值等，set 用来改 local-pref、metric、AS-PATH、团体属性等。

Cisco IOS 出方向示例，给发给上游的路由打上度量：

```
route-map TO-ISP permit 10
 match ip address prefix-list OWN-PREFIX
 set metric 100
router bgp 65001
 neighbor 203.0.113.1 route-map TO-ISP out
```

FRR 对应写法：

```
route-map TO-ISP permit 10
 match ip address prefix-list OWN-PREFIX
 set metric 100
router bgp 65001
 neighbor 203.0.113.1 route-map TO-ISP out
```

判断取舍：一条 route-map 里 permit 才会继续处理 set；被 deny 的路由不进入策略。新增策略条目时注意序号间隔，方便以后插规则，不要把序号写死成连续的 1、2、3。

### AS-PATH 过滤与 prepend：管得住别人，也调得动回程

AS-PATH 是路由经过的 AS 序列。入方向可以用 AS-PATH 访问列表只接受来自指定对等 AS 的路由，挡住来路不明的前缀；出方向则常用 prepend 把自己的 AS 号在路径前多叠几层，让这条路径在外部看来更长，从而引导回程流量优先走另一条线。

要分清两类策略的作用域：影响本机出去走哪条路，靠 local-pref、weight 这类本机属性；影响别人回来走哪条路，才靠 prepend、MED、团体属性这类对外宣告的信息。prepend 叠几层、叠哪条线，是为了让外部选路偏向预期链路，不是越多越好，叠得过长可能让路径在某些对等方那里直接被丢弃。

Cisco IOS AS-PATH 过滤：

```
ip as-path access-list 1 permit ^65002$
route-map FROM-ISP permit 10
 match as-path 1
router bgp 65001
 neighbor 203.0.113.1 route-map FROM-ISP in
```

prepend 示例（Cisco IOS）：

```
route-map PREPEND permit 10
 match ip address prefix-list OWN-PREFIX
 set as-path prepend 65001 65001
```

FRR 的 AS-PATH 列表与 route-map 语法与上面接近，具体关键字以 vtysh 帮助和官方文档为准。

### 改完怎么验证：soft reset 与路由刷新

策略改完不会自动重新协商已有路由。硬重置（clear 整条邻居）会中断会话、触发全量重收，生产上尽量避免。soft reset 让设备在不断邻接的前提下，按新策略重新应用路由：入方向如果邻居协商了 route-refresh 能力，设备可以请求对端重发路由；否则部分平台需要预先配置 inbound soft-reconfiguration 缓存收到的路由。

Cisco IOS：

```
clear ip bgp 203.0.113.1 soft out
clear ip bgp * soft in
```

FRR（vtysh）：

```
clear bgp * soft
show bgp summary
show bgp neighbors 203.0.113.1 advertised-routes
show bgp neighbors 203.0.113.1 received-routes
```

验证顺序：先看邻居状态仍是 Established，再核对本机 RIB 里的入向前缀是否符合过滤预期，最后看 advertised-routes 和外部 looking glass。策略没生效时，先查 route-map 挂在哪个方向、序号有没有被前面的条目拦截，再查 prefix-list 本身是不是写错了掩码。

### 两种语法对照

| 用途 | Cisco IOS | FRR |
| --- | --- | --- |
| 前缀列表 | `ip prefix-list OWN seq 5 permit 203.0.113.0/24` | `ip prefix-list OWN seq 5 permit 203.0.113.0/24` |
| 挂出方向 | `neighbor x prefix-list OWN out` | `neighbor x prefix-list OWN out` |
| 策略挂接 | `neighbor x route-map TO-ISP out` | `neighbor x route-map TO-ISP out` |
| AS-PATH 过滤 | `ip as-path access-list 1 permit ^65002$` | `ip as-path access-list 1 permit ^65002$` |
| 软重置 | `clear ip bgp * soft` | `clear bgp * soft` |

### 本章要点

- 先分清 in 管收、out 管发，两侧都要过滤，只配出方向等于把入向敞开
- prefix-list 同时匹配地址与掩码，宣告自有网段用精确 /24，避免更具体前缀外泄
- route-map 按序号逐条匹配，match 挑路由、set 改属性，末尾隐含 deny
- prepend 只影响回程选路，本机出向选路要靠 local-pref 这类本机属性，二者不要混用
- 改策略后用 soft reset 重应用路由，优先核对 advertised-routes 与 received-routes，而不是直接硬重置邻居
- 语法差异主要在平台命令入口，前缀列表与 AS-PATH 列表的语义两边基本一致
