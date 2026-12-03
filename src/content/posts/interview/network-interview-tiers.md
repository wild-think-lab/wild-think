---
title: 网络面试：BGP 与 OSPF 运维题怎么答
description: BGP 邻居起不来的排查顺序、路由优选顺序口头表达、OSPF 邻居状态机与卡在 ExStart 的原因、区域划分与 LSA 类型、选路与负载分担，答题先给排查路径再给命令。
date: 2026-11-20
tags: [面试,路由交换,网络]
---

### 起因：面试问“BGP 邻居一直 Idle，你怎么查”，先背协议定义不如先给排查路径

路由协议面试题，候选人最容易一上来讲 BGP 属性、OSPF 报文类型，但被追问“邻居起不来先看什么”时答不出顺序。运维题的高分答案是先给排查路径：先看邻居状态摘要，再按三层（IP 可达、端口/认证、参数匹配）逐层剥离，最后才落到具体命令。这篇按 BGP 邻居排查、路由优选、OSPF 状态机、区域与 LSA、选路分担五条线整理，命令以 Cisco/华为通用口径为主，具体参数随设备版本为准。

### BGP 邻居起不来：排查顺序

**结论**：先看 `show ip bgp summary`（华为对应 `display bgp peer`），定位邻居处于 Idle/Active/Connect 哪一步，再按可达性、TCP 端口、认证与参数匹配逐层查。

| 状态 | 含义 | 优先排查方向 |
| --- | --- | --- |
| Idle | 未开始或被策略拒绝 | 邻居配置、路由是否可达、认证 |
| Active | 主动尝试 TCP 连接 | 对端是否监听、端口 179、更新源地址 |
| OpenSent | TCP 已建，协商中 | AS 号、认证密钥、hold time、router-id |

```text
show ip bgp summary              # 看邻居状态与最后报错（Cisco 口径）
ping <peer-ip>                   # 三层可达性
show tcp brief | include 179     # TCP 179 是否建立
show running-config | section router bgp
```

常见不匹配点：本地与对端 AS 号填反、`update-source` 指定的源地址与对端 neighbor 地址不一致、认证密钥两边不同、直连或非直连邻居缺少多跳设置。先确认配置里的 AS 号、邻居地址、更新源三处一致，再谈属性优选。

### 路由优选顺序：口头表达怎么说

BGP 选路按属性顺序比较，常见口径是：weight（Cisco 私有）→ local preference → 本地始发 → AS-path 长度 → 起源类型 → MED → eBGP 优先于 iBGP → IGP 到下一跳的度量。答题时不用背完整表，重点讲清“先比本地可控的偏好，再比路径长短，最后比来源与度量”，并说明 MED 只在相邻 AS 间比较、默认不跨 AS。具体属性优先级以设备厂商文档为准。

### OSPF 邻居状态机与卡在 ExStart

OSPF 邻居状态依次为 Down → Init → 2-Way → ExStart → Exchange → Loading → Full。卡在不同状态对应不同问题：

```text
show ip ospf neighbor            # 看邻居停留在哪一状态
show ip ospf interface <if>      # 看区域、Hello/Dead 间隔、网络类型
```

**卡在 ExStart 的常见原因**：MTU 不一致——双方在协商初始 DBD 报文时比较接口 MTU，一边 MTU 大于对端就无法进入 Exchange；其次是 router-id 冲突、邻居间网络类型不匹配（如一边 Broadcast 一边 point-to-point）。Hello/Dead 间隔不一致则通常卡在 Init/2-Way 之前。排查先核对 MTU、router-id、区域号、Hello/Dead 间隔与网络类型。

### 区域划分与 LSA 类型

**结论**：OSPF 用区域控制泛洪范围，骨干区域 Area 0 必须存在，非骨干区域都连到 Area 0；LSA 按类型传播不同范围的路由信息。

| LSA 类型 | 产生者 | 传播范围 |
| --- | --- | --- |
| Type 1 Router LSA | 路由器自身 | 本区域 |
| Type 2 Network LSA | DR | 本区域 |
| Type 3 Summary LSA | ABR | 跨区域 |
| Type 5 External LSA | ASBR | 自治系统内 |

虚链路用于修补物理上未直连 Area 0 的区域，但属于临时补救；末梢区域（Stub）不接收 Type 5 外部路由，能减少路由器 LSDB 规模。具体区域类型与 LSA 行为以设备版本文档为准。

### 选路与负载分担

OSPF 按开销（cost）选最短路径，支持等价路径负载分担；BGP 默认单路径优选，需要通过配置实现多路径。答题时区分两类：IGP 的等价分担看度量是否相等；BGP 多路径受限于 AS-path、MED 等是否一致，且厂商实现不同。现场要先确认当前路由表实际走哪条，再谈为什么分流不均。

排查分流不均时，先看路由表里同一前缀有几条下一跳，再逐条比对 cost/metric 是否相等；只有度量完全一致的路径才会进入分担组。BGP 侧还要注意团体属性、路由策略可能把其中一条路径过滤或抬高了偏好，表面看两条邻居都在，实际只有一条进了路由表。这类题的回答顺序仍是：先查路由表现状，再回到邻居与属性配置，不要先假设是链路质量问题。

### 答题套路：先路径后命令

网络运维题先讲排查顺序，再给命令：状态摘要定位卡点 → 三层可达 → 端口与协议 → 参数匹配（AS/MTU/认证/间隔）→ 最后看属性与路由表。把结论挂到可观察的状态和命令输出上，比直接复述协议概念更能体现排障经验；涉及厂商私有参数时说明以官方文档和设备命令手册为准。

### 本章要点

- BGP 邻居排查先看 summary 状态：Idle 查配置与可达，Active 查 179 与更新源，OpenSent 查 AS 号、认证与参数
- 优选顺序口头表达为本地偏好在前、路径长短其次、来源与度量在后；MED 默认只在相邻 AS 间比较
- OSPF 状态机走到 Full 才算邻接成功；卡 ExStart 重点查 MTU、router-id 冲突与网络类型
- Area 0 是骨干，LSA 1/2 限本区域、3 跨区域、5 传外部；Stub 区域过滤外部路由以减小 LSDB
- 答题先给分层排查路径再落命令，厂商私有属性与版本差异以官方文档为准
