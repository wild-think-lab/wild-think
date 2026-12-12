---
title: 第 8 章 · 诊断工具：一条"不通"的完整取证链（手把手）
module: 熟练篇
summary: 从"用户说访问不了"讲起，按地址 → 路由 → 端口 → 应用 → 抓包五步固定取证，每一步给命令与判定标准，再用 mtr 看懂"丢包从哪一跳开始"，最后整理成一页排查单。
minutes: 105
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；**工具包名不同**：`mtr`、`iproute`、`bind-utils`（Ubuntu 叫 `dnsutils`）、`traceroute`（Ubuntu 同名）。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| 客户端 | 一台 Linux | 发起访问 |
| 服务端 | 一台 Linux 跑 nginx | 被访问 |
| 工具 | `ip`、`ss`、`nc`、`mtr`、`traceroute`、`curl`、`dig` | 逐个装 |
| 权限 | 部分命令需 root | `mtr`、`tcpdump` |

```bash
sudo dnf install -y iproute mtr traceroute nmap-ncat bind-utils curl 2>/dev/null \
 || sudo apt install -y iproute2 mtr-tiny traceroute netcat-openbsd dnsutils curl

for c in ip ss nc mtr traceroute curl dig; do printf '%-10s ' "$c"; command -v "$c" >/dev/null && echo OK || echo MISSING; done
# 预期：全部 OK
```

## 一、先弄懂：五步取证链，顺序不能乱

```
1. 地址层   我配的地址对吗？对端地址对吗？        ip a / ip route
2. 路由层   包能出去吗？走哪条路？                ip route get / traceroute / mtr
3. 端口层   对方端口开着吗？我这边允许吗？        nc -zv / ss -lntp / iptables -L
4. 应用层   服务在听但响应对吗？                  curl -v / 抓包看内容
5. 证据层   到底是没发、没到、还是没回？          两端 tcpdump
```

**乱序排查的典型浪费**：一上来 `curl` 报错就去改 nginx，实际是 DNS 解析到错误 IP。

### 每步的"判定标准"

| 步骤 | 通过标准 | 不通过说明 |
| --- | --- | --- |
| 地址 | 本机 IP/掩码/网关符合规划 | IP 冲突、掩码错、网关错 |
| 路由 | `ip route get <目标>` 有正确 via | 缺默认路由、策略路由错 |
| 端口 | `nc -zv` 秒回 succeeded | 端口没开 / 被防火墙 DROP / REJECT |
| 应用 | `curl -v` 拿到 2xx 或预期 4xx | 应用错、证书错、上游错 |
| 证据 | 两端抓包能对应上 | 中间设备丢包 / 非对称路由 |

### "ping 通但端口不通"与"端口通但应用 500"

这两件事代表完全不同的层：ping 只证明 IP 可达（ICMP），端口通只证明 TCP 握手成功，业务能不能用必须看应用层。

**三层分别用三个工具**：`ping` → `nc` → `curl`。不要用一个工具推断另一层。

## 二、动手 A：从地址到路由

### 第 1 步：确认本机地址与网关

```bash
ip -br a
# 预期：网卡 UP 且有期望的 IP/掩码

ip route
# 预期：有 default via <网关> dev <网卡>
```

**没有 default 行**：无法访问其它网段。

### 第 2 步：确认"去目标走哪条路"

```bash
ip route get 223.5.5.5
# 预期：via 192.168.56.1 dev ens33 src 192.168.56.10

ip route get 192.168.56.20
# 预期：dev ens33 src 192.168.56.10（同网段无 via）
```

**`ip route get` 比 `ping` 更能定位"路由错"**：它直接告诉你内核会怎么发包。

### 第 3 步：逐跳探测

```bash
traceroute -n 223.5.5.5 2>/dev/null | head -8
# 预期：逐跳 IP，若干跳后到达目标

mtr -n -r -c 10 223.5.5.5 2>/dev/null | head -12
# 预期：表格形式，含 Loss% / Avg / Best / Wrst
```

**注意**：`traceroute` 用 UDP/ICMP，被中间设备限速时会显示 `* * *`，不代表真的不通。

### 第 4 步：读懂 mtr 的"丢包从哪开始"

```text
HOST                 Loss%   Snt   Avg  Best  Wrst
1. 192.168.56.1       0.0%    10   0.4   0.3   0.9
2. 100.64.0.1         0.0%    10   3.1   2.8   4.0
3. 10.10.0.1         30.0%    10   5.2   4.9   6.1
4. 10.20.0.1          0.0%    10   9.8   9.1  11.0   ← 后面恢复 0%
5. 223.5.5.5          0.0%    10  12.1  11.5  13.0
```

**关键判读**：

- 某跳开始丢包，且**后续跳恢复 0%** → 那一跳只是"不回 ICMP"，**链路本身没丢包**；
- 某跳开始丢包，且**后续跳也持续丢** → 真实丢包点在这一跳之后；
- 首跳就丢 → 本机到网关之间（网线/无线/交换机）。

**只看"某一跳 30%"就下结论是错的**，要看它后面是否延续。

## 三、动手 B：端口与应用

### 第 1 步：测端口（TCP 握手层）

```bash
nc -zv 192.168.56.20 80
# 预期：succeeded!（说明 TCP 能通）

nc -zv -w2 192.168.56.20 9999
# 预期：Connection refused（端口没监听，回 RST）
```

```bash
# 区分"拒绝"与"超时"
time nc -zv -w3 192.0.2.1 80
# 预期：超时（~3s），说明被 DROP 或不可达
```

| 结果 | 含义 |
| --- | --- |
| succeeded | 端口开且可达 |
| Connection refused | 到了主机，但端口没监听（RST） |
| timed out | 包被丢弃或路径不通 |

### 第 2 步：确认服务端真的在听

```bash
# 服务端
sudo ss -lntp | grep :80
# 预期：0.0.0.0:80 与进程名 nginx

sudo ss -lntp | grep 127.0.0.1:80
# 若只有 127.0.0.1，说明只监听本机，外部连不上
```

**`ss` 的地址列决定谁能连**：`0.0.0.0`/`::` 全部，`127.0.0.1` 只有本机，`192.168.56.20` 只有该网卡。

### 第 3 步：确认防火墙没拦

```bash
# firewalld（Rocky）
sudo firewall-cmd --list-all
# ufw（Ubuntu）
sudo ufw status verbose
# iptables 直查
sudo iptables -L INPUT -n -v --line-numbers | head -10
# nftables
sudo nft list ruleset 2>/dev/null | head -20
```

**计数为 0 的 DROP 规则**说明流量没走到它（可能是别的规则先命中）。

### 第 4 步：应用层用 curl 取证

```bash
curl -v --max-time 5 http://192.168.56.20/
# 预期：Connected to ... > GET / ... < HTTP/1.1 200

curl -v --max-time 5 -H 'Host: demo.local' http://192.168.56.20/
# 预期：若虚拟主机配置不对会 404 —— 用 Host 头区分是网络问题还是配置问题
```

```bash
# 只看状态码与耗时
curl -sS -o /dev/null -w 'code=%{http_code} ttfb=%{time_starttransfer}\n' http://192.168.56.20/
```

## 四、动手 C：抓包定论 + 一页排查单

### 第 1 步：两端同时抓，锁定"包到没到"

```bash
# 服务端
sudo tcpdump -i any -nn 'tcp port 80' -c 10
# 客户端同时执行
curl -sS --max-time 3 http://192.168.56.20/ -o /dev/null || echo "失败"
```

判读：

| 客户端看到 | 服务端看到 | 结论 |
| --- | --- | --- |
| SYN 出 | 无 | 中间被 DROP/路由不通 |
| SYN 出 | SYN 入并回 SYN-ACK | 服务端正常，问题在回程或客户端防火墙 |
| SYN 出、收到 RST | 无（RST 来自中间设备） | 被设备拒绝 |
| 握手完成、请求发出 | 无请求 | 应用/代理层问题 |

### 第 2 步：把五步写成一页排查单

```bash
cat > netcheck.sh <<'EOF'
#!/usr/bin/env bash
set -uo pipefail

HOST=${1:?用法: $0 <host> [port]}
PORT=${2:-80}

echo "== 1 地址 =="
ip -br a | sed 's/^/  /'
echo "== 2 路由 =="
ip route get "$HOST" 2>/dev/null | sed 's/^/  /'
echo "== 3 解析 =="
getent hosts "$HOST" | sed 's/^/  /' || echo "  解析失败"
echo "== 4 端口 =="
nc -zv -w3 "$HOST" "$PORT" 2>&1 | sed 's/^/  /'
echo "== 5 应用 =="
curl -sS -o /dev/null -w '  code=%{http_code} dns=%{time_namelookup} tcp=%{time_connect} ttfb=%{time_starttransfer}\n' \
  --max-time 5 "http://$HOST:$PORT/" 2>&1 || true
EOF

chmod +x netcheck.sh
./netcheck.sh 127.0.0.1 8080
# 预期：五段输出，端口 succeeded，code 为 200 或 404
```

### 第 3 步：故意造四种故障，各跑一次

```bash
# ① 端口不通
./netcheck.sh 127.0.0.1 9999
# 预期：Connection refused

# ② 域名不解析
./netcheck.sh no-such-host.invalid 80
# 预期：解析失败

# ③ 超时（黑洞地址）
./netcheck.sh 192.0.2.1 80
# 预期：timed out

# ④ 应用层 404（Host 不匹配）
curl -sS -o /dev/null -w '%{http_code}\n' -H 'Host: nope.local' http://127.0.0.1:8080/
# 预期：404
```

**四种故障在五步链里卡的位置各不相同**，这就是固定顺序的价值。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 完全 ping 不通 | 地址/掩码/网关/链路 | `ip -br a`、`ip route` |
| ping 通、端口拒绝 | 服务没监听 | `ss -lntp` |
| ping 通、端口超时 | 防火墙 DROP | `iptables -L -v`、`nft list ruleset` |
| 端口通、curl 卡住 | 应用处理慢/TLS | `curl -v`、应用日志 |
| 端口通、404 | 虚拟主机/路径 | `-H Host:` 测试 |
| mtr 某一跳丢包 | 多为 ICMP 限速 | 看后续跳是否恢复 |
| 只能本机访问 | 监听 127.0.0.1 | `ss -lntp` 地址列 |
| 两端抓包对不上 | 非对称路由/中间设备 | 对比源/目的地址与路径 |

## 六、五个坑

1. **用 ping 判断"服务是否可用"**
   现象：ICMP 通就以为服务没问题。
   怎么避免：三层三个工具，ping / nc / curl 分开测。

2. **只看 mtr 某一跳的丢包**
   现象：误判运营商丢包。
   怎么避免：看后续跳是否延续。

3. **忽略监听地址**
   现象：本机 curl 正常，外部连不上。
   怎么避免：`ss -lntp` 看是 `0.0.0.0` 还是 `127.0.0.1`。

4. **防火墙只看有没有规则**
   现象：有 ACCEPT 但被前面的 DROP 抢先。
   怎么避免：看 `-v` 计数与规则顺序。

5. **不做两端抓包就下结论**
   现象：互相甩锅。
   怎么避免：两端同时抓，用 SYN 是否到达定论。

## 七、本章要点与练习

**要点**

- 五步链：地址 → 路由 → 端口 → 应用 → 证据，顺序固定；
- `ip route get` 直接告诉内核怎么发包；
- mtr 丢包要看是否延续，单跳丢包多为 ICMP 限速；
- 端口拒绝=没人听，端口超时=被丢；
- 两端抓包是最终裁决。

**练习**

1. 用 `netcheck.sh` 对一个真实站点跑一遍，标出每步结果。
2. 让 nginx 只监听 127.0.0.1，从另一台机器验证并解释现象。
3. 用 iptables REJECT 与 DROP 各造一次，比较 `nc` 的返回与耗时。
4. 用 mtr 找一个"中间跳丢包但后续正常"的例子并说明结论。
5. 两端同时抓包，证明 SYN 到达服务端，从而把问题定位到应用层。
