---
title: 第 18 章 · 内网基础服务：DNS / DHCP / NTP
module: 熟练篇
summary: 自建内网 DNS 与 DHCP，用 chrony 统一时钟，理解时间不同步引发的连锁故障。
minutes: 45
---

## 一、先弄懂它是什么

把内网基础服务想成办公楼的门牌、前台与对表：DNS 负责把主机名翻译成地址，DHCP 负责给新到的设备分配地址与参数，NTP 负责让所有机器时钟一致。三件事各自独立运行，又通过 DHCP 下发的 DNS 与 NTP 地址串成一条链，任一环节失效都会沿这条链放大。

一句话定义：本章自建内网 BIND 提供域名解析，DHCP 服务管理地址池与固定租约，chrony 统一内网时钟；理解时间不同步、解析错误、地址冲突引发的连锁故障。边界：只讲单机部署与联调，不讲主从 DNS 同步、DHCP 中继跨网段与大规模时钟层级。

### 三者分工与相互依赖

DNS 回答"名字对应哪个地址"，DHCP 回答"这台机器拿哪个地址、网关与 DNS 填什么"，NTP 回答"大家的钟对到一起没有"。依赖链是：新设备先经 DHCP 拿到地址、DNS 服务器地址与 NTP 服务器地址，再用 DNS 解析其他机器，再向 NTP 对时。DHCP 配错 DNS，下游就解析不到内网域名；DNS 不可用，靠名字互访的服务全部报错；时钟不一致，Kerberos、证书校验、日志排障都会出问题，即使地址链路本身正常。

### BIND 主配置与 zone 文件

BIND 的主配置 `named.conf` 声明监听网段、允许递归的客户端与各 zone 文件位置；zone 文件写本域内主机名与记录类型（A、AAAA、CNAME、PTR）。`$TTL` 决定记录缓存时长，NS 记录指向本域权威服务器。改配置后先做静态校验再重载，不要直接重启服务带着语法错误上线。zone 文件里每条记录结尾的点不能漏，相对名会按本域自动补全，绝对名必须以点结束。

### DHCP 作用域与固定租约

作用域是一段可分配的地址范围，配网关、子网掩码、租约时长，以及要下发的 DNS、NTP、搜索域等选项。动态租约按地址池顺序分发，到期续约；固定租约按 MAC 地址绑定指定 IP，用于服务器、打印机这类地址需要稳定的设备。地址池要预留出静态配置与固定绑定的部分，避免 DHCP 把已被占用的地址分出去造成冲突。租约冲突在客户端表现为时通时断、ARP 表闪烁。

### chrony 时钟同步判读

chrony 由 `chronyd` 常驻进程与 `chronyc` 客户端组成。配置里 `server` 指向上游时间源，`allow` 决定哪些网段可以把本机作为下游时间源。`chronyc sources -v` 列出每个源的可达性、偏移量与步进状态；^* 表示当前选中的同步源，^? 表示不可达或未选中。刚启动时机器先按本地时钟运行，逐步对齐到源；偏移过大时chrony 会先测量再步进，不是立刻把时钟拨到目标值。

### 服务不可用时的连锁影响

DNS 挂了，用户与服务只能靠 IP 互访，配置里写域名的连接全部失败；DHCP 挂了，新设备拿不到地址，已有租约到期后无法续约；NTP 挂了，短期看不出症状，累积偏差会让证书有效期判断、票据认证与日志时间线先后错乱。排障要顺着依赖链定位：先看地址是否拿到，再看 DNS 选项是否下发，最后核对时钟偏移，不要一上来就重启所有服务。

### 校验工具与排错顺序

`named-checkconf` 校验主配置语法，`named-checkzone` 校验 zone 文件记录；客户端用 `dig`、`nslookup` 验证解析，`dhclient` 或租约文件看拿到的地址与选项；`chronyc tracking` 看当前同步状态与偏移。排错顺序：端口是否监听 → 配置是否通过校验 → 服务状态 → 客户端实际收到的参数 → 上游时间源与解析结果，逐层排除而不是凭印象重启。

## 二、动手：从端口排查到三个服务跑通

1. 装 BIND，写主配置与 zone 文件并校验：

先确认 `named` 监听内网网段，递归只对内网开放；zone 文件写本域主机记录。改完先用工具校验，再重载服务。

```bash
named-checkconf /etc/named.conf
# 预期：无输出即主配置语法通过；报错按行号修
named-checkzone lab.local /var/named/lab.local.zone
# 预期：zone 文件记录合法，打印加载条目数
```

```text
# /var/named/lab.local.zone 片段
$TTL 3600
@   IN  NS  ns.lab.local.
ns  IN  A   10.0.0.10
app IN  A   10.0.0.21
```

```bash
systemctl reload named
dig @127.0.0.1 app.lab.local
# 预期：解析出 10.0.0.21；查不到先看 zone 文件记录与缓存
```

解析不到先核对记录结尾的点、zone 是否在 `named.conf` 登记，以及防火墙放行 53 端口。

2. 配 DHCP 作用域与固定租约：

作用域划出可分配地址，配网关与下发的 DNS、NTP；服务器类设备用 MAC 绑定固定地址。

```text
# /etc/dhcp/dhcpd.conf 片段
subnet 10.0.0.0 netmask 255.255.255.0 {
  range 10.0.0.100 10.0.0.199;
  option routers 10.0.0.1;
  option domain-name-servers 10.0.0.10;
  option ntp-servers 10.0.0.10;
}
host printer01 {
  hardware ethernet 00:1a:2b:3c:4d:5e;
  fixed-address 10.0.0.51;
}
```

```bash
dhcpd -t -cf /etc/dhcp/dhcpd.conf
# 预期：配置测试通过；语法错误会指出行号
systemctl restart dhcpd
```

客户端拿不到地址，看 67/68 端口与网段是否一致；地址冲突先核对固定绑定与静态占用是否落在地址池内。

3. 配 chrony 上游与下游网段，判读 sources：

`server` 指向上游时间源，`allow` 放行下游；配置生效后用客户端命令看同步状态。

```text
# /etc/chrony.conf 片段
server 10.0.0.10 iburst
allow 10.0.0.0/24
```

```bash
systemctl restart chronyd
chronyc sources -v
# 预期：选中源前标 ^*；^? 为不可达，核对上游地址与 UDP 123
chronyc tracking
# 预期：参考源、偏移量与步进状态可见，偏移逐步收敛
```

sources 全 ^? 先查上游地址、UDP 123 出站；偏移长期不收敛，核对机器硬件时钟与是否被虚拟化时间驱动覆盖。

4. 联调：验证 DHCP 下发的 DNS 与 NTP：

让一台新客户端走 DHCP，核对拿到的 DNS、NTP 地址是否与配置一致，再分别做解析与对时验证。

```bash
# 客户端查看租约与下发选项
cat /var/lib/dhcp/dhclient.leases | grep -E 'domain-name-servers|ntp-servers'
# 预期：DNS 与 NTP 地址与 DHCP 配置一致
dig @10.0.0.10 app.lab.local
chronyc tracking
```

DNS 选项没下发，回 DHCP 配置核对 `option` 拼写；客户端仍用旧地址，先释放租约重新获取。

5. 故障注入与回归检查：

分别停掉单个服务观察客户端表现，确认依赖链上的症状符合预期，恢复后再做一轮解析、租约与对时回归。

```bash
systemctl stop named     # 观察靠名字互访是否报错
systemctl stop dhcpd     # 观察新设备拿地址、旧设备续约
systemctl stop chronyd   # 观察时钟偏差随时间累积
```

回归：三服务恢复后，客户端能解析内网域名、续约拿到正确选项、chronyc tracking 偏移回到秒级以内。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| dig 查内网域名无答案 | zone 记录缺失，或记录末尾点写错 | `named-checkzone` 结果，核对 A/CNAME 记录与域名后缀 |
| 主配置重载失败 | `named.conf` 语法或网段写法有误 | `named-checkconf` 行号，核对括号与 allow 网段 |
| 新设备拿不到 IP | 67/68 端口不通，或网段与作用域不符 | 防火墙与监听网段，核对客户端所在子网 |
| 设备地址时通时断 | DHCP 地址池与静态配置冲突 | 地址池范围、固定绑定与已占用地址清单 |
| DHCP 没下发 DNS | `option domain-name-servers` 漏配或拼错 | dhcpd.conf 选项段，客户端租约文件核对 |
| chronyc sources 全 ^? | 上游不可达或 UDP 123 被拦 | 上游地址、123 端口出站与 allow 网段 |
| 服务在线但票据/证书校验失败 | 时钟偏差累积超过允许窗口 | `chronyc tracking` 偏移量，核对时间源与硬件时钟 |

## 四、五个坑

1. **zone 记录末尾漏点导致域名拼接错误**
   现象：解析出的域名多出本域后缀，指向不存在的主机。
   原因：把绝对域名写成相对名，BIND 自动补全了本域后缀。
   怎么避免：绝对记录以点结束，相对名按规则书写，改完 `named-checkzone` 复核。

2. **地址池包含已静态占用的服务器**
   现象：两台设备争用同一 IP，ARP 表闪烁、连接时断时续。
   原因：划分作用域时没有把静态配置与固定绑定从池中扣除。
   怎么避免：先盘点已占用地址，地址池只留动态段，服务器走固定绑定。

3. **只装 DHCP 不下发 DNS 与 NTP 选项**
   现象：客户端拿到地址，却解析不到内网名字、时钟各自漂移。
   原因：作用域只配了 range，漏配 `domain-name-servers` 与 `ntp-servers`。
   怎么避免：联调时读客户端租约文件，核对下发选项齐全再交付。

4. **chrony 配置了上游却没放行下游网段**
   现象：本机能对时，内网其他机器无法把它当时间源。
   原因：`allow` 网段缺失或写错，下游请求被拒。
   怎么避免：在配置里显式 `allow` 内网网段，用下游机器 `chronyc sources` 验证。

5. **服务挂了按习惯逐个重启而不查依赖链**
   现象：重启一轮后症状依旧，问题出在跨服务配置上。
   原因：没顺着地址、解析、时钟的依赖顺序定位，凭印象动手。
   怎么避免：先端口与配置校验，再看客户端实际收到的参数，逐层排除。

## 五、检查清单

```text
[ ] named 只对内网开放递归，主配置与 zone 文件都通过 check 工具校验
[ ] zone 记录末尾点正确，A/CNAME/PTR 记录与主机清单一致
[ ] DHCP 地址池已扣除静态占用与固定绑定，网关、掩码选项齐全
[ ] 作用域下发了 DNS、NTP 与搜索域，客户端租约文件核对无误
[ ] 服务器、打印机类设备按 MAC 绑定固定地址，不随动态池漂移
[ ] chrony 配好上游 server 与 allow 网段，sources 选中源标 ^*
[ ] chronyc tracking 偏移收敛到秒级以内，时钟偏差不影响证书与票据
[ ] 完成过故障注入：停 DNS、DHCP、NTP 分别观察客户端连锁症状
[ ] 服务恢复后回归：解析、续约、对时三项都回到正常状态
[ ] 排障有固定顺序：端口监听、配置校验、服务状态、客户端参数、上游结果
```
