---
title: 第 7 章 · 出口与 NAT：私网怎么上网（手把手）
module: 熟练篇
summary: 从"内网机器 ping 不通外网"讲起，把路由、默认网关、SNAT/MASQUERADE、DNAT 端口映射逐个亲手配一遍，再用 conntrack 看清会话，最后定位四类出口故障。
minutes: 105
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum` + `iptables`（`firewalld` 可选），CentOS 8+/Rocky/Alma 用 `dnf` + `nftables`（`firewall-cmd` 默认后端为 nftables），Ubuntu/Debian 用 `apt` + `ufw`（底层 `iptables-nft`）。**本章用 iptables 语法演示，因为三种发行版都兼容；用 firewalld/ufw 的等价命令会单独给出。** 完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| 机器 | **2 台**（网关机 + 内网机） | 网关机双网卡最佳 |
| 网卡 | 网关机有内网 + 外网 | 内网机只有内网 |
| 工具 | `iptables`、`ip`、`sysctl` | 都在系统自带或包管理器 |
| 权限 | root | 改路由与 NAT |

```bash
# 网关机
ip -br a
# 预期：两块网卡，如 ens33 192.168.56.1/24、ens34 10.0.0.2/24

sysctl net.ipv4.ip_forward
# 预期：net.ipv4.ip_forward = 0（默认关闭，本章要打开）
```

```bash
# 装 iptables（Rocky 9 默认用 nft，但 iptables 命令通过 iptables-nft 兼容）
sudo dnf install -y iptables iptables-services 2>/dev/null || sudo apt install -y iptables
iptables -V
# 预期：iptables v1.8.x (nf_tables) 或 (legacy)
```

## 一、先弄懂：三条链路各管什么

```
内网机 192.168.56.10
   │ 1. 路由：目标不在本网段 → 交给默认网关
   ▼
网关机 192.168.56.1 / 10.0.0.2
   │ 2. SNAT：把源 IP 换成 10.0.0.2（出去）
   │ 3. conntrack 记住映射，回来时反向还原
   ▼
外网
```

| 概念 | 作用 | 典型命令 |
| --- | --- | --- |
| 路由 | 决定"往哪发" | `ip route` |
| SNAT / MASQUERADE | 改源地址，让回包能找到路 | `iptables -t nat -A POSTROUTING` |
| DNAT | 改目的地址，把外部请求转进内网 | `iptables -t nat -A PREROUTING` |
| ip_forward | 允许本机转发（不开就只是端点不是路由器） | `sysctl -w net.ipv4.ip_forward=1` |

### MASQUERADE 与 SNAT 的区别

| 写法 | 适用 |
| --- | --- |
| `-j MASQUERADE` | 出口 IP 动态（DHCP/PPPoE），自动取网卡地址 |
| `-j SNAT --to-source 10.0.0.2` | 出口 IP 固定，性能更好 |

**家宽/动态 IP 用 MASQUERADE，机房固定 IP 用 SNAT。**

### 为什么"能 ping 通网关，但上不了网"

三个必要条件缺一不可：

1. 内网机有**默认路由**指向网关；
2. 网关开了 **ip_forward**；
3. 网关做了 **SNAT**。

缺第 1 条 → 包根本不发；缺第 2 条 → 网关收到就丢；缺第 3 条 → 包到了外网但回不来（私网地址不可路由）。

## 二、动手 A：把内网机送上网

### 第 1 步：内网机配 IP 与默认路由

```bash
# 内网机
sudo ip addr add 192.168.56.10/24 dev ens33
sudo ip link set ens33 up
sudo ip route add default via 192.168.56.1
ip route
# 预期：default via 192.168.56.1 dev ens33
```

**永久生效**按发行版：Rocky 用 `nmcli con mod ... ipv4.gateway`，Ubuntu 用 netplan。

### 第 2 步：网关机开转发

```bash
# 网关机
sudo sysctl -w net.ipv4.ip_forward=1
sysctl net.ipv4.ip_forward
# 预期：= 1
```

永久：

```bash
echo 'net.ipv4.ip_forward = 1' | sudo tee /etc/sysctl.d/99-forward.conf
sudo sysctl --system
```

### 第 3 步：加 SNAT

```bash
# 网关机（出口网卡 ens34）
sudo iptables -t nat -A POSTROUTING -o ens34 -j MASQUERADE
sudo iptables -t nat -L POSTROUTING -n -v
# 预期：MASQUERADE all -- 0.0.0.0/0 0.0.0.0/0
```

### 第 4 步：验证

```bash
# 内网机
ping -c2 192.168.56.1
# 预期：通（网关可达）

ping -c2 223.5.5.5
# 预期：通（NAT 生效）

curl -sS -o /dev/null -w '%{http_code}\n' --max-time 5 http://example.com
# 预期：200（域名能解析 + 能出网）
```

**`ping 223.5.5.5` 通但域名不通** → 是 DNS 问题（第 4 章），不是 NAT。

### 第 5 步：看清会话

```bash
# 网关机
sudo conntrack -L 2>/dev/null | head -5 || sudo cat /proc/net/nf_conntrack | head -5
# 预期：能看到 192.168.56.10 → 10.0.0.2 的映射条目
```

**conntrack 是 NAT 的记忆**：没有它，回包不知道还原给谁。表满了（`nf_conntrack: table full`）会导致新连接失败。

```bash
sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max
# 预期：count 远小于 max
```

## 三、动手 B：把外部请求转进内网（DNAT）

### 第 1 步：内网起个 Web

```bash
# 内网机
sudo dnf install -y nginx 2>/dev/null || sudo apt install -y nginx
sudo systemctl enable --now nginx
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1/
# 预期：200
```

### 第 2 步：网关做端口映射

```bash
# 网关机：访问网关 8080 → 内网机 80
sudo iptables -t nat -A PREROUTING -i ens33 -p tcp --dport 8080 -j DNAT --to-destination 192.168.56.10:80
sudo iptables -A FORWARD -p tcp -d 192.168.56.10 --dport 80 -j ACCEPT

sudo iptables -t nat -L PREROUTING -n -v | head -5
# 预期：DNAT tcp dpt:8080 to:192.168.56.10:80
```

### 第 3 步：从外网侧验证

```bash
# 在另一台外网机器（或网关的另一网段）
curl -sS -o /dev/null -w '%{http_code}\n' http://10.0.0.2:8080/
# 预期：200
```

**从网关本机访问 10.0.0.2:8080 常常不通**：本机流量走 OUTPUT 链，不经过 PREROUTING。要测就从第三方机器测，或额外加 OUTPUT 规则。

### 第 4 步：只允许特定来源

```bash
sudo iptables -t nat -I PREROUTING 1 -i ens34 -p tcp --dport 8080 \
  -s 10.0.0.0/24 -j DNAT --to-destination 192.168.56.10:80
# 预期：只有 10.0.0.0/24 能访问
```

### 第 5 步：看 NAT 表的具体命中次数

```bash
sudo iptables -t nat -L -n -v
# 预期：每条规则的 pkts/bytes 计数随访问增长 —— 用来确认"规则到底有没有被匹配"
```

**计数为 0 是最有价值的信号**：说明规则没命中（网卡、端口、方向写错）。

## 四、动手 C：保存规则与四类故障定位

### 第 1 步：规则持久化

```bash
# Rocky/Alma
sudo iptables-save | sudo tee /etc/sysconfig/iptables >/dev/null
sudo systemctl enable --now iptables

# Ubuntu/Debian
sudo apt install -y iptables-persistent
sudo netfilter-persistent save
```

**不保存，重启后全丢**——这是"昨天还能上网，今天不行"的常见原因。

### 第 2 步：用 firewalld / ufw 的等价写法

```bash
# Rocky/Alma（firewalld）
sudo firewall-cmd --permanent --add-masquerade
sudo firewall-cmd --permanent --add-forward-port=port=8080:proto=tcp:toport=80:toaddr=192.168.56.10
sudo firewall-cmd --reload

# Ubuntu（ufw，只做转发与 NAT 需改 /etc/default/ufw 的 DEFAULT_FORWARD_POLICY="ACCEPT"）
sudo ufw default allow routed
sudo ufw route allow proto tcp from any to 192.168.56.10 port 80
```

### 第 3 步：四类出口故障按顺序排

**① 内网机没有默认路由**

```bash
ip route get 223.5.5.5
# 预期：via 192.168.56.1 dev ens33（有 via 才对）
```

**② 网关没开转发**

```bash
sysctl net.ipv4.ip_forward
# 预期：1；为 0 时包到网关就被丢
```

**③ 网关没做 SNAT**

```bash
sudo iptables -t nat -L POSTROUTING -n -v
# 没有 MASQUERADE/SNAT 规则，或计数一直是 0
```

**④ FORWARD 链被默认拒绝**

```bash
sudo iptables -L FORWARD -n -v --line-numbers | head -5
# 预期：policy 为 DROP 时必须显式放行转发
sudo iptables -P FORWARD DROP
sudo iptables -A FORWARD -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
sudo iptables -A FORWARD -i ens33 -o ens34 -j ACCEPT
```

**最后两条是"只放行内网出、回包自动允许"的标准写法**，少了 `RELATED,ESTABLISHED` 会导致"能出去、回不来"。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| ping 网关不通 | 同网段/网卡/防火墙 | `ip route`、`ip -br a` |
| ping 网关通、外网不通 | 没开 ip_forward 或没 SNAT | `sysctl`、`iptables -t nat -L` |
| IP 能通、域名不通 | DNS | `/etc/resolv.conf` |
| 出去能通、回包不来 | FORWARD 缺 ESTABLISHED | `iptables -L FORWARD -v` |
| 端口映射不生效 | 从网关本机测 / 网卡写错 | 换第三方机器测、看计数 |
| 重启后失效 | 规则没持久化 | `iptables-save` |
| `nf_conntrack: table full` | 会话表满 | `nf_conntrack_count/max` |
| 映射后访问慢 | 非对称路由 | `ip route get`、看回程 |

## 六、五个坑

1. **只开转发不做 NAT**
   现象：包出去了，回包找不到私网地址。
   怎么避免：`MASQUERADE` 与 `ip_forward` 成对出现。

2. **FORWARD 只写一条出向规则**
   现象：能出去不能回来。
   怎么避免：加 `-m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT`。

3. **在网关本机测端口映射**
   现象：明明配了却访问不通。
   怎么避免：本机流量不走 PREROUTING，换机器测。

4. **规则不持久化**
   现象：重启即失效。
   怎么避免：`iptables-save` / `netfilter-persistent save`。

5. **忽略 conntrack 上限**
   现象：高并发时新连接随机失败。
   怎么避免：调 `nf_conntrack_max`，并监控用量。

## 七、本章要点与练习

**要点**

- 上网三件事：默认路由、ip_forward、SNAT，缺一不可；
- MASQUERADE 用于动态出口，SNAT 用于固定出口；
- DNAT 做端口映射，注意本机测试的陷阱；
- FORWARD 必须放行 ESTABLISHED/RELATED 才能双向通；
- 规则必须持久化，conntrack 表要监控。

**练习**

1. 搭两机环境，让内网机通过网关访问外网，逐条验证三个条件。
2. 关掉 ip_forward，观察内网机 ping 外网的现象并解释。
3. 用 `iptables -L -v` 的计数确认 MASQUERADE 确实命中。
4. 做一次 8080→80 的端口映射，从第三方机器验证，并限制来源网段。
5. 用 `conntrack -L` 观察一条 HTTP 会话的映射项，解释它何时消失。
