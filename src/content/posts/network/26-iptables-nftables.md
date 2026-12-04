---
title: iptables 与 nftables：规则顺序、日志与迁移
description: 讲规则插入追加差别、表链命中路径、日志验证、nft 对照、持久化及 state 到 ct state 迁移坑。
date: 2023-03-26
tags: [网络,Linux,安全,排障]
---

### 起因：规则明明写了，流量却还是被拒

一台 Linux 机器，先在 INPUT 链末尾追加默认 DROP，之后才补放行 22 端口的规则，结果 SSH 仍连不上：放行条目排在后面，报文先被末尾 DROP 命中，而 filter 链从上往下逐条匹配、命中即停。这类问题不是写错地址或端口，而是规则位置、链与表的顺序没理清。ufw、firewalld 放行配置另篇讲过，这一篇下沉看规则引擎：插入与追加差别、表链命中路径、日志验证、规则落盘，以及兼容层与 nft 迁移坑。

### -I 与 -A 的位置差异

iptables 规则在链里按顺序匹配，命中即停，位置决定优先级。`-A` 把规则追加到链尾，排在已有规则之后；`-I` 插入到链首，优先于已有规则匹配。先放默认拒绝再补放行，放行规则排在拒绝后面，报文已被前面的拒绝或前面某条规则命中，后面的放行轮不到。排查连通性时先看规则顺序，而不是反复改端口。

```bash
# 追加到链尾 / 插入链首（示例）
iptables -A INPUT -p tcp --dport 22 -j ACCEPT
iptables -I INPUT 1 -p tcp --dport 22 -j ACCEPT
# 编号查看顺序
iptables -L INPUT -n --line-numbers -v
```

`-I` 不带编号默认插第一条，带编号可插到指定位置。新增放行规则一般要在默认拒绝之前生效，因此习惯先写兜底策略，再用插入方式补精细规则，或在追加时就安排好顺序。规则编号在 `--line-numbers` 输出里可见，删除按编号定位。反复插入会让链首堆积大量临时规则，排障后要记得清理，避免优先级混乱。改动前后各列一次规则，确认条目位置符合预期。

### 四表五链的命中路径

报文在不同阶段经过不同表和链。常用表有 filter（过滤，默认）、nat（地址转换）、mangle（改包标记）、raw（连接跟踪前处理）。链对应报文阶段：PREROUTING、INPUT、FORWARD、OUTPUT、POSTROUTING。入站本机流量走 PREROUTING 再 INPUT，转发流量走 PREROUTING、FORWARD、POSTROUTING，本机出站走 OUTPUT、POSTROUTING。规则放错链，报文根本不会经过那条规则。

| 场景 | 经过链 | 常见落点 |
| --- | --- | --- |
| 入站到本机 | PREROUTING → INPUT | filter/INPUT 放行 |
| 本机转发 | PREROUTING → FORWARD → POSTROUTING | filter/FORWARD |
| 本机出站 | OUTPUT → POSTROUTING | filter/OUTPUT、nat/POSTROUTING |
| 目标地址转换 | PREROUTING 或 OUTPUT | nat 表对应链 |

判读问题先确定报文方向和是否转发，再选表链。连接跟踪状态匹配在 filter 链常用；NAT 只在首包经过 nat 表，后续连接条目由跟踪机制保持。多表之间有固定处理顺序，raw 先于 conntrack，mangle 可在多阶段改包。规则生效不生效，先核对链是否被报文经过，再看表选对没有。FORWARD 规则在做网关或容器转发时尤其容易漏配。

### LOG 与 NFLOG 做规则验证

规则是否被命中，不能只看连通结果，要打日志验证。`LOG` 目标把匹配报文写到 syslog，记录源目地址、端口和接口；`NFLOG` 把报文送到用户态 netlink 套接字，便于集中收集。在怀疑的规则前后各放一条日志，对比报文命中了哪条，就能定位是顺序问题还是匹配条件问题。

```bash
# 用 LOG 观察入站 22 端口报文（示例）
iptables -I INPUT 1 -p tcp --dport 22 -j LOG --log-prefix "SSH-IN: "
# 查看内核日志
# dmesg | grep SSH-IN
```

日志规则本身不终止匹配，报文继续往下走；要终止才配 ACCEPT/DROP。高流量端口直接打全量日志会刷爆 syslog，应限定源地址、速率限制或临时排障时开启。`NFLOG` 适合需要把防火墙事件送日志平台的场景，配套用户态工具接收。验证完临时日志规则要删除，避免长期记录。结合计数（`-v` 输出 packets/bytes）看规则命中次数，比逐条抓包更轻量。日志里的地址端口与抓包结果对照，确认匹配条件没写反。

### iptables-nft 与 nft 语法对照

新发行版上 iptables 常由 `iptables-nft` 兼容层实现，底层交给 nftables，但命令行仍沿用 iptables 语法。原生 `nft` 则用家族、表、链、规则的对象模型，一套语法同时管理 IPv4/IPv6，集合并集操作更清晰。两者能并存查看，但长期建议逐步迁到原生 nft 语法。

```text
# 概念对照（示例）
# iptables:  filter 表 / INPUT 链 / 单条规则
# nft:       inet 家族 / filter 表 / input 链 / add rule
# nft 查看全部规则集
# nft list ruleset
```

nft 里链有类型和策略，规则按链组织；地址集合可用 named set，批量管理网段比 iptables 逐条写规则简洁。兼容层下 iptables 规则仍可见于 nft ruleset，迁移时先读懂现有规则再转换。不要在两套工具里各改一半，容易出现规则重复或预期外叠加。迁移前先 `nft list ruleset` 导出现状，理清表链结构再动手。语法差异在循环、集合、计数器上体现最明显，转换时逐条核对语义。

### 规则持久化与 list ruleset

规则只在内存生效，重启后丢失。iptables 用 `iptables-save` 导出当前规则集，写入配置文件，启动时由 `iptables-restore` 载入；nft 用配置文件定义表链规则，`nft list ruleset` 导出当前内存规则。持久化前先确认规则集干净，临时排障条目不要一并保存。

```bash
# 导出与恢复（示例）
# iptables-save > /etc/iptables/rules.v4
# iptables-restore < /etc/iptables/rules.v4
# nft list ruleset
```

保存前用列表命令核对规则顺序、链策略和计数，避免把调试规则带进生产配置。恢复脚本要能在启动早期加载，否则服务起来时防火墙尚未就位。规则变更纳入版本管理或配置系统，改动可追溯、可回滚。nft 配置修改后先 `nft -c` 检查语法再载入。重启一台测试机验证持久化是否生效，而不是凭保存命令认为已落盘。回滚时保留上一份可用规则集，加载失败能快速还原。

### 迁移兼容坑：state 到 ct state

经典 `-m state --state` 依赖老的连接跟踪接口，nftables 体系下对应 `ct state`。迁移时把 state 模块规则换成 ct state 匹配，语义保持一致：NEW、ESTABLISHED、RELATED、INVALID 这些状态含义不变。只换命令不核对状态集合，容易漏掉 ESTABLISHED/RELATED 放行，导致已建立连接被断。

```text
# 状态匹配对照（示例）
# iptables: -m state --state ESTABLISHED,RELATED -j ACCEPT
# nft:       ct state established,related accept
```

迁移时逐条核对匹配条件：协议、端口、来源、状态和目标动作都要对应。老规则里的 `-m recent`、字符串匹配等扩展，在 nft 里有等价表达，需逐个查证而不是字面替换。转换后在测试环境验证新建连接、回包和转发都正常，再推生产。保留旧规则集一段时间，出现异常可快速回退。迁移完成后清理兼容层遗留，避免两套规则重复生效。定期评审规则集，删掉失效的临时放行和过期网段。

### 本章要点

- `-A` 追加链尾、`-I` 插入链首，链内命中即停，默认拒绝要排在精细放行之后
- 先定报文方向与是否转发，再选表和链；入站、转发、出站经过的链各不相同
- LOG/NFLOG 给规则打命中日志，配合计数定位顺序或条件问题，高流量要限速并事后清理
- iptables-nft 是兼容层，原生 nft 用家族表链对象模型，集合管理更简洁，避免两套混改
- 规则持久化靠 save/restore 或 nft 配置文件，保存前清掉临时规则并在测试重启验证
- state 模块迁移为 ct state，逐条核对状态与匹配条件，转换后验证新建连接与回包
