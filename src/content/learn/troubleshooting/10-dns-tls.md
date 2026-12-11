---
title: 第 10 章 · DNS 与 TLS 排障：解析、证书、握手失败
module: 进阶篇
summary: 能通却报错、偶发超时的问题里有一半出在 DNS 和 TLS，这一章把解析链路与握手阶段逐层拆开。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「troubleshooting」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

类比打电话：先查号码簿（DNS），拨通后双方核验证件（TLS 握手），任一环节出错都会"打不通"。这一章把解析链路与握手阶段逐层拆开：本地缓存、递归解析、权威链，证书有效期、链与 SNI。HTTP 层状态码在应用排错那一章，这里不展开。

```
应用 → 本地缓存 → /etc/resolv.conf 指定的递归 DNS → 逐级问根/顶级域/权威
→ 拿到 A/AAAA 记录 → TCP 连接 → TLS 握手（SNI → 证书链 → 密钥协商）→ 应用数据
```

能 ping 通不代表服务正常：ICMP 走另一套；DNS 解析错了、证书链断了，ping 照样通。偶发超时多是缓存切换、多解析记录轮询或上游 DNS 抖动；固定报错多是配置、证书或本地时间问题。

### DNS 链路四层

```
① 本地缓存：浏览器与系统缓存，先命中就不再出网
② 递归解析器：本机 resolv.conf 指定的 DNS，代查并缓存
③ 权威域名服务器：持有该域名记录，返回最终答案
④ 多记录轮询：一个域名多条 A 记录，解析器轮流返回
```

判据：本地解析与公共 DNS 结果不同，先看本机缓存、hosts 文件与递归服务器配置，不急着怀疑权威站。

### TLS 握手阶段

```
ClientHello（带 SNI）→ ServerHello + 证书链 → 校验有效期/域名/链/时间 → 密钥协商 → 加密通信
```

SNI 的作用：一台服务器托管多个域名时，客户端在握手报文里告诉服务器要访问哪个域名，服务器返回对应证书；不支持 SNI 的客户端会拿到默认证书，出现域名不匹配。

### 证书链怎么看

```
叶子证书（本站）→ 中间 CA → 根 CA（本机信任库）
```

中间证书缺失：浏览器/客户端自行补齐则正常，严格校验的客户端直接报链不完整；根证书不在本机信任库，报未知 CA。

一套合格的 DNS/TLS 排障与一套不合格的，差别在逐层定位、区分本地与上游、证据可复现：

- 合格：从缓存→递归→权威逐级比对，握手报错按证书/链/SNI/时间分类，命令输出作为判据。
- 不合格：一把抓着"网络问题"重启，本地缓存与权威混为一谈，不核对本机时间，偶发问题只靠重试。

**底线：解析先比本地与公共 DNS；握手先核时间与证书；SNI 缺失看默认证书；偶发问题查缓存与多记录；结论必须有命令输出支撑。**

## 二、动手：逐层拆解析与握手

1. 先看本机当前解析结果，再用公共 DNS 对比：

```
$ dig order.example.com

; ANSWER SECTION:
order.example.com. 60 IN A 10.20.3.11
order.example.com. 60 IN A 10.20.3.12

$ dig @8.8.8.8 order.example.com +short
10.20.3.11
10.20.3.12
```

预期：两个来源结果一致说明解析正常；本地与公共结果不同，先查本机 hosts、缓存与 resolv.conf 指定的递归服务器；只解析到旧 IP，看缓存 TTL 是否未过期。

2. 用 `+trace` 逐级看根、顶级域与权威返回：

```
$ dig order.example.com +trace
.                       3600000 IN NS  a.root-servers.net.
com.                    172800  IN NS  a.gtld-servers.net.
example.com.            172800  IN NS  ns1.example.com.
order.example.com.      60      IN A   10.20.3.11
```

预期：最后一段由权威服务器返回最终答案；链条在某一级断掉或返回 NXDOMAIN，定位到该级的解析问题；TLD 与权威不一致是配置或传播问题。

3. 检查证书链、有效期与域名匹配：

```
$ openssl s_client -connect order.example.com:443 \
  -servername order.example.com -showcerts 2>/dev/null | \
  openssl x509 -noout -subject -issuer -enddate
subject=CN=order.example.com
issuer=CN=Intermediate CA
notAfter=Dec 22 23:59:59 2027 GMT
```

预期：subject 含访问域名，未过期，issuer 指向中间 CA；再 `openssl s_client ... -showcerts` 看是否返回中间证书，链断在中间则补全服务器侧证书链。

4. 核对本机时间与 SNI：证书校验对系统时间敏感，时间偏移过大时未过期证书也会被判失效：

```
$ timedatectl | grep "Local time"
               Local time: Thu 2026-12-03 10:42:18 CST
```

```
# 不带 SNI 对比，看返回的默认证书
$ openssl s_client -connect order.example.com:443 2>/dev/null | \
  openssl x509 -noout -subject
subject=CN=default.example.com
```

预期：不带 `-servername` 时返回默认证书；若业务要求 SNI，客户端必须带上；本机时间与 NTP 偏差超过证书有效期窗口，先校时再排证书。

**演练要求**：本地与公共 DNS 结果比对过；`+trace` 链条逐级读完；证书有效期、域名、链核对过；本机时间校准；SNI 缺失场景复现；偶发问题查缓存与多记录轮询。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 本地解析到旧 IP | 本地缓存未过期或 hosts 写死 | 缓存 TTL、/etc/hosts、resolv.conf |
| 本地与公共 DNS 结果不同 | 递归服务器配置或内网视图 | resolv.conf 指定的递归 DNS 与分流规则 |
| 域名解析失败 NXDOMAIN | 权威记录未配或未传播 | dig +trace 最后一级权威返回 |
| 偶发连到异常 IP | 多记录轮询或某条记录异常 | 全部 A 记录与后端健康状态 |
| 握手报证书过期 | 证书到期或本机时间偏移 | 证书 enddate 与本机 NTP 时间 |
| 证书域名不匹配 | SNI 缺失或虚拟主机配错 | -servername 与返回 subject 对比 |
| 链不完整报错 | 中间证书未下发 | -showcerts 返回的证书数量 |
| 根 CA 不被信任 | 根证书不在本机信任库 | issuer 与系统信任库 |

## 四、五个坑

1. **把 ping 通当成服务正常**
   现象：ping 得通，业务却报证书或解析错误。
   原因：ICMP 与 TCP/TLS 是不同链路。
   怎么避免：按 DNS → TCP → TLS → 应用分层验证，不拿 ping 下结论。

2. **只看一条解析记录**
   现象：偶发连到有问题的后端，时好时坏。
   原因：域名有多条 A 记录轮询，只查了当前一条。
   怎么避免：`dig` 看全部 ANSWER，逐台核对后端健康状态。

3. **忽略本机时间偏移**
   现象：证书明明没过期，客户端却报失效。
   原因：本机时间快/慢出证书有效期窗口。
   怎么避免：先核对 NTP 同步与系统时间，再判断证书本身。

4. **排查只盯权威站，不查本地缓存**
   现象：改了 DNS 记录，本机仍解析到旧地址。
   原因：本地缓存或 hosts 仍命中旧结果。
   怎么避免：先清缓存对比本地与公共 DNS，再看权威传播。

5. **握手报错只换网络重试**
   现象：反复重连，报错没有变化。
   原因：错误固定来自证书、链或 SNI，重试不改变结果。
   怎么避免：固定报错按证书/链/SNI/时间分类取证，偶发超时才考虑缓存与轮询。

## 五、检查清单

```
[ ] 故障域名的本地解析结果已记录
[ ] 公共 DNS 结果已对比，差异定位到缓存或递归
[ ] dig +trace 逐级读到权威返回
[ ] 多条 A 记录逐条核对后端健康
[ ] 证书 subject 与访问域名一致
[ ] 证书未过期，本机时间已校准
[ ] 证书链含中间证书，根 CA 在信任库
[ ] SNI 缺失场景已复现并核对默认证书
[ ] 偶发超时查过缓存 TTL 与多记录轮询
[ ] 结论均有命令输出作为依据
```
