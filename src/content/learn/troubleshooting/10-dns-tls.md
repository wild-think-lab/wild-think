---
title: 第 10 章 · DNS 与 TLS 排障：解析、证书、握手失败
module: 进阶篇
summary: 能通却报错、偶发超时的问题里有一半出在 DNS 和 TLS，这一章把解析链路与握手阶段逐层拆开。
minutes: 50
---

## 一、先弄懂它是什么

一次 HTTPS 请求在业务代码之前，至少要过两道关：

1. **DNS 解析**：域名 → IP。走 `/etc/hosts` → 本地缓存 → `resolv.conf` 里的 nameserver → 递归查询（根 → 域 → 权威）。任何一跳慢或错，表现都是"接口偶发超时"。
2. **TLS 握手**：TCP 建连后协商版本、校验证书链、验签、换密钥。失败点通常落在**证书过期、链不全、SNI 不匹配、时间不同步、mTLS 客户端证书缺失**。

两者共同的特征：**应用日志只会说"连接失败"或"超时"，不会告诉你具体卡在哪**。所以排障必须回到链路本身，而不是在应用里加日志。

## 二、动手：两条链路各自的验证命令

```bash
# DNS：确认解析走的是谁、拿到什么、TTL 多少
cat /etc/resolv.conf                 # nameserver 是谁，有没有被容器覆盖
getent hosts api.example.com         # 走系统 NSS 的真实结果（最接近应用行为）
dig +trace api.example.com           # 从根开始逐跳，看哪一层没应答
dig @8.8.8.8 api.example.com +short  # 换一个解析器对比，判断是本地 DNS 还是权威问题
dig api.example.com +noall +answer   # 看 TTL 与记录类型

# TLS：确认证书链、协议版本、SNI 是否正确
openssl s_client -connect api.example.com:443 -servername api.example.com -showcerts </dev/null 2>&1 | head -40
openssl s_client -connect api.example.com:443 -servername api.example.com -verify_return_error </dev/null
echo | openssl s_client -connect api.example.com:443 -servername api.example.com 2>/dev/null | openssl x509 -noout -dates -subject -issuer
curl -v --resolve api.example.com:443:10.0.0.12 https://api.example.com/health   # 绕过 DNS 直连某台，验证是解析问题还是服务问题
```

几个判据点：

- `verify error:num=20:unable to get local issuer certificate` → **服务端没发中间证书**（链不全），浏览器能容错、Java/Go 客户端常常不能。
- `certificate has expired` → 证书过期；顺手看 `-dates` 的 `notBefore`，也常有"机器时间快/慢"导致的假过期。
- 握手停在 `ClientHello` 之后 → 大概率是 SNI / 端口 / 中间设备（WAF、LB）在拦。
- `dig` 直连权威正常、走本地 DNS 慢 → 本地解析器或缓存问题；容器里要看 `dnsConfig` 是否被改写。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 偶发 5~10 秒超时，重试即好 | DNS 解析超时后走第二个 nameserver | `resolv.conf` 的 timeout/attempts、`dig` 耗时 |
| 只有某个客户端报证书错误，浏览器正常 | 客户端不认中间证书 / 缺 CA | `openssl s_client -showcerts` 是否只回一张证书 |
| 证书刚续期仍报过期 | 服务进程未重载证书 / 有多台实例没更新 | 各实例的证书指纹、LB 后端是否全量更新 |
| 内网互调报 `x509: certificate signed by unknown authority` | 自签证书未加入信任库 | 客户端 truststore 是否包含内部 CA |
| 域名解析到旧 IP | TTL 未过 / 本地缓存 / 权威未改 | `dig` 权威结果 vs `getent` 本地结果 |
| 只有容器内解析失败 | 容器 DNS 配置或网络策略 | `docker exec` 里 `cat /etc/resolv.conf`、CoreDNS 日志 |

## 四、五个坑

1. **只看应用日志，不看链路**：把 DNS 慢当成"服务慢"，反复扩容应用，问题一直在。
2. **`ping` 通了就认为域名没问题**：`ping` 可能走的是缓存过的旧 IP，也可能 `ping` 用的是另一套解析路径。
3. **证书链只配了叶子证书**：Nginx 的 `ssl_certificate` 要包含"叶子 + 中间"，顺序不能反。
4. **忽略时间同步**：节点时间偏几分钟，证书校验、JWT、签名全部报错。`chronyc tracking` 一眼能看出偏差。
5. **改 TTL 太晚**：切流量前才把 TTL 从 3600 降到 60，缓存里的旧记录还要挂一小时。切之前一天就降。

## 五、检查清单

```text
[ ] 应用侧记录的是"连接失败的具体阶段"（解析/建连/握手/首包），不是笼统的 error
[ ] resolv.conf 的 nameserver 与 timeout 有明确基线，容器 DNS 不被意外改写
[ ] 关键域名有监控：解析耗时、解析结果变更、TTL 剩余
[ ] 证书到期监控覆盖所有入口（含内部 mTLS 与 LB 后端）
[ ] 证书链完整（叶子 + 中间），并定期用 openssl 验一遍
[ ] 所有节点开启时间同步，偏差阈值告警
[ ] 切流量前 24 小时已把 TTL 降到 60
[ ] 有 curl --resolve 这类"绕过 DNS 直连实例"的排障手法，能快速区分解析与服务
```
