---
title: 第 35 章 · 防火墙配置：firewalld、ufw、nftables 三套等价做法（手把手，一台机器全验证）
module: 进阶篇
summary: 讲清"默认拒绝 + 按需放行"的规则结构与区域概念，再用 network namespace 造一个外部客户端，把同一件事（放行 8080、只允许某网段、拒绝某 IP）在 firewalld、ufw、nftables 上各做一遍，并用 curl 前后对比验证。
minutes: 95
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker、不需要第二台机器**：用 `ip netns` 造一个"外部客户端"从 10.77.0.2 访问本机 10.77.0.1，防火墙规则对它的效果和真实外部客户机一样。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky/Alma/CentOS 8+） | `sudo dnf install -y firewalld nftables` | 推荐（RHEL 系默认 firewalld） |
| yum（CentOS 7） | `sudo yum install -y firewalld` | 已 EOL，源要换 vault |
| apt（Ubuntu/Debian） | `sudo apt update && sudo apt install -y ufw nftables` | 推荐（Ubuntu 默认 ufw） |
| 只用 nft | `sudo dnf install -y nftables` / `apt install -y nftables` | 想统一一套语法 |

### 四发行版差异

| 项目 | CentOS 7 | Rocky 9 / CentOS 8+ | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 默认前端 | firewalld | firewalld | ufw（默认 inactive） | 无（nftables） |
| 服务名 | `firewalld` | `firewalld` | `ufw` | `nftables` |
| 区域概念 | 有 zone | 有 zone | 无 | 无 |
| 底层 | iptables | nftables | nftables | nftables |
| 生效方式 | `--reload` | `--reload` | 立即生效 | `nft -f` 立即 |
| 常见坑 | 版本老，rich rule 语法少 | 正常 | 默认没启用 | 无默认规则 |

> **EOL 坑**：CentOS 7 的 firewalld 是 0.6，`--add-rich-rule` 的部分语法（如 `family=`）不支持，写复杂规则前先 `firewall-cmd --version`。Ubuntu 的 `ufw` 默认是 `inactive`，`ufw allow` 之后**必须** `ufw enable` 才生效，很多人以为加了规则就完事。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一台 Linux | 能 `sudo`、能建 netns |
| Python 3 | 起一个测试服务 |
| 一个空闲端口 | 本章用 8080 |

```bash
systemctl is-active firewalld 2>/dev/null; sudo ufw status 2>/dev/null | head -2; sudo nft list ruleset 2>/dev/null | head -3
# 预期：看到你机器当前用的是哪套（三选一，可能只有一条有输出）
```

## 一、先弄懂：防火墙是"按顺序匹配，命中即停"

### 一条规则的组成

```text
方向（进/出/转发）+ 源 + 目的 + 协议端口 + 动作（accept/drop/reject）+ 优先级
```

| 动作 | 效果 | 客户端看到什么 |
| --- | --- | --- |
| `accept` | 放行 | 正常 |
| `drop` | 静默丢弃 | 连接超时（等很久） |
| `reject` | 明确拒绝 | 立即 connection refused |

> 排障时这个区别很实用：**timeout 多半是被 drop，refused 可能是 reject 或服务没起**。

### 默认策略决定安全底线

| 策略 | 含义 | 建议 |
| --- | --- | --- |
| 默认拒绝入站 | 只放行明确允许的 | ✅ 生产必选 |
| 默认允许入站 | 黑名单模式 | ❌ 容易漏 |

### firewalld 的 zone 是什么

```text
一张网卡属于一个 zone，zone 里定义"允许什么"
默认 public：放行 ssh、dhcp 等少量服务
内网网卡可以放到 trusted：全放行（谨慎）
```

## 二、动手 A：先造一个"外部客户端"和服务

### 第 1 步：起一个监听 8080 的服务

```bash
mkdir -p ~/fw-lab && cd ~/fw-lab
nohup python3 -m http.server 8080 --bind 0.0.0.0 >/tmp/fw8080.log 2>&1 &
sleep 1
ss -lntp | grep 8080
# 预期：LISTEN 0 ... 0.0.0.0:8080
```

### 第 2 步：造一个 netns 当外部客户端

```bash
sudo ip netns add tester
sudo ip link add vfw type veth peer name vtest
sudo ip link set vtest netns tester
sudo ip addr add 10.77.0.1/24 dev vfw
sudo ip link set vfw up
sudo ip netns exec tester ip addr add 10.77.0.2/24 dev vtest
sudo ip netns exec tester ip link set vtest up
sudo ip netns exec tester ip link set lo up
sudo ip netns exec tester curl -s -m 3 -o /dev/null -w '%{http_code}\n' http://10.77.0.1:8080/
# 预期：200（此时还没加规则，通）
```

| 结果 | 含义 |
| --- | --- |
| `200` | 通 |
| `curl: (7) Failed to connect` | 被 reject 或没监听 |
| `curl: (28) timed out` | 被 drop |

## 三、动手 B：同一件事，三套防火墙各做一遍

> 下面三组按你机器上装的那套挑一组做，做完用同一条 `curl` 验证。

### 第 1 步（firewalld）：放行 8080，再限制来源

```bash
sudo systemctl enable --now firewalld
sudo firewall-cmd --permanent --add-port=8080/tcp
sudo firewall-cmd --reload
sudo ip netns exec tester curl -s -m 3 -o /dev/null -w 'after-open=%{http_code}\n' http://10.77.0.1:8080/
# 预期：after-open=200

# 只允许 10.77.0.0/24，其余拒绝（rich rule 优先级更高）
sudo firewall-cmd --permanent --add-rich-rule='rule family="ipv4" source address="10.77.0.0/24" port port="8080" protocol="tcp" accept'
sudo firewall-cmd --permanent --remove-port=8080/tcp
sudo firewall-cmd --reload
sudo firewall-cmd --list-all
# 预期：ports 为空，rich rules 里有一条 accept 10.77.0.0/24
```

### 第 2 步（ufw）：同样两件事

```bash
sudo ufw --force reset
sudo ufw default deny incoming
sudo ufw allow 22/tcp
sudo ufw allow from 10.77.0.0/24 to any port 8080 proto tcp
sudo ufw --force enable
sudo ufw status numbered
sudo ip netns exec tester curl -s -m 3 -o /dev/null -w 'ufw=%{http_code}\n' http://10.77.0.1:8080/
# 预期：ufw=200；status 里能看到 8080 只对 10.77.0.0/24 开放
```

> `ufw --force reset` 会清空已有规则，**只在实验机用**；生产机先 `ufw status` 备份。

### 第 3 步（nftables）：用一张表写清楚

```bash
sudo nft add table inet filt
sudo nft 'add chain inet filt input { type filter hook input priority 0; policy drop; }'
sudo nft add rule inet filt input ct state established,related accept
sudo nft add rule inet filt input iif lo accept
sudo nft add rule inet filt input ip saddr 10.77.0.0/24 tcp dport 8080 accept
sudo nft add rule inet filt input tcp dport 22 accept
sudo nft list chain inet filt input
sudo ip netns exec tester curl -s -m 3 -o /dev/null -w 'nft=%{http_code}\n' http://10.77.0.1:8080/
# 预期：nft=200；链里能看到 established、lo、10.77.0.0/24 三条
```

| 三套对照 | firewalld | ufw | nftables |
| --- | --- | --- | --- |
| 放行端口 | `--add-port=8080/tcp` | `allow 8080/tcp` | `add rule ... tcp dport 8080 accept` |
| 限源 | rich rule `source address=` | `allow from 10.77.0.0/24` | `ip saddr 10.77.0.0/24` |
| 持久化 | `--permanent` + `--reload` | 自动写 `/etc/ufw` | `nft list ruleset > /etc/nftables.conf` |
| 立即生效 | `--reload` 后 | 立即 | 立即 |

### 第 4 步：验证"拒绝"长什么样

```bash
# 在 10.77.0.2 之外再造一个网段来试拒绝（用 10.78.0.2）
sudo ip netns exec tester ip addr add 10.78.0.2/24 dev vtest
sudo ip netns exec tester curl -s -m 3 -o /dev/null -w 'other-src=%{http_code}\n' --interface 10.78.0.2 http://10.77.0.1:8080/ || echo "被拦（timeout 或 refused）"
# 预期：报错或非 200 —— 说明"只允许指定网段"生效
```

## 四、动手 C：持久化与回滚

### 第 1 步：三套各自的持久化

```bash
# firewalld：确认 --permanent 的规则在文件里
sudo grep -r "8080" /etc/firewalld/ 2>/dev/null | head -3
# ufw：规则文件
sudo grep -n "8080" /etc/ufw/user.rules 2>/dev/null | head -3
# nftables：导出后再恢复
sudo nft list ruleset | sudo tee /etc/nftables.conf >/dev/null
sudo systemctl enable nftables 2>/dev/null || true
echo "persist-ok"
# 预期：能看到 8080 相关行；打印 persist-ok
```

### 第 2 步：回滚（比加规则更重要）

| 场景 | 回滚动作 |
| --- | --- |
| firewalld 改错 | `sudo firewall-cmd --reload` 回到 permanent 状态 |
| ufw 把自己关外面 | 控制台执行 `ufw disable`，改完再 enable |
| nft 规则写错断网 | `sudo nft flush ruleset`（会清空，慎用）后重载文件 |
| 远程改防火墙 | **先加一条允许自己 IP 的规则，再动默认策略** |

```bash
sudo firewall-cmd --reload 2>/dev/null; sudo ufw reload 2>/dev/null; echo rollback-ok
# 预期：rollback-ok
```

### 第 3 步：清理实验

```bash
sudo ip netns del tester; sudo ip link del vfw 2>/dev/null
pkill -f "http.server 8080"
sudo firewall-cmd --permanent --remove-rich-rule='rule family="ipv4" source address="10.77.0.0/24" port port="8080" protocol="tcp" accept' 2>/dev/null
sudo firewall-cmd --reload 2>/dev/null; echo cleaned
# 预期：cleaned
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 加了规则还是不生效 | 没 reload / ufw 没 enable | `firewall-cmd --list-all`、`ufw status` |
| 端口通了但服务不通 | 服务只听 127.0.0.1 | `ss -lntp` 的 Local Address |
| 客户端 timeout | 被 drop | `nft list chain` 有无 drop 规则 |
| 客户端 refused | 被 reject 或服务没起 | 先看 `ss -lntp` |
| 换网卡后规则没了 | 网卡不在原 zone | `firewall-cmd --get-active-zones` |
| 装了容器后 ufw 失效 | 容器运行时插入自己的规则 | `iptables -t nat -L`（Docker 场景） |
| 重启后规则丢失 | 没持久化 | `--permanent`、`/etc/nftables.conf` |

## 六、五个坑

1. **只加 `--add-port` 不加 `--permanent`**
   现象：重启后端口又关了。
   怎么避免：永久规则必须 `--permanent` + `--reload`。

2. **ufw 规则加了没 enable**
   现象：`ufw status` 是 inactive，一切照旧。
   怎么避免：`ufw --force enable` 后再验证。

3. **`drop` 当 `reject` 用**
   现象：客户端卡 30 秒，误判为网络故障。
   怎么避免：要"明确拒绝"用 reject，要"不让人探测"用 drop，心里有数。

4. **远程改默认策略顺序错**
   现象：SSH 断了自己进不去。
   怎么避免：先放行自己的 IP 与 22，再改默认拒绝。

5. **以为容器也受主机防火墙约束**
   现象：ufw 关了端口，容器里照样能访问。
   怎么避免：容器运行时直接改 iptables/nft，要单独在容器网络层限制。

## 七、本章要点与练习

**要点**

- 防火墙按顺序匹配，命中即停，默认策略才是安全底线；
- drop 表现为 timeout，reject 表现为 refused，排障先分清；
- firewalld 用 zone + rich rule，ufw 用规则行，nftables 用表和链；
- 永久规则必须持久化，远程操作先给自己留后路；
- 容器会绕过主机防火墙，要单独处理。

**练习**

1. 用 netns 造一个外部客户端，确认能访问本机 8080。
2. 在 firewalld 上只放行 `10.77.0.0/24`，从另一网段验证被拦。
3. 用 ufw 实现同样效果，`ufw status numbered` 记录规则编号。
4. 用 nftables 写等价规则并 `nft list ruleset > /etc/nftables.conf`。
5. 故意先设默认 drop 再加放行，体验一次"顺序错了会怎样"。
