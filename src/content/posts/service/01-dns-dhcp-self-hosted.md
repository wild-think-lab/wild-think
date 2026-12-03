---
title: 自建 DNS 与 DHCP：内网里最不该出错的两个服务
description: 自建内网解析与地址分配：主备域名同步传送，解析结果实测验证，终端改 DNS 不生效的常见排查顺序。
date: 2021-12-28
tags: [DNS,网络,主从复制]
---

### 起因：新办公区终端解析内网域名忽好忽坏，换了 DNS 也没根治

新办公区终端访问内网域名时好时坏：有时秒开，有时解析失败，重启网卡临时恢复。逐层排查看清两个根因：一是内网域名只在自建解析器有记录，终端却取到公网 DNS，公网无此记录必然失败；二是 DHCP 地址与保留映射不一致，部分终端拿到旧网段地址，路由不到内网解析器。DNS 与 DHCP 是内网最基础的两个服务，解析不出地址、地址拿错网段，上层应用都会表现为"网络不通"。

### dnsmasq 与 unbound：配置骨架与解析验证

小到中等内网，dnsmasq 一台即可同时承担内网解析与 DHCP；追求递归安全与缓存性能时，前端用 unbound 做递归缓存，后端挂内网权威 zone。dnsmasq 的典型配置把上游公网服务器写在 `server=`，内网域名与静态映射写在 `address=` 或加载 hosts 文件。

```text
# /etc/dnsmasq.conf 关键片段
domain-needed
bogus-priv
server=223.5.5.5
server=119.29.29.29
local=/internal/
address=/app.internal/10.0.0.21
address=/db.internal/10.0.0.31
dhcp-range=10.0.0.100,10.0.0.200,255.255.255.0,12h
dhcp-option=option:router,10.0.0.1
dhcp-option=option:dns-server,10.0.0.53
```

unbound 侧则把内网 zone 做成权威转发：`forward-zone` 指向内网权威服务器，公网递归走上游。解析是否正确必须用 dig 指定解析器实测，而不是只看浏览器：

```bash
# 直接打自建解析器，验证内网记录
dig @10.0.0.53 app.internal +short
# 期望返回 10.0.0.21；空返回说明记录缺失或解析器没加载 zone

# 对照公网解析器，确认内网域名在公网不存在
dig @223.5.5.5 app.internal +short

# 查上游递归与缓存命中情况
dig @10.0.0.53 app.internal +stats | grep -E 'query time|status'
```

判读要点：`+short` 返回 IP 说明解析链路通；返回 `NXDOMAIN` 是域名不存在，`SERVFAIL` 多为上游或 zone 配置错误。若指定解析器能解析、终端却失败，问题在终端拿到的 DNS 地址或本地缓存，而不是解析器本身。

解析器还要配置本地域搜索后缀：终端用短名查询时，系统按搜索域拼接完整域名；缺了搜索域，短名解析不到内网主机。转发上游选稳定低延迟的公网递归，内网 zone 优先于上游，避免内网记录被公网结果覆盖。

### DHCP 保留、租约文件与地址冲突

DHCP 把地址池、网关、DNS 一起下发。固定设备（服务器、打印机、AP、网管）用 MAC 保留映射，避免每次重启换地址；动态终端走地址池，租约到期回收。保留条目与地址池不能重叠，否则固定地址可能被动态池再分配，造成地址冲突。

```text
# /etc/dnsmasq.d/01-reserve.conf 保留映射
dhcp-host=aa:bb:cc:11:22:33,10.0.0.21,app-server
dhcp-host=aa:bb:cc:44:55:66,10.0.0.31,db-server
# 租约文件记录已发放地址与 MAC、到期时间
# cat /var/lib/misc/dnsmasq.leases
```

排查地址问题先读租约文件：每条记录含到期时间、MAC、分配地址、主机名。地址冲突的典型表现是终端时通时断、ARP 表出现同一 MAC 对应多个 IP。核对保留条目是否写错 MAC、地址是否落在池内、网关是否可达。租约期限按场景设：移动终端短租约便于回收，固定设备长租约加保留；无线终端租约过短会频繁请求，增加 DHCP 服务压力。

### 主备解析与 zone 传送

规模扩大后单点解析器要做主备：一台权威主、一台从，zone 通过传送同步，主挂掉从继续应答。BIND 体系用 `zone` 声明加 `allow-transfer`；dnsmasq 场景可把两台解析器都作为 DHCP 下发的 DNS，终端故障转移。主备之间要核对 zone 序列号：主 zone 每次修改递增序号，从服务器据此判断是否需要拉取，序号不递增会导致从库一直不更新。

| 检查项 | 正常表现 | 异常判读 |
| --- | --- | --- |
| 指定解析器 dig 内网域名 | 返回记录 IP | NXDOMAIN 记录缺失；SERVFAIL zone 或上游错误 |
| 主备 zone 序列号 | 从库序号 ≥ 主库 | 从库序号落后，检查 allow-transfer 与传送日志 |
| DHCP 下发 DNS | 终端拿到自建解析器地址 | 终端取到公网 DNS，内网域名必然解析失败 |
| 保留映射 | 固定设备地址稳定 | 地址被动态池重复分配，出现冲突 |
| 租约到期回收 | 地址释放回池 | 租约过短频繁请求，或过长地址池耗尽 |

主备解析器自身也要有高可用：监控解析成功率与响应延迟，连续失败告警；上游递归不可用时内网记录仍由本地 zone 应答，不受公网中断影响。修改 zone 后主动在从库上 `dig` 核对，确认传送生效，而不是假设同步完成。

### 客户端改 DNS 后不生效：排查顺序

终端层面"改了 DNS 还是不解析"，按下面顺序收敛，避免上来就怀疑服务器：

1. 看终端实际拿到的 DNS：Linux 查 `/etc/resolv.conf` 与 `resolvectl status`，Windows 查网卡 IPv4 属性与 `ipconfig /all`，确认下发或手动填的是自建解析器，而不是残留公网地址。
2. 清本地缓存：Linux `systemd-resolve --flush-caches` 或重启 `systemd-resolved`；Windows `ipconfig /flushdns`；浏览器自带 DNS 缓存也要重启浏览器。
3. 直接打解析器测连通：`dig @10.0.0.53 app.internal`，通则解析器正常，不通查路由、防火墙与解析器监听端口。
4. 核对地址网段：终端拿到的地址与解析器、网关是否同网段；跨网段不通是路由问题，不是 DNS 问题。
5. 检查客户端覆盖：VPN、容器网络、多网卡可能改写 DNS；`resolv.conf` 被 NetworkManager 或 DHCP 覆盖时，手动改会被再次冲掉，要从 DHCP 下发策略或连接配置里固定。

```bash
# Linux 侧定位终端 DNS 与连通性
resolvectl status
dig @10.0.0.53 app.internal +short
ip route get 10.0.0.53
# Windows 侧
ipconfig /all
ipconfig /flushdns
nslookup app.internal 10.0.0.53
```

常见误配：DHCP 只下发网关不下发 DNS，终端沿用系统默认公网；主备解析器地址只配了一台，该台故障后无后备；内网域名后缀没加进搜索域，终端用短名查询时拼不出完整域名。这些都要在解析器配置、DHCP 下发与客户端三个环节逐一对照。

### 本章要点

- 内网解析用自建解析器，dnsmasq 轻量起步、unbound 做递归缓存；必须用 `dig @解析器` 实测返回，不能凭浏览器判断
- DHCP 保留映射与动态地址池不得重叠，固定设备走 MAC 保留；租约文件核对地址、MAC 与到期时间，冲突先查重复分配
- 主备 zone 靠序列号驱动传送，从库序号落后要查 `allow-transfer` 与传送日志；解析成功率与延迟纳入监控
- 终端改 DNS 不生效按"实际 DNS 地址 → 清缓存 → 解析器连通性 → 网段路由 → 客户端覆盖"顺序收敛
- 常见根因：下发公网 DNS、缺后备解析器、内网后缀未进搜索域、多网卡或 VPN 改写 DNS
- 修改 zone 后在从库主动 dig 核对；解析器故障时内网记录仍应能本地应答，不依赖公网上游
