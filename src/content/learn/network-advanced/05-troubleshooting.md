---
title: 排障：不通的十种情形与对应证据（手把手）
module: 熟练篇
summary: 把最模糊的不通拆成十种具体情形，从物理链路到应用层逐层给出第一条能定论的证据与命令。每一条都在本机可复现，并有明确的"看到 X 就是 Y"判据。
minutes: 210
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：`ping`/`ss`/`ip`/`traceroute`/`dig`/`curl` 在 RHEL 系与 Debian 系都有，但**装包名不同**；CentOS 7 与 Rocky 9 的 `traceroute` 包名一致，`dig` 从 `bind-utils`（RHEL）/`dnsutils`（Debian）来。

| 系统 | 装诊断包 | 说明 |
| --- | --- | --- |
| Rocky 9/8 | `dnf install -y traceroute bind-utils curl` | 推荐 |
| CentOS 7 | `yum install -y traceroute bind-utils curl` | 已 EOL |
| Ubuntu | `apt install -y traceroute dnsutils curl iproute2` | 推荐 |
| Debian | `apt install -y traceroute dnsutils curl iproute2` | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 上述工具 | 取证 |
| root/sudo | 部分命令需要 |
| Python 3 | 造服务与故障 |

```bash
for c in ping ss ip traceroute dig curl nc; do printf "%-10s %s\n" $c "$(command -v $c || echo 缺)"; done
mkdir -p ~/cn-lab/net05 && cd ~/cn-lab/net05
# 预期：缺什么按上表装
```

## 一、先弄懂：把"不通"拆成十种

### 现象到层次的映射

| # | 情形 | 层次 | 第一条证据 |
| --- | --- | --- | --- |
| 1 | 网卡 down / 没配地址 | 链路 | `ip -br addr` |
| 2 | 同网段 ARP 不通 | 二层 | `ip neigh` |
| 3 | 网关不可达 | 三层 | `ip route`、`ping 网关` |
| 4 | 路由缺失 | 三层 | `ip route get` |
| 5 | 回程缺失 | 三层 | 对端 `ip route` |
| 6 | 防火墙 drop | 四层 | `nft`/`firewall-cmd`/`ufw` |
| 7 | 端口未监听 | 四层 | `ss -lntp` |
| 8 | 只监听 127.0.0.1 | 四层 | `ss -lntp` 的 Local Address |
| 9 | DNS 解析失败 | 应用前 | `dig` |
| 10 | 应用层拒绝（403/502/证书） | 应用 | `curl -v` |

### 排障铁律

```text
1 从下往上：链路 → 二 → 三 → 四 → 应用，不要跳
2 每层都要一条命令 + 一句结论
3 一次只改一处，改完立刻复测
4 不动生产配置做实验，先在 netns 复现
```

## 二、动手 A：造十个故障并按层取证据

### 第 1 步：情形 1 —— 网卡 down

```bash
sudo ip netns add p1
sudo ip link add pa type veth peer name pb
sudo ip link set pb netns p1
sudo ip netns exec p1 ip addr add 10.50.0.2/24 dev pb
sudo ip netns exec p1 ip link set pb up
ip -br addr show pa
# 预期：pa 是 DOWN，没有地址
```

**证据**：`ip -br addr` 里 `DOWN` 或没有 inet。
**处置**：`ip link set <dev> up` + 配地址。

### 第 2 步：情形 2 —— 同网段 ARP 不通

```bash
sudo ip addr add 10.50.0.1/24 dev pa 2>/dev/null; sudo ip link set pa up
sudo ip netns exec p1 ping -c 2 -W 1 10.50.0.1
ip neigh | grep 10.50.0
# 预期：能通则 neigh 有 REACHABLE；先删邻居再试可看到 INCOMPLETE 过程
sudo ip neigh del 10.50.0.2 dev pa 2>/dev/null || true
sudo timeout 3 ping -c 1 -W 1 10.50.0.2 >/dev/null 2>&1
ip neigh | grep 10.50.0
# 预期：短暂 INCOMPLETE 后变 REACHABLE
```

**证据**：`ip neigh` 显示 `INCOMPLETE` = ARP 没回。

### 第 3 步：情形 3/4 —— 网关与路由

```bash
sudo ip netns exec p1 ip route
sudo ip netns exec p1 ip route get 10.50.0.1
# 预期：直连路由存在，get 显示 dev pb src 10.50.0.2
sudo ip netns exec p1 ip route add default via 10.50.0.99 2>/dev/null || echo "网关不存在也能加，但不通"
sudo ip netns exec p1 ping -c 1 -W 1 10.50.0.99
# 预期：100% loss —— 网关地址没人
```

**证据**：`ip route get` 的输出（经过哪、源是谁）。**结论**：网关不存在则整条外网路断。

### 第 4 步：情形 5 —— 回程缺失

```bash
sudo ip route add 10.50.0.0/24 dev pa 2>/dev/null || true
sudo ip netns exec p1 ip route add 10.60.0.0/24 via 10.50.0.1
sudo ip netns exec p1 ping -c 2 -W 1 10.60.0.5
# 预期：loss（本机没有 10.60.0.0/24，也没有对应回程）
```

**证据**：本机 `ip route show` 里没有 10.60 网段。

### 第 5 步：情形 6 —— 防火墙 drop

```bash
python3 -m http.server 18090 --bind 127.0.0.1 >/dev/null 2>&1 &
sleep 1
sudo nft add table ip ptest 2>/dev/null || true
sudo nft 'add chain ip ptest out { type filter hook output priority 0; }' 2>/dev/null || true
sudo nft add rule ip ptest out tcp dport 18090 drop 2>/dev/null || true
curl -sS -m 2 http://127.0.0.1:18090/ -o /dev/null -w "code=%{http_code}\n" || echo "被 drop（超时）"
sudo nft delete table ip ptest 2>/dev/null || true
curl -sS -m 2 http://127.0.0.1:18090/ -o /dev/null -w "code=%{http_code}\n"
# 预期：先超时，删规则后 200
```

| drop vs reject | 表现 |
| --- | --- |
| drop | 超时（无响应） |
| reject | 立即 RST / ICMP 不可达 |

### 第 6 步：情形 7/8 —— 未监听 vs 只听本地

```bash
pkill -f "http.server 18090" 2>/dev/null
python3 -m http.server 18090 --bind 127.0.0.1 >/dev/null 2>&1 &
sleep 1
ss -lntp | grep 18090
curl -sS -m 2 http://127.0.0.1:18090/ -o /dev/null -w "127.0.0.1 访问 code=%{http_code}\n"
# 用本机非回环地址访问同一端口
IP=$(ip -4 -br addr show scope global | awk 'NR==1{split($3,a,"/");print a[1]}')
[ -n "$IP" ] && curl -sS -m 2 "http://$IP:18090/" -o /dev/null -w "$IP 访问 code=%{http_code}\n" || echo "无全局地址，跳过"
# 预期：127.0.0.1 通；全局地址被拒 —— ss 显示 127.0.0.1:18090
```

**证据**：`ss -lntp` 的 Local Address 列。

### 第 7 步：情形 9 —— DNS

```bash
dig +short example.com A 2>/dev/null | head -2 || nslookup example.com 2>/dev/null | head -3
cat /etc/resolv.conf | grep -v '^#'
# 预期：能解析则给出 A 记录；解析失败先看 resolv.conf
```

| 证据 | 结论 |
| --- | --- |
| `dig` 返回 NOERROR 但无答案 | 域名不存在/记录类型不对 |
| `dig` 超时 | DNS 服务器不可达 |
| `getent hosts x` 失败但 `ping IP` 通 | 纯 DNS 问题 |

### 第 8 步：情形 10 —— 应用层

```bash
curl -sS -m 3 -o /dev/null -w "code=%{http_code} time=%{time_total}\n" https://example.com/ 2>&1 | head -2
curl -sS -m 3 -v https://example.com/ 2>&1 | grep -E 'SSL|HTTP/|subject' | head -3
# 预期：能看到 TLS 握手与状态码；证书/协议问题在此暴露
```

## 三、动手 B：一条命令走完全流程

### 第 1 步：写一个分层自检脚本

```bash
cat > netcheck.sh <<'SH'
#!/usr/bin/env bash
# 用法: ./netcheck.sh <目标IP或域名> [端口]
T=${1:?需要目标}
P=${2:-}
echo "== 0 本机地址 =="; ip -br addr | grep -v '^lo'
echo "== 1 默认路由 =="; ip route | grep default || echo "无默认路由"
echo "== 2 到目标的路由 =="; ip route get "$T" 2>&1 | head -1
echo "== 3 邻居 =="; ip neigh | head -5
echo "== 4 ICMP =="; ping -c 2 -W 1 "$T" 2>&1 | tail -2
echo "== 5 路径 =="; traceroute -n -m 5 -w 1 "$T" 2>&1 | head -6 || echo "无 traceroute"
if [ -n "$P" ]; then
  echo "== 6 端口 =="; timeout 3 bash -c "echo > /dev/tcp/$T/$P" 2>/dev/null && echo "端口 $P 可连" || echo "端口 $P 不可连"
  echo "== 7 应用 =="; curl -sS -m 3 -o /dev/null -w "code=%{http_code}\n" "http://$T:$P/" 2>&1 | head -1
fi
SH
chmod +x netcheck.sh
./netcheck.sh 127.0.0.1 18090
# 预期：七段输出，一眼看出卡在哪层
```

| 段 | 卡住说明 |
| --- | --- |
| 1 无默认路由 | 出不了网 |
| 2 `Network is unreachable` | 路由缺失 |
| 3 邻居 INCOMPLETE | 二层 |
| 4 100% loss | 三层/防火墙 |
| 5 第一跳就超时 | 网关 |
| 6 端口不可连 | 服务/防火墙 |
| 7 code 非 200 | 应用 |

### 第 2 步：用脚本诊断一个"坏"目标

```bash
./netcheck.sh 10.255.255.1 80
# 预期：4 段 loss、5 段超时、6 段不可连 —— 典型的"目标不存在"
```

### 第 3 步：把结论写成可交接的记录

```bash
cat > conclusion.md <<'MD'
# 排障记录
- 现象：内网某机器访问 10.60.0.5:80 超时
- 分层结论：
  1 地址 正常
  2 路由 get 10.60.0.5 → 走默认网关 10.50.0.99（该网关不存在）
  3 邻居 正常
  4 ICMP 100% loss
- 定位：默认网关配置错误
- 处置：改为 10.50.0.1，复测通过
- 复发预防：网关地址纳入监控
MD
cat conclusion.md
# 预期：含现象/分层/定位/处置/预防
```

## 四、动手 C：五个高频真实场景

### 第 1 步：能 ping 通但端口不通

| 可能 | 验证 |
| --- | --- |
| 服务没起 | `ss -lntp` |
| 只听 127.0.0.1 | Local Address |
| 防火墙 drop | nft/firewalld/ufw |
| 中间安全组 | 控制台 |

### 第 2 步：本机通、别人不通

```bash
ss -lntp | grep 18090
# 若显示 127.0.0.1:18090 → 改监听地址即可，这是最常见原因
```

### 第 3 步：偶发超时

| 证据 | 结论 |
| --- | --- |
| retrans 多 | 丢包 |
| RTT 抖动 | 链路拥塞 |
| 连接数暴涨 | 端口耗尽/文件句柄 |

```bash
ss -s | head -5
cat /proc/sys/net/ipv4/ip_local_port_range
# 预期：看 TIME_WAIT 数量与可用端口范围
```

### 第 4 步：改了配置更不通

```text
铁律：一次只改一处；改前备份；改后立即复测并记录
回滚优先于继续猜
```

### 第 5 步：清理实验

```bash
pkill -f "http.server 18090" 2>/dev/null
sudo ip link del pa 2>/dev/null; sudo ip netns del p1 2>/dev/null
sudo ip addr del 10.50.0.1/24 dev pa 2>/dev/null || true
echo cleaned
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 完全无响应 | 网卡 down/路由缺失 | `ip -br addr` |
| 同网段 ping 不通 | 二层/VLAN | `ip neigh` |
| 能 ping 网关不能出网 | 默认路由/NAT | `ip route` |
| 端口超时 | drop 策略 | 防火墙规则 |
| 端口立即拒 | 未监听/reject | `ss -lntp` |
| 域名不通 IP 通 | DNS | `dig`、resolv.conf |
| 403/502 | 应用层 | `curl -v`、应用日志 |

## 六、五个坑

1. **一上来就重启服务**
   现象：掩盖证据。
   怎么避免：先取证再动。

2. **只测 ping 就下结论**
   现象：ICMP 通但 TCP 不通很常见。
   怎么避免：测到端口层。

3. **同时改多处**
   现象：不知道哪步生效。
   怎么避免：一次一处。

4. **忽略 DNS**
   现象：`curl 域名` 失败但 IP 正常。
   怎么避免：`getent hosts`。

5. **不留记录**
   现象：同样问题反复出现。
   怎么避免：写结论模板。

## 七、本章要点与练习

**要点**

- 十种情形覆盖 90% 的"不通"；
- 自下而上，每层一条命令一句结论；
- `ip route get` + `ip neigh` + `ss -lntp` 是三把钥匙；
- drop 超时、reject 立即拒，行为可区分；
- 结论要能交接，含复发预防。

**练习**

1. 用 `netcheck.sh` 诊断一个可达与一个不可达目标，对比七段输出。
2. 造"只听 127.0.0.1"的场景并说明怎么改。
3. 造"drop"和"reject"两种策略，用 curl 区分。
4. 给一次真实故障写完整 `conclusion.md`。
5. 说出你能 ping 通但端口不通的四种原因。
