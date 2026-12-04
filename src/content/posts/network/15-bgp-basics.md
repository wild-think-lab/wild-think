---
title: BGP 路由策略：route-map、prefix-list 与 AS-PATH 过滤怎么配
description: 讲前缀列与策略表匹配顺序、匹配前缀与动作、路径正则过滤、邻居进出方向语义，只发默认路由与验证命令。
date: 2023-10-16
tags: [路由交换,网络,排障]
---

### 起因：配完宣告，对端却收到了不该有的网段

BGP 邻居能建立，但策略没收紧：自己网段发多了，或从对端收进不该接受的前缀。本篇只讲过滤策略配置，不重复邻居报文建立，也不展开选路优先级与高可用。核心工具是 prefix-list 匹配前缀、route-map 按顺序匹配动作、AS-PATH 正则按途经 AS 过滤，挂到邻居入或出方向；另讲只发默认路由与验证命令。命令以 IOS 风格为例。

### prefix-list 与 route-map 匹配顺序

prefix-list 按前缀和掩码长度匹配路由条目，适合精确控制哪些网段允许或拒绝。route-map 由一组序号条目组成，从上往下逐条匹配，命中一条就执行对应动作并结束；都不命中则按末尾隐式拒绝。序号决定顺序，插入新条目用中间序号，便于调整策略位置。prefix-list 可以被 route-map 引用，也能直接用于过滤。

```text
# 前缀列表示例（只允许自有 /24）
# ip prefix-list OWN-24 seq 10 permit 203.0.113.0/24
# ip prefix-list OWN-24 seq 20 permit 198.51.100.0/24
# route-map 条目按序号顺序匹配
# route-map TO-ISP permit 10
# route-map TO-ISP permit 20
# route-map TO-ISP deny 30
```

写过滤先理清允许哪些、拒绝哪些，避免末尾隐式拒绝把该放行的也挡掉。prefix-list 可匹配掩码范围（le/ge），区分精确 /24 和一段掩码长度。route-map 的 permit 是匹配后执行 set 动作并放行，deny 是匹配后拒绝该路由。策略条目调整后核对顺序，匹配提前命中会让后面的规则失效。多条 list 用途分开：自有前缀、对端前缀、默认路由各建一条，便于维护。

前缀列表的匹配比访问控制列表更适合路由过滤，因为它同时比对网络号和掩码长度，能精确区分同一段地址是 /24 还是更长掩码。规划时把自有可宣告网段、需要保留的内网段、只接收不宣告的段分别建表，引用到对应 route-map 条目。策略上线前先在测试邻居或影子配置上核对匹配结果，确认放行列没有遗漏、拒绝列没有误伤合法前缀。序号留出间隔，方便日后在两条规则之间插入新条目而不必整体重排。

### match ip address prefix-list 与 set 动作

route-map 条目里用 `match` 指定匹配条件，可以匹配前缀列表、AS-PATH、社区属性等；`set` 指定匹配后修改的属性，例如修改本地优先级、团体属性、下一跳或聚合动作。一条条目可组合多个 match，条件同时满足才命中。没有 match 的条目匹配所有路由，常作为兜底动作。

```text
# 匹配前缀列表并设置动作（示例）
# route-map TO-ISP permit 10
#  match ip address prefix-list OWN-24
#  set community no-export
# route-map TO-ISP permit 20
#  set metric 100
```

`match ip address prefix-list` 把前缀筛选交给 prefix-list，route-map 负责动作编排。set 只在匹配成功的条目生效，deny 条目不做属性修改。需要重写属性时确认动作方向：是在发给对端前改，还是在接收后改。组合条件过多会让策略难维护，先按前缀大类拆分条目。改完策略用命令看实际匹配计数，确认条目被命中而不是空转。

### AS-PATH 正则过滤

AS-PATH 记录路由途经的自治系统号，正则可按路径特征过滤。`^$` 表示路径为空，即本地起源；`_65001_` 表示路径中经过 AS 65001；开头结尾锚定和下划线分隔避免部分匹配误判。用 AS-PATH 过滤可以拒绝经过特定 AS 的路由，或只接受来自特定上游的路径。

```text
# AS-PATH 正则示例
# ip as-path access-list LOCAL-RT permit ^$
# ip as-path access-list VIA-65001 permit _65001_
# route-map FROM-UP permit 10
#  match as-path access-list LOCAL-RT
```

正则里 AS 号两侧的下划线是 AS 分隔符，匹配整号而不是数字片段。锚定 `^` 和 `$` 区分路径开头、结尾和中间。AS-PATH 过滤影响路由接受与否，配错可能收不到合法上游路由。调试时先看实际收到的路径再写正则，不要凭猜。前缀过滤解决"哪些网段"，AS-PATH 过滤解决"从谁来的路径"，两者按需要组合。

### neighbor route-map in/out 方向语义

route-map 挂到邻居时有方向：`in` 作用于从该邻居收到的路由，在入库前过滤或改属性；`out` 作用于发给该邻居的路由，在宣告前过滤或改属性。同一条策略不能两个方向混用，入方向收什么、出方向发什么要分开配置。方向搞反是最常见的错误：想限制发出的网段却挂到了 in。

| 方向 | 作用对象 | 典型用途 |
| --- | --- | --- |
| neighbor ... route-map in | 收到的路由 | 过滤非法前缀、调本地优先级 |
| neighbor ... route-map out | 发出的路由 | 只宣告自有网段、改团体属性 |
| prefix-list 调用 | 路由条目匹配 | 精确允许或拒绝前缀 |
| as-path 调用 | 路径特征匹配 | 按途经 AS 过滤 |

一条邻居可有独立的入站和出站 route-map。修改出方向策略影响发给对端的可达性，修改入方向影响自己选路。排查路由收发时先确认策略挂在哪个方向，再看匹配的是哪条条目。策略变更后要让 BGP 刷新重算，软重置即可应用新策略，不必硬断邻居。多个邻居共用策略时抽出同名 route-map，差异部分单独挂。

### 只发默认路由的做法与验证

向对端只发默认路由时，出站 route-map 只匹配 0.0.0.0/0 并放行，其余前缀在条目末尾拒绝。这样自己仍有完整路由表，但通告给该邻居的只有默认路由，常用于末梢出口或简化解对端路由表的场景。前提是本地默认路由或聚合路由存在且有效。

```text
# 出站只发默认路由（示例）
# ip prefix-list DEFAULT only permit 0.0.0.0/0
# route-map OUT-DEFAULT permit 10
#  match ip address prefix-list DEFAULT
# router bgp 65000
#  neighbor 203.0.113.1 route-map OUT-DEFAULT out
```

验证看两类命令：`show ip bgp` 看本地路由表是否完整，`show ip bgp neighbors <addr> advertised-routes` 看实际发给该邻居的条目是否只剩默认路由；`show route-map` 看各条目匹配计数，确认策略被命中。接收侧用 `received-routes` 核对收进的前缀。若 advertised-routes 仍出现多余网段，检查出站 route-map 顺序和末尾兜底是否放行。策略生效后观察邻居路由表和流量走向，确认默认路由可达。

### 本章要点

- prefix-list 按前缀和掩码长度匹配，route-map 序号自上而下逐条命中，末尾隐式拒绝
- match 筛前缀、AS-PATH 等条件，set 在命中后改属性，无 match 条目作为兜底
- AS-PATH 正则用 `^$` 匹配本地起源、`_AS号_` 匹配途经 AS，下划线分隔避免片段误判
- in 过滤接收路由，out 过滤发出路由，方向不能混用，挂反是最常见错误
- 只发默认路由在出站匹配 0.0.0.0/0 放行、其余拒绝，本地表仍保留完整路由
- 用 advertised/received-routes 和 route-map 计数验证策略，软重置应用新策略不断邻居
