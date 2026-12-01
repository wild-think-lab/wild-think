---
title: 第 4 章 · DNS：域名怎么变成 IP
module: 入门篇
summary: 讲清域名解析顺序、记录类型、TTL 与缓存，学会用三种命令判断解析为何不生效。
minutes: 30
---

## 一、先弄懂它是什么

想象你到一栋大楼找人：记不住门牌号，就把人名报给前台，前台翻登记簿告诉你工位号。DNS 干的就是这件事——人记得住域名，机器只认 IP 地址，DNS 负责把名字翻译成地址。

一句话定义：**DNS（域名系统）是一套分布式的“域名 → IP”对照表**。它只负责名字到地址的翻译，不负责端口通不通、网页能不能打开，也不替你判断服务器程序是否在运行。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 解析 | 把域名换成 IP 的过程，也叫域名解析 |
| 递归查询 | 本机不用一层层去问，交给 nameserver，由它逐层向上追问到权威服务器 |
| 缓存 | 把刚查到的结果先存一段时间，期间不再重复提问 |
| TTL | 每条记录允许被缓存的时长，单位秒，到期后必须重新问 |
| A 记录 | 域名对应的 IPv4 地址 |
| AAAA 记录 | 域名对应的 IPv6 地址 |
| CNAME 记录 | 别名，指向另一个域名而不是直接指向 IP |
| nameserver | 本机配置里实际替你查 DNS 的那台服务器，写在 `/etc/resolv.conf` |
| NXDOMAIN | 权威服务器明确回复“这个域名不存在”的状态 |

应用一次解析的先后顺序：先看本机有没有现成映射（`/etc/hosts`），再由 `/etc/nsswitch.conf` 决定查名字的顺序，接着交给 `/etc/resolv.conf` 里的 nameserver；nameserver 先看自己的本地缓存，缓存过期或未命中才走递归查询，依次问根域、顶级域、权威服务器，最后把 IP 带回来。

## 二、动手：把一次解析一步步查清楚

**Step 1｜确认本机配置了哪台 DNS**

先看系统实际在用哪套解析配置，避免后面命令对着空配置跑。

```bash
cat /etc/resolv.conf
# 预期：看到 nameserver 开头的行，写着本机或局域网 DNS 地址
grep '^hosts' /etc/nsswitch.conf
# 预期：一行 hosts: files dns，files 先于 dns 表示 hosts 文件优先
which dig getent host
# 预期：列出三个命令的路径；缺哪个对应工具就没装
```

`resolv.conf` 里看不到 nameserver，先查网络配置，或确认文件是否被 NetworkManager 覆盖。

**Step 2｜用三种命令查同一个域名，对比差别**

`getent hosts` 走系统完整解析顺序（hosts、缓存、DNS），和应用实际体验一致；`dig` 直接向 DNS 服务器问报文，不读 hosts；`host` 是 `dig` 的简化版，只给结果。

```bash
getent hosts example.com
# 预期：一行 IPv4（或 IPv6）加域名；找不到会无输出并返回非 0
dig example.com +short
# 预期：只打印解析出的 IP，输出最干净
host example.com
# 预期：一行带 “has address” 的结果
```

三种结果不一致时，先分清是系统顺序（hosts、缓存）造成的，还是 DNS 本身没查到。

**Step 3｜指定 nameserver 对比查询**

指定服务器可以绕开本机配置，判断是本地缓存旧了，还是权威记录本身没改。

```bash
dig example.com @127.0.0.1 +short
# 预期：列出 A 记录 IP；若本地没有 DNS 服务会报超时，换 resolv.conf 里的 nameserver 再试
dig example.com
# 预期：QUESTION 段是查询名与类型，ANSWER 段给出 IP 和 TTL，SERVER 段是回答者
```

ANSWER 段里看不到结果、只有状态码，先看状态是 `NOERROR` 还是 `NXDOMAIN`。

**Step 4｜查看不同记录类型**

同一名下可以挂多种记录，分别查出来对照。

```bash
dig example.com A +short
# 预期：IPv4 地址
dig example.com AAAA +short
# 预期：IPv6 地址；没有 v6 记录时输出为空
dig example.com CNAME +short
# 预期：别名指向的域名；没有 CNAME 时输出为空
```

其余常见类型：`MX` 管邮件往哪台服务器送，`TXT` 写任意文本常做域名所有权验证，`NS` 标注这个域由哪台权威服务器管。

**Step 5｜故意在 hosts 里写一条映射，看优先级**

`/etc/hosts` 是本机硬编码映射，优先级高于 DNS；先把它写坏一次，再看懂命令结果的差别。

```bash
echo '192.0.2.10 example.com' | sudo tee -a /etc/hosts
getent hosts example.com
# 预期：返回 192.0.2.10，说明 hosts 抢先命中
dig example.com +short
# 预期：dig 仍直接问 DNS，不受 hosts 影响
sudo sed -i '/192.0.2.10 example.com/d' /etc/hosts
# 预期：把刚加的那一行删掉，恢复原状
```

`getent` 仍旧返回旧地址，先查 hosts 里有没有残留行；实验结束务必删干净。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `getent hosts` 找不到域名、返回非 0 | 域名拼错，或权威记录确实不存在 | `dig example.com +short` 看状态码是否 `NXDOMAIN` |
| `dig` 返回 `SERVFAIL` | nameserver 自身故障，或权威区配置异常 | 换另一台 nameserver 对比，查权威记录是否加载成功 |
| 浏览器拿到的 IP 和 `dig` 结果不一致 | 本地 hosts 或系统缓存命中了旧值 | `getent hosts example.com` 走系统顺序再比一次 |
| 解析卡几秒才出结果 | DNS 请求超时后重试，nameserver 响应慢 | 看 `dig` 输出末尾的查询耗时，核对 `resolv.conf` |
| 刚改完解析，各处仍返回旧 IP | 旧记录还在 TTL 缓存期内未过期 | 用 `dig @指定服务器` 直接问权威，对比各地缓存 |
| 同一名字下 CNAME 和 A 记录同时配置 | 两类记录不能共存，权威区加载失败 | 先删其中一类，`dig` 查该名字实际返回哪条 |
| 只有这台机器解析不对，其它机器正常 | `/etc/hosts` 里写错了一行映射 | `cat /etc/hosts` 找与该域名对应的行 |

## 四、五个坑

1. **把 `dig` 结果当成应用实际结果**：`dig` 直接问 DNS 服务器，绕过 `/etc/hosts` 和系统缓存；应用走的是 `getent` 那条完整顺序。只看 `dig` 就下结论，会漏掉 hosts 和缓存造成的不一致。
2. **以为改 hosts 对全网生效**：`/etc/hosts` 只写在本机，其它机器完全看不到。在 hosts 里临时指一个旧 IP，本机永远按旧 IP 走，容易误判成“服务没上线”。
3. **忽略 TTL，改完就等立刻生效**：每条记录带 TTL，各地缓存按 TTL 保留旧值。改解析后旧 IP 还会被用一段时间，上线迁移前应先把 TTL 调小，切完再调回。
4. **CNAME 和 A 记录写在同一个名字上**：CNAME 是别名，同一名字不能再挂 A 记录，否则权威区配置报错、解析直接失败。配域名时先确认这个名字是走别名还是直接指 IP。
5. **把“域名不通”当成网络断了**：`ping` 不通域名可能只是 DNS 没解析出来，链路本身是通的。先 `getent hosts` 看能不能拿到 IP，再谈端口和链路问题，别一上来就排查路由。

## 五、检查清单

```text
[ ] 能按顺序说出解析流程：hosts → nsswitch 顺序 → nameserver 缓存 → 递归查询
[ ] 会用 cat 看 /etc/resolv.conf 和 /etc/hosts，知道两个文件各管什么
[ ] 分得清 getent hosts、dig、host 三种命令各自走哪条解析路径
[ ] 会用 dig @指定服务器 +short 绕开本地缓存对比查询
[ ] 认得 A、AAAA、CNAME 记录各自指向什么，知道 CNAME 不能与 A 并存
[ ] 能解释 TTL 是什么，说清“改了解析不生效”先查缓存还是先查记录
[ ] 看到 NXDOMAIN、SERVFAIL 知道分别代表哪一类问题
[ ] 有练习目录，敢往 hosts 加一行再删掉，验证优先级后恢复原状
```
