---
title: 边界：NAT、防火墙与"为什么外面访问不到"（手把手）
module: 入门篇
summary: NAT 分出去的 SNAT 与进来的 DNAT 两个方向，防火墙按默认拒绝加白名单，本章给出端口映射后的逐层排查顺序。用 netns + nftables/iptables 在本机完整复现"做了端口映射还是访问不到"。
minutes: 190
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 不需要云主机**：防火墙在 RHEL 系是 firewalld，在 Ubuntu/Debian 是 ufw；底层都是 nftables（新）或 iptables（旧）。本章三条路线都给，你按自己的系统挑一条即可。

| 系统 | 默认防火墙 | 底层 | 装包 |
| --- | --- | --- | --- |
| Rocky 9 / CentOS 8+ | firewalld | nftables | `dnf install -y firewalld` |
| CentOS 7 | firewalld | iptables | `yum install -y firewalld`（已 EOL） |
| Ubuntu 20+ | ufw | nftables | `apt install -y ufw` |
| Debian 11+ | 无（裸 nftables） | nftables | `apt install -y nftables` |

> **EOL 提醒**：CentOS 7 的 `iptables-services` 与 `firewalld` 都在停更状态；新环境请用 nftables/firewalld。Ubuntu 的 `ufw` 只是 nftables 的前端，规则最终落在 `nft list ruleset`。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| root/sudo | 改 NAT/防火墙 |
| netns | 造"内网 + 网关 + 外网" |
| curl 或 nc | 验证端口 |

```bash
which nft iptables firewall-cmd ufw 2>/dev/null; sudo nft list ruleset 2>/dev/null | head -5
# 预期：至少有一个防火墙工具可用；nft 能读规则
```

> ⚠️ **不要在远程 SSH 的机器上直接 `ufw default deny` 或 `firewall-cmd --set-default-zone=drop`**，会把自己关在门外。本机实验请用 netns；如果必须在真机试，先 `ufw allow 22` / `firewall-cmd --add-service=ssh`。

## 一、先弄懂：两个方向与三个默认

### 出方向 SNAT / 入方向 DNAT

| 方向 | 名字 | 做什么 | 典型 |
| --- | --- | --- | --- |
| 内 → 外 | SNAT / MASQUERADE | 改源地址为出口公网 IP | 家里上网 |
| 外 → 内 | DNAT / 端口映射 | 改目的地址为内网 IP:端口 | 对外发布服务 |

```text
访问不到，先分清是哪个方向的问题：
  内网机器上不了网  → 查 SNAT（出方向）
  外面访问不了服务  → 查 DNAT + 防火墙放行（入方向）
两者互不影响，别混着查
```

### 三个默认策略

| 策略 | 含义 | 风险 |
| --- | --- | --- |
| 默认拒绝入 | 只放行白名单 | 安全（推荐） |
| 默认允许入 | 全放行再逐条禁 | 危险 |
| 默认拒绝出 | 出方向白名单 | 极严，运维成本高 |

### 常见"访问不到"的六层原因

```text
1 服务没起 / 只听 127.0.0.1
2 本机防火墙没放行
3 DNAT 没配或配错端口
4 网关没开 ip_forward
5 上游安全组/云防火墙没放行
6 应用层（反代/白名单/鉴权）拒绝
排查必须自下而上，每层都要有证据
```

## 二、动手 A：起一个"外网"和"内网"

### 第 1 步：造两个网段 + 一个网关

```bash
sudo ip netns add gw; sudo ip netns add inside; sudo ip netns add outside
# inside <-> gw
sudo ip link add i0 type veth peer name gw-i
sudo ip link set i0 netns inside; sudo ip link set gw-i netns gw
# outside <-> gw
sudo ip link add o0 type veth peer name gw-o
sudo ip link set o0 netns outside; sudo ip link set gw-o netns gw

sudo ip netns exec inside ip addr add 172.16.0.10/24 dev i0
sudo ip netns exec gw ip addr add 172.16.0.1/24 dev gw-i
sudo ip netns exec gw ip addr add 203.0.113.1/24 dev gw-o
sudo ip netns exec outside ip addr add 203.0.113.9/24 dev o0
for ns in gw inside outside; do sudo ip netns exec $ns ip link set lo up; done
for p in "inside i0" "gw gw-i" "gw gw-o" "outside o0"; do set -- $p; sudo ip netns exec $1 ip link set $2 up; done
sudo ip netns exec gw sysctl -w net.ipv4.ip_forward=1
# 预期：ip_forward = 1
```

### 第 2 步：先验证"不加 NAT，内网出不去"

```bash
sudo ip netns exec outside python3 -m http.server 8080 --bind 0.0.0.0 >/dev/null 2>&1 &
sleep 1
sudo ip netns exec inside ip route add default via 172.16.0.1
sudo ip netns exec inside curl -sS -m 3 http://203.0.113.9:8080/ -o /dev/null -w "code=%{http_code}\n"
# 预期：失败（outside 没有回 172.16.0.0/24 的路由，包回不来）
```

### 第 3 步：加 SNAT 让内网能出去

```bash
sudo ip netns exec gw nft add table ip nat 2>/dev/null || true
sudo ip netns exec gw nft 'add chain ip nat postrouting { type nat hook postrouting priority 100; }' 2>/dev/null || true
sudo ip netns exec gw nft add rule ip nat postrouting oifname "gw-o" masquerade 2>/dev/null || \
sudo ip netns exec gw iptables -t nat -A POSTROUTING -o gw-o -j MASQUERADE
sudo ip netns exec gw nft list ruleset 2>/dev/null | grep -A2 nat || sudo ip netns exec gw iptables -t nat -L POSTROUTING -n
# 预期：postrouting 链有 masquerade（或 MASQUERADE）
sudo ip netns exec inside curl -sS -m 3 http://203.0.113.9:8080/ -o /dev/null -w "code=%{http_code}\n"
# 预期：code=200，SNAT 生效
```

| 关键 | 说明 |
| --- | --- |
| `hook postrouting` | 出方向改源地址 |
| `oifname "gw-o"` | 只对出口网卡生效，避免改内网互访 |
| `masquerade` | 自动取出口地址（动态 IP 友好） |

## 三、动手 B：端口映射（DNAT）

### 第 1 步：内网起服务，从外网访问私网地址

```bash
sudo ip netns exec inside python3 -m http.server 80 --bind 0.0.0.0 >/dev/null 2>&1 &
sleep 1
sudo ip netns exec outside curl -sS -m 3 http://172.16.0.10:80/ -o /dev/null -w "code=%{http_code}\n"
# 预期：失败（outside 不知道 172.16.0.0/24 怎么走）
```

### 第 2 步：加 DNAT 把 203.0.113.1:8081 映射到内网 80

```bash
sudo ip netns exec gw nft 'add chain ip nat prerouting { type nat hook prerouting priority -100; }' 2>/dev/null || true
sudo ip netns exec gw nft add rule ip nat prerouting iifname "gw-o" tcp dport 8081 dnat to 172.16.0.10:80 2>/dev/null || \
sudo ip netns exec gw iptables -t nat -A PREROUTING -i gw-o -p tcp --dport 8081 -j DNAT --to-destination 172.16.0.10:80
sudo ip netns exec outside curl -sS -m 3 http://203.0.113.1:8081/ -o /dev/null -w "code=%{http_code}\n"
# 预期：仍然失败 —— 因为 DNAT 后回程需要 SNAT（发夹/回程问题）
```

### 第 3 步：为什么还失败（关键理解）

```text
outside → 203.0.113.1:8081 --DNAT--> 172.16.0.10:80
inside 收到请求，源是 203.0.113.9
inside 回包：目的 203.0.113.9 → 走默认路由到 gw
gw 转发给 outside... 但源地址是 172.16.0.10
outside 认为"我没连过 172.16.0.10"，直接丢 → 看起来"服务不可达"
```

### 第 4 步：补 SNAT（masquerade 已覆盖，检查是否生效）

```bash
sudo ip netns exec gw nft list ruleset 2>/dev/null | grep -c masquerade
sudo ip netns exec outside curl -sS -m 3 http://203.0.113.1:8081/ -o /dev/null -w "code=%{http_code}\n"
# 预期：code=200（步骤 A 的 masquerade 已让回程源地址变成 203.0.113.1）
```

> 这就是"端口映射必须配 SNAT"的真实原因。很多云厂商的安全组/NAT 网关已经内置这一步，自己搭网关时最容易漏。

### 第 5 步：验证"只听 127.0.0.1"的坑

```bash
sudo ip netns exec inside pkill -f "http.server 80" 2>/dev/null
sudo ip netns exec inside python3 -m http.server 80 --bind 127.0.0.1 >/dev/null 2>&1 &
sleep 1
sudo ip netns exec inside ss -lntp | grep ':80'
sudo ip netns exec outside curl -sS -m 3 http://203.0.113.1:8081/ -o /dev/null -w "code=%{http_code}\n" || echo "连接被拒绝"
# 预期：ss 显示 127.0.0.1:80；外网连接被拒 —— NAT 再好也进不来
```

## 四、动手 C：防火墙放行与逐层排查

### 第 1 步：nftables 版（Rocky 9 / Debian / Ubuntu 底层）

```bash
sudo ip netns exec gw nft 'add chain ip filter input { type filter hook input priority 0; policy drop; }' 2>/dev/null || true
sudo ip netns exec gw nft add rule ip filter input ct state established,related accept 2>/dev/null || true
sudo ip netns exec outside curl -sS -m 3 http://203.0.113.1:8081/ -o /dev/null -w "code=%{http_code}\n" || echo "被 drop"
# 预期：被 drop（input 默认拒绝，DNAT 后的转发需 forward 链）
sudo ip netns exec gw nft 'add chain ip filter forward { type filter hook forward priority 0; policy accept; }' 2>/dev/null || true
sudo ip netns exec outside curl -sS -m 3 http://203.0.113.1:8081/ -o /dev/null -w "code=%{http_code}\n"
# 预期：恢复 200（forward 放行）
```

### 第 2 步：firewalld 版（RHEL/CentOS/Rocky）

```bash
# 语法说明（在 netns 里跑 firewalld 较麻烦，这里给真机等价命令，勿直接在生产执行）
cat <<'EOF'
# 放行 22（先！）
firewall-cmd --permanent --add-service=ssh
# 端口映射
firewall-cmd --permanent --add-forward-port=port=8081:proto=tcp:toport=80:toaddr=172.16.0.10
# 放行该端口
firewall-cmd --permanent --add-port=8081/tcp
firewall-cmd --reload
firewall-cmd --list-all
EOF
# 预期：看懂三条命令的对应关系
```

### 第 3 步：ufw 版（Ubuntu/Debian）

```bash
cat <<'EOF'
ufw allow 22/tcp                 # 先保住 SSH
ufw allow 8081/tcp
# ufw 不做 DNAT，端口映射要写在 /etc/ufw/before.rules 的 *nat 段，或用 nft 单独配
ufw status verbose
EOF
# 预期：知道 ufw 只管过滤，不管端口映射
```

| 系统 | 端口映射放哪 | 过滤放哪 |
| --- | --- | --- |
| firewalld | `--add-forward-port` | `--add-port` / `--add-service` |
| ufw | `/etc/ufw/before.rules` 的 `*nat` | `ufw allow` |
| 裸 nftables | `chain prerouting` dnat | `chain input/forward` |
| 云厂商 | NAT 网关/端口转发 | 安全组 |

### 第 4 步：六层排查清单（照着做）

```bash
cat > reach_check.md <<'MD'
# "外面访问不到"排查顺序（每步要证据）
1 服务端监听：ss -lntp | grep :80        → 是 0.0.0.0 还是 127.0.0.1？
2 本机防火墙：nft list ruleset / firewall-cmd --list-all / ufw status
3 转发开启：sysctl net.ipv4.ip_forward   → 必须是 1
4 NAT 规则：nft list ruleset 的 nat 表 / iptables -t nat -L -n
5 上游网络：安全组、云防火墙、运营商封端口（80/443 常见）
6 应用层：反代配置、Host 头、鉴权、WAF
MD
cat reach_check.md
# 预期：六层顺序明确
```

### 第 5 步：用 curl 分层取证

```bash
# 从网关本机先试（排除应用层）
sudo ip netns exec gw timeout 2 bash -c 'echo > /dev/tcp/172.16.0.10/80' && echo "网关→内网:80 OK"
# 从外网试映射端口
sudo ip netns exec outside curl -sS -m 3 -o /dev/null -w "外部→映射: code=%{http_code}\n" http://203.0.113.1:8081/
# 预期：两条都 OK，说明问题不在网络层
```

### 第 6 步：清理

```bash
sudo pkill -f "http.server" 2>/dev/null
for ns in gw inside outside; do sudo ip netns del $ns 2>/dev/null; done
echo cleaned
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 内网不能上网 | 缺 SNAT 或 ip_forward=0 | nat 表 + sysctl |
| 映射端口外部连不上 | 缺 SNAT 回程 / 防火墙 drop | `nft list ruleset` |
| 本机能访问、外部不能 | 只听 127.0.0.1 | `ss -lntp` |
| 映射后访问到错误服务 | DNAT 端口/地址写错 | nat 表规则 |
| 内部用公网 IP 访问自己失败 | 发夹 NAT 未配 | hairpin 规则 |
| 换了云厂商就不通 | 安全组未放行 | 控制台安全组 |

## 六、五个坑

1. **只配 DNAT 不配 SNAT**
   现象：映射了还是不通。
   怎么避免：记住回程。

2. **服务只听 127.0.0.1**
   现象：本机 curl 通，外面不通。
   怎么避免：`--bind 0.0.0.0` 或改配置。

3. **先 `default deny` 再放行 SSH**
   现象：把自己关在门外。
   怎么避免：先放 22。

4. **以为 ufw 能做端口映射**
   现象：`ufw allow` 后仍不通。
   怎么避免：映射写 `before.rules` 的 nat 段。

5. **忘了 ip_forward**
   现象：网关转发全废。
   怎么避免：写进 sysctl 持久化。

## 七、本章要点与练习

**要点**

- SNAT 管出、DNAT 管入，两者配合才通；
- 端口映射后必须能让回程源地址正确（SNAT/发夹）；
- 防火墙默认拒绝 + 白名单，先保住管理通道；
- 排查自下而上六层，每层都要有证据；
- 不同发行版命令不同，但底层都是 nftables。

**练习**

1. 用 netns 复现"内网不能上网 → 加 SNAT 后能上"。
2. 复现"只配 DNAT 不通 → 补 SNAT 通"的完整过程。
3. 把 `reach_check.md` 六层逐条在你的环境验证一遍。
4. 在 firewalld 与 ufw 上分别写出等价的"放行 8081 并映射到内网 80"。
5. 解释发夹 NAT（内网用公网 IP 访问自己）为什么要额外规则。
