---
title: iptables 与 nftables：规则顺序、日志与迁移
description: 规则编号与插入追加差别、表链匹配顺序、日志打点、落盘回滚，以及 iptables 到 nftables 的迁移。
date: 2023-03-26
tags: [网络, Linux, 安全, 排障]
---

### 起因：规则明明写了，流量却还是被拒

一台对外提供服务的 Linux 机器，先在 INPUT 链末尾追加了一条默认 DROP，之后才补一条放行 22 端口的规则。结果 SSH 仍然连不上：报文走到末尾的 DROP 之前，规则清单里放行条目排在后面，而 filter 链是从上往下逐条匹配、命中即停。这类问题不是规则写错了地址或端口，而是规则位置、链与表的匹配顺序没理清。ufw 与 firewalld 的文章已经讲过够用的放行配置，这一篇往下沉一层，讲规则引擎本身：编号怎么看、插入与追加差在哪、日志怎么打、规则怎么落盘与回滚，以及 nftables 兼容层和原生 nft 的差别。

### 规则编号：`-I` 与 `-A` 的位置差异

排查规则顺序的第一步是把编号列出来，而不是只看规则内容：

```bash
# 列出 filter 表 INPUT 链的规则，带编号、报文与字节计数
iptables -t filter -L INPUT -n -v --line-numbers
```

`--line-numbers` 给出每条规则在链中的位置；`-v` 同时显示命中计数，能直接看出哪条规则在起作用。两条写入命令的位置语义完全不同：`-A` 把规则追加到链尾，`-I` 默认插到链首，`-I <编号>` 则插到指定位置之后。放行规则应当先于拒绝规则出现，所以补规则时常用 `-I` 插到链首附近，再按编号调整顺序；如果习惯用 `-A`，就要先确认链尾没有已经生效的默认拒绝。

删除规则按编号最稳妥：`iptables -D INPUT <编号>`，编号以 `-L --line-numbers` 的输出为准。改完顺序再列一次清单，确认放行条目在拒绝条目之前。怎么验证生效：重新执行上面的列链命令，编号顺序与预期一致，且放行规则的计数随新连接增长。

### 表与链的匹配顺序

报文在 netfilter 里依次穿过 raw、mangle、nat、filter 等表，常见顺序为 raw → mangle → nat → filter。理解这个顺序是为了判断一条规则应该写在哪张表：连接跟踪与原始报文处理在 raw，地址改写在 nat，最终放行或拒绝在 filter。需要注意 nat 表只对连接的首包做地址转换，后续报文由 conntrack 条目直接转发，不会再逐包经过 nat 规则。

排查时先定位报文落在哪张表：ping 不通先看 filter 的 INPUT 与 FORWARD，经过网关做地址改写再看 nat 的 PREROUTING/POSTROUTING。混用各表规则最常见的问题是把拒绝写进 nat，导致改写阶段先丢包，后面的 filter 规则根本看不到报文。怎么验证生效：在目标链加一条 LOG 规则打点，配合 conntrack 计数，确认报文确实走到了预期的表与链。

### 在 drop 前后各打一条日志

排查防火墙拒绝时，光看"被拒"不够，要分清是被哪条规则拒、放行前有没有命中别的规则。LOG 目标不改变报文去向，只把报文信息写到内核日志，因此可以在拒绝之前单独打一条：

```bash
# 限定速率记录被拒的 SSH 探测，避免日志被刷爆
iptables -A INPUT -p tcp --dport 22 -m limit --limit 5/min -j LOG --log-prefix "SSH-ATTEMPT: " --log-level 4
# 日志打点之后再接拒绝动作
iptables -A INPUT -p tcp --dport 22 -j DROP
```

典型做法是在链尾组织一段日志加拒绝的序列：命中即先 LOG、再 DROP；需要区分"已放行"与"被拒绝"时，可以在放行规则前后各打一条前缀不同的日志。`--log-prefix` 用固定前缀便于在 journal 或 syslog 里检索，`--limit` 配合限速防止扫描流量把磁盘写满。日志级别与前缀写进规则本身，排障时一眼能对上是哪条链。怎么验证生效：发起一次被拒连接后查内核日志，能看到带 `SSH-ATTEMPT:` 前缀的记录，且限流后重复探测不再刷屏。

### 规则落盘、回滚与原子生效

直接在链上逐条 `iptables` 写入，规则只存在于运行态，重启或重载后丢失。生产做法是把当前规则整体导出为文件，再从文件恢复：

```bash
# 导出当前全部规则到文件，作为变更前的回滚点
iptables-save > /etc/iptables/rules.v4
# 从文件原子载入：整批规则一次性生效，不逐条拼接运行态
iptables-restore < /etc/iptables/rules.v4
```

`iptables-save` 导出的是当前运行规则的完整快照，变更前先存一份，改坏了可以用 `iptables-restore` 回灌。`iptables-restore` 按文件整批生效，避免逐条 `-A` 时中间状态对外暴露。注意恢复前确认文件里的表、链与本机网卡名一致，否则回滚可能引入新的不一致。怎么验证生效：载入后用 `iptables -L -n -v --line-numbers` 核对规则数量与顺序，与导出快照一致。

### nftables：兼容层与原生写法

较新的发行版同时提供 iptables-nft 与 iptables-legacy 两套后端：前者把 iptables 命令翻译到 nftables 内核子系统，后者仍是传统 xtables 实现。同一套脚本在不同后端上行为可能有细微差异，排障时先确认当前 `iptables` 指向哪一套，避免把 legacy 的规则经验套到 nft 后端上。

迁到原生 nft 后，查看规则集的命令是 `nft list ruleset`；规则里可以挂 `counter` 语句，列出规则集时会显示每条规则的报文数与字节数，直接观察命中情况，不需要再靠 iptables 的 `-v` 计数。迁移口径是：先在测试机用兼容层跑通现有脚本，再逐条把规则改写成 nft 原生语法；不要在同一台机器上混用 iptables-nft 规则与原生 nft 规则互改同一表，以免计数与条目互相覆盖。怎么验证生效：`nft list ruleset` 能看到预期表、链与规则，`counter` 计数随流量增长，且与 `ss` 看到的实际监听端口对应得上。

| 场景 | 这样配 | 别这么用 |
| --- | --- | --- |
| 补放行规则 | `-I` 插到默认拒绝之前，列编号确认顺序 | 一律 `-A` 追加到链尾，被 DROP 先命中 |
| 记录被拒流量 | 拒绝前加限速 LOG，固定前缀便于检索 | 不限速全量记录，扫描流量写满磁盘 |
| 变更前留退路 | 先 `iptables-save` 存快照，坏了 `iptables-restore` 回灌 | 直接改运行态，不存快照也不看现有规则 |
| 后端选型 | 先确认 iptables 指向 nft 还是 legacy，再写脚本 | 两套后端的行为当成完全一致照搬 |
| 迁到原生 nft | 测试机兼容层跑通后逐条改写，counter 看命中 | iptables 与原生 nft 混改同一张表 |

### 本章要点

- filter 链从上到下命中即停，放行必须排在拒绝之前；`-I` 插位、`-A` 追加，位置语义靠 `--line-numbers` 核对
- 报文按 raw → mangle → nat → filter 顺序穿过，nat 只处理首包，规则要写在对应功能的表里
- 拒绝前用限速 LOG 打前缀日志，能区分被哪条规则命中；无限速日志会被扫描流量刷爆
- `iptables-save` 存快照、`iptables-restore` 整批回滚，比逐条改运行态更可控
- nftables 区分 iptables-nft 兼容层与 legacy 后端；原生 nft 用 `nft list ruleset` 查看，`counter` 给出命中计数
