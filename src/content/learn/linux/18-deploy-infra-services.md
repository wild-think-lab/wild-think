---
title: 第 18 章 · 内网基础服务：DNS / DHCP / NTP
module: 熟练篇
summary: 自建内网 DNS 与 DHCP，用 chrony 统一时钟，理解时间不同步引发的连锁故障。
minutes: 45
---

## 一、先弄懂它是什么

把内网想成一个小区：DNS 是门口的通讯录，把房间名字翻译成门牌号，应用只记名字、不记地址；DHCP 是前台，新住户一进门就自动发门牌号，顺手告诉他大门在哪、通讯录找谁；NTP 是全小区统一挂在墙上的那面钟，所有墙上的表都对准它，记录事件时才对得上时间。

一句话定义：DNS 把域名解析成 IP 地址，DHCP 自动给设备分配地址并下发网关与 DNS，NTP（这里用 chrony 实现）让多台机器的时钟保持一致。边界：本章只搭小内网最小可用配置，不替代运营商级递归解析，也不替代 AD 域控这类企业身份体系。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 递归解析器 | 替客户端一层层向上游询问、最后给出答案的 DNS 服务，dnsmasq 常兼这个角色 |
| 权威记录 | 某个域名官方给出的解析记录，BIND 这类服务端负责存放与应答 |
| A 记录 | 域名到 IPv4 地址的正向记录；AAAA 对应 IPv6；PTR 是 IP 到域名的反向记录 |
| 租期（lease） | DHCP 把地址租给客户端的时间长度，到期可续租或收回 |
| DORA | DHCP 分配四步：Discover 发现、Offer 提供、Request 请求、Ack 确认 |
| chrony | NTP 的常用实现，守护进程名 chronyd，命令行工具 chronyc |
| 偏移（offset） | 本机时钟与上游标准时间的差值，单位毫秒；偏移过大就会出各类连锁问题 |
| TTL | 记录在解析缓存里的存活时长，秒；改记录后要等 TTL 过期才全局生效 |
| resolv.conf | 客户端声明"找谁做 DNS"的文件，里面写 nameserver 地址 |

## 二、动手：从端口排查到三个服务跑通

**Step 1｜确认前提：先查清 53、67、123 端口是否已被占用**

为什么：内网最常见的打架是两台机器同时发 DHCP；开配之前先看现有服务，避免新服务和路由器、已有守护进程抢端口。

```bash
ss -lntu | grep -E ':53|:67|:123'
# 预期：无输出或只有本机已确认要保留的服务；发现陌生 DHCP/ DNS 先查清归属再动手
```

偏差排查：端口已被占用，`systemctl list-units | grep` 找对应进程；不要在同一网段放两套会发地址的 DHCP 服务。

**Step 2｜搭 DNS：内网记录加转发，客户端指向自己**

为什么：内网域名（如 `app.example.com`）必须落在自建 DNS 上，公共上游不认识这些名字；客户端的 `resolv.conf` 要指向这台 DNS，解析才会走它。

```conf
# /etc/dnsmasq.conf
domain-needed
bogus-priv
local=/example.com/
address=/app.example.com/192.0.2.20
address=/db.example.com/192.0.2.21
server=192.0.2.1
```

```bash
sudo systemctl enable --now dnsmasq
dig @127.0.0.1 app.example.com +short
# 预期：返回 192.0.2.20；无返回先看 address 行拼写与 local= 域后缀
```

客户端 `/etc/resolv.conf` 写 `nameserver 192.0.2.10`，解析才会走这台 DNS。如果用 BIND 做权威服务，正向与反向 zone 都要写；改完 zone 必须先用校验工具检查，再 reload。

```conf
# /var/named/example.com.zone（正向）
$TTL 600
@   IN SOA ns1.example.com. admin.example.com. (2026120101 3600 600 86400 600)
@   IN NS  ns1.example.com.
ns1 IN A   192.0.2.10
app IN A   192.0.2.20
db  IN A   192.0.2.21
```

反向 zone 里为每个地址写一条 PTR 记录，如 `20 IN PTR app.example.com.`、`21 IN PTR db.example.com.`，结构与正向 zone 相同。

```bash
sudo named-checkzone example.com /var/named/example.com.zone
# 预期：无报错；有报错按行号修，语法错会让整个 zone 不被加载
```

偏差排查：`dig` 返回 NXDOMAIN，先分清是"权威没写这条记录"还是"递归没把内网域拦住"；`local=/example.com/` 的作用就是内网域只查本地、不上抛。

**Step 3｜搭 DHCP：地址池、租期、网关与 DNS 一起下发**

为什么：客户端拿到地址后能不能上网，取决于 DHCP 是否把网关（option 3）和 DNS（option 6）一起下发；关键设备用保留地址固定下来，不进动态池。

```conf
# /etc/dhcp/dhcpd.conf
subnet 192.0.2.0 netmask 255.255.255.0 {
  range 192.0.2.100 192.0.2.200;
  option routers 192.0.2.1;
  option domain-name-servers 192.0.2.10;
  default-lease-time 600;
  max-lease-time 7200;
  host printer {
    hardware ethernet aa:bb:cc:dd:ee:ff;
    fixed-address 192.0.2.50;
  }
}
```

```bash
sudo dhcpd -t
# 预期：配置语法校验通过，无行号报错；不过校验不要启动服务
sudo systemctl enable --now dhcpd
```

偏差排查：地址池必须和静态规划、保留地址错开，`192.0.2.50` 不在 `100–200` 池内；客户端"拿到 IP 但上不了网"，先查 `option routers` 与 `option domain-name-servers` 有没有配，再到客户端看 `ip route` 与 `resolv.conf`。

**Step 4｜搭 NTP：chrony 对齐时钟，看上游标记判读状态**

为什么：证书有效期、日志排序、JWT 过期判断、分布式选主都依赖时间近似一致；时间偏移过大时，症状会出现在应用层，根因却在时钟。

```conf
# /etc/chrony.conf
server 192.0.2.10 iburst
allow 192.0.2.0/24
local stratum 10
```

```bash
sudo systemctl enable --now chronyd
chronyc sources -v
# 预期：当前选中的上游前面标 ^*；标 ^? 表示不可达，标 ^+ 是备选
chronyc tracking
# 预期：System time offset 显示与上游的毫秒级偏差；偏移过大先查上游可达性与 123/udp 放行
```

偏差排查：`sources -v` 里全是 `^?`，先 `ping` 上游地址、再查防火墙是否放行 123/udp；chrony 是估算偏移后渐进调整（slew），不会直接把时间大步跳变，避免业务记录出现时间倒流。

**Step 5｜故意弄坏一次：zone 改坏不校验，观察不加载的现象**

为什么：BIND 对 zone 语法敏感，手改后不校验就 reload，整个域会静默失效；复现一次能记住"先 check 再 reload"的顺序。故意删掉正向 zone 某行括号后跑 `sudo named-checkzone example.com /var/named/example.com.zone`，预期报行号错误；此时不要 reload，先修回文件，校验通过后再 `rndc reload`。

偏差排查：改完记录注意 TTL，短 TTL 便于排障，长 TTL 减少重复查询，内网调试阶段先用 `600` 秒这类短值。

## 三、判据表

这张表左边是屏幕上真实会出现的现象，中间是最可能的根因，右边是先敲的命令或先查的检查点。

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `dig @127.0.0.1 app.example.com` 返回 NXDOMAIN | 内网记录没写对，或内网域被上抛给了不认识它的上游 | 核对 dnsmasq 的 `address=` 行与 `local=/example.com/`，再看 `server=` 转发 |
| 客户端拿到 IP 却上不了网 | DHCP 没下发网关或 DNS | 查 dhcpd.conf 的 `option routers`、`option domain-name-servers`；客户端 `ip route`、`cat /etc/resolv.conf` |
| `chronyc sources -v` 全是 `^?`，没有 `^*` | 上游不可达，或 123/udp 被防火墙拦 | `ping 192.0.2.10`，`ss -lun \| grep 123`，核对防火墙放行规则 |
| zone 改完不生效 | 没 reload，或校验报错被忽略导致 zone 未加载 | 先 `named-checkzone`，通过后再 `rndc reload` |
| 同一台设备拿到两个不同地址、时通时断 | 网段内另有一套 DHCP 在发地址 | 全网查 dhcpd 进程与路由器 DHCP 设置，只保留一套 |
| TLS 握手失败、日志时间顺序对不上 | 机器时钟偏移过大，证书有效期与排序都受影响 | `chronyc tracking` 看 offset，先对齐时钟再重试应用 |
| `dhcpd -t` 报行号错误 | dhcpd.conf 括号、分号或选项拼写错误 | 按报错行号修配置，校验通过后才启动 dhcpd |

## 四、五个坑

1. **把内网域名写在公共上游 DNS 上**：以为把记录发给公共递归就能解析内网名字。后果是上游根本不知道 `app.example.com` 这类内网条目，查询直接失败；内网记录必须落在自建 DNS 的本地域段里，公共上游只负责转发公网域名。
2. **地址池与静态 IP 重叠**：规划时没把保留地址、服务器静态地址从动态池里剔出去。后果是同一地址既被 DHCP 租给一台设备，又被静态配给另一台，出现地址冲突、网络时断时续；先列静态清单，再圈动态池范围。
3. **各机器分别同步不同时间源**：一部分对公共上游、一部分对内网源，没人统一收口。后果是机器之间差出几秒甚至更多，证书校验失败、日志排序错乱、分布式锁与选主出现异常；内网应统一指向一台内部 NTP，由它再向上游同步。
4. **改 zone 不校验、不看 TTL**：手改记录后直接 reload，也不留心缓存时长。后果是语法错让整个 zone 不加载，或者改了记录因 TTL 还没过期、排查半天以为没生效；每次先 `named-checkzone`，排障期把 TTL 调短。
5. **防火墙拦了基础协议，却当成应用 bug 查**：53、67、68、123 这些 UDP 端口被拦后，现象是"莫名其妙不能上网、解析不了、对不上时间"。后果是在应用层反复折腾，根因却在网络层；先把基础协议端口放行，再排查业务服务。

## 五、检查清单

```text
[ ] 配服务前先查过 53、67、123 端口占用，网段内只保留一套 DHCP
[ ] 内网域名有本地记录，客户端 resolv.conf 指向自建 DNS，dig 能解析到对应地址
[ ] 正向与反向 zone 都写过，改动前跑过 named-checkzone，通过后才 reload
[ ] DHCP 地址池与静态、保留地址错开，网关与 DNS 通过 option 下发
[ ] 关键设备用 host 条目保留固定地址，租期与最大租期配置明确
[ ] chronyd 已启用，sources -v 能看到 ^* 标记，tracking 偏移在毫秒级
[ ] 知道时间不同步会连带证书校验失败、日志错乱与集群选主异常
[ ] 53/67/68/123 等基础协议端口已在防火墙放行，配置文件留有上一版可回滚备份
```
