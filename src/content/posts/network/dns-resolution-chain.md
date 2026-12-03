---
title: DNS 解析慢或解析错：把一条查询链路拆成六段来查
description: 把 DNS 查询拆成本机、递归、根、TLD、权威几段排查，讲清各级缓存 TTL、解析器优先级与搜索域陷阱。
date: 2026-01-23
tags: [网络,DNS,排障,Linux]
---

### 起因：应用连不上，先怀疑网络往往冤枉了解析器

报障说超时或域名不存在，先查防火墙和端口，结果 TCP 没问题，卡在解析这一段。解析慢和解析错表象相似：超时、旧地址、偶发失败，混在一起难定位。要把查询拆成可观测段落：本机缓存、递归、根、TLD、权威，每段都有返回。本篇不讲自建 DNS，只讲排查链路：dig +trace 逐段判读，TTL 各级缓存如何生效，解析器优先级，以及 search 搜索域引发的失败。

### 一条查询走过的完整路径

应用发起连接时，先经过本机名称服务开关（`nsswitch.conf` 的 hosts 项），可能查本机 `/etc/hosts`、本地缓存（如 nscd、systemd-resolved 缓存），再把请求交给配置的递归解析器；递归缓存未命中时，从根服务器开始，经顶级域（TLD）拿到域权威服务器，最后由权威返回记录。每一段返回的 TTL 决定该结果能缓存多久。

```bash
# 看本机名称服务查找顺序，hosts 在前还是 dns 在前
cat /etc/nsswitch.conf | grep hosts

# 用 getent 模拟应用实际调用的解析路径
getent hosts api.example.com

# 看当前生效的递归解析器与搜索域
resolvectl status
```

`resolvectl status` 输出里能看到每个接口对应的 DNS 服务器和 search domain；应用看到的解析配置不一定等于 `/etc/resolv.conf` 里写的内容，尤其是启用了 systemd-resolved 的发行版。排障第一步是确认应用到底用哪个解析器，而不是只看配置文件字面内容。本地 hosts 优先级高于 DNS，常被人忽略：测试环境往 hosts 里塞了旧地址，之后怎么改 DNS 都不生效。

### 用 dig +trace 逐段判读返回

`dig +trace` 会跳过递归缓存，直接从根开始逐级查询，把每一级返回的服务器和记录列出来，适合判断问题出在递归、TLD 还是权威。输出里每一段都显示当前引用的服务器地址、返回的 NS 记录和最终 A/AAAA 记录；如果 trace 能拿到正确结果而普通查询失败，问题大概率在递归缓存或本机配置。

```bash
# 逐段追溯：从根 → TLD → 权威，观察每一步返回的服务器
dig +trace api.example.com

# 普通查询对比：看递归返回的地址、TTL 与查询耗时
dig api.example.com A +noall +answer +stats

# 直接问权威服务器，绕过递归与缓存核对权威记录
dig @ns1.example.com api.example.com A
```

判读要点：trace 在某一段卡住或超时，先看该段服务器是否可达、UDP 53 是否被拦；某一段返回的权威服务器地址本身又需要解析，可能出现 CNAME 链或循环。普通查询的 `Query time` 偏高，多半是递归缓存未命中或递归到权威链路慢；返回的地址与权威不一致，先怀疑递归缓存或中间 DNS 代理。`@` 指定服务器可以绕开默认递归，直接验证某一台解析器是否正常。

### TTL 与各级缓存：为什么改了记录不生效

记录在权威上改了，但本机或用户侧还拿到旧值，通常是 TTL 缓存没到期。缓存分布在多个层级：应用内置缓存、本机 resolver/缓存守护进程、递归解析器、甚至运营商 DNS，每一层都按自己保留的 TTL 持有结果。权威下调 TTL 只能影响下调之后进入缓存的记录，已经缓存的旧条目要等到过期。

```bash
# 查看返回记录的 TTL（秒），评估缓存残留窗口
dig api.example.com A +noall +answer

# 查看本地 systemd-resolved 缓存统计与条目
resolvectl statistics
```

变更前应把记录 TTL 提前调小，给各级缓存留出过期窗口；紧急回滚时如果缓存时间太长，要联系递归或云 DNS 服务商刷新缓存，单纯改权威来不及。TTL 设得过小会让递归和权威承压，域名稳定运行后再回升。注意不同记录类型（A、CNAME、MX）的 TTL 可以分别设置，排查时别只看一条。

### resolv.conf 与 systemd-resolved 的优先级

很多发行版默认用 systemd-resolved 管理解析，`/etc/resolv.conf` 往往是指向 127.0.0.53 的软链，真正的上游 DNS 在 resolved 的配置里定义。直接改 `resolv.conf` 可能被覆盖，改了不生效；反过来，手工在 `resolv.conf` 写死 DNS，也会绕过 resolved 的按接口路由逻辑。

```bash
# 确认 resolv.conf 是否为指向 resolved 的软链
ls -l /etc/resolv.conf

# 查看 resolved 按接口下发的 DNS 与搜索域
resolvectl status

# 临时指定解析器测试，不改动系统配置
dig @114.114.114.114 api.example.com
```

优先级判断顺序：应用读取的解析配置来自 resolved 生成的链路；resolved 根据接口、VPN、DHCP 下发的 DNS 决定上游。当机器接入多个网络（如同时连内网 VPN 和办公网），不同接口的 DNS 会被分开路由，某个域名只能在内网 DNS 解析，走错接口就失败。改配置前先 `resolvectl status` 看当前生效值，再决定改哪个文件，避免在被托管的文件上反复编辑。

### search 域导致的诡异解析失败

`search`（或 `domain`）搜索域是最容易制造"偶发、难复现"故障的配置。当查询名不含点时，resolver 会依次把每个 search 域拼到名字后面再查；如果拼出的第一个名字命中了通配记录或错误的权威，就会返回错误地址，而不是解析原始名字。

```bash
# 查看当前搜索域列表
cat /etc/resolv.conf | grep search

# 观察带点与不带点名字的解析差异
getent hosts api
dig api +search
dig api.example.com
```

典型陷阱：内网配置了 `search example.com`，应用用短名 `api` 连接，系统拼成 `api.example.com`；若该域下不存在或被通配记录接管，就返回空或错误结果。排查时用完整带点域名直连测试，能区分是名字本身问题还是 search 拼接问题。多 search 域会依次尝试，每次尝试都消耗解析时间，列表过长会明显拖慢短名解析；不必要的搜索域应从配置中移除。

### 常见误配与排障顺序

解析问题表象集中在超时、旧地址、偶发失败三类，根因往往在配置层而非网络层。下面按现象列最先核对的位置。

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 改了记录仍返回旧地址 | 递归或本地缓存未过期 | dig 看 TTL，对比权威与递归返回 |
| 某接口域名解析失败 | DNS 按接口路由走错上游 | resolvectl status 看接口 DNS |
| 短名解析到错误地址 | search 域拼接后命中错记录 | 用完整域名直连对比测试 |
| 普通查询失败但 +trace 正常 | 递归缓存或本机配置异常 | 绕过递归直接问权威 |
| hosts 改了不生效 | 旧 hosts 条目优先级高于 DNS | 检查 /etc/hosts 与 nsswitch 顺序 |

排障顺序建议：先确认应用实际使用的解析器和搜索域，再对比本机缓存、递归、权威三处返回，最后才动防火墙与网络连通性。把每一段的返回记录留档，便于对比复现；不同网络环境（办公网、VPN、机房）的 DNS 路由差异要单独验证。

### 本章要点

- 解析路径经 nsswitch、本地缓存、递归、根、TLD、权威，先确认应用用的是哪个解析器，再分段排查。
- `dig +trace` 绕过缓存逐级取记录，普通查询与 trace 结果不一致时优先查递归缓存与本机配置。
- TTL 在应用、本机、递归、权威多级缓存生效，改记录前先调小 TTL，紧急刷新需联系上游 DNS。
- systemd-resolved 下 resolv.conf 常为软链，改上游要改 resolved 配置，多网络按接口路由 DNS。
- search 域会把短名依次拼后缀，命中错误通配记录时用完整域名直连对照，多余搜索域应移除。
- 排障先解析后网络，分段返回留档，不同网络环境的 DNS 路由分别验证。