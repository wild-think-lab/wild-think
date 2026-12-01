---
title: 第 10 章 · 网络基础与配置：这台机器通不通
module: 入门篇
summary: 用 ip、ss、ping、dig 查地址、路由、监听与解析，定位连不上的原因。
minutes: 45
---

## 一、先弄懂它是什么

把联网想成寄快递：IP 地址是你的收件地址，端口是同一栋楼里的房间号，网关是小区门口的转运站，路由表是"往哪条路交件"的规则，DNS 是把收件人名翻译成地址簿的服务，防火墙是门卫——没有被放行的包裹一律不收。

一句话定义：网络配置就是让这台机器知道自己是谁、信件该交给谁、哪个服务在哪个端口等着接信。边界：本章只站在本机视角判断"通不通"，不展开 TCP 握手、分片这些协议细节，那些在网络模块里讲。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| IP 地址 | 网卡上的网络身份标识；本机回环写 `127.0.0.1`，示例网段用保留段 `192.0.2.x` |
| 网卡（interface） | 收发网络数据的设备，名字形如 `eth0`、`ens33`、`lo` |
| 网关 | 把本机送到其它网段的出口地址，通常是路由器在本网段的那个地址 |
| 默认路由 | "目的地不在本网段时，就交给网关"的那条路由条目 |
| 端口 | 同一台机器上区分不同服务的编号，范围 1–65535 |
| 监听（listen） | 一个服务在某个端口上等着接连接，用 `ss` 查看 |
| DNS | 把域名翻译成 IP 的目录服务；先查 `/etc/hosts`，再查 nameserver |
| ICMP | `ping` 使用的探测协议，只证明网络层可达，不证明端口可达 |

## 二、动手：确认这台机器通不通

**Step 1｜先看本机地址和网卡**

为什么：判断"不通"之前，先确认这台机器到底有没有拿到 IP、网卡是不是 up 状态，否则后面全是白查。

```bash
ip addr
# 预期：逐块网卡列出，lo 是回环；真实网卡下有 inet 192.0.2.10/24 这类地址，状态含 UP
ip addr show lo
# 预期：回环网卡 127.0.0.1，任何机器上都在
```

看不到 `inet` 地址、或状态只有 `DOWN`，说明网卡没配地址或没启用；先查网线/虚拟机网卡连接，再看网络配置。老教程里的 `ifconfig` 在新系统上默认没装，对应新命令就是 `ip addr`（简写 `ip a`）。

**Step 2｜看路由和网关**

为什么：跨网段能不能到，取决于本机知不知道出口在哪；只看 IP 看不出"信该交给谁"。

```bash
ip route
# 预期：出现 default via 192.0.2.1 dev eth0 这样一行，default 就是默认路由
ip route get 203.0.113.10
# 预期：打印数据包会从哪个网卡出去、用哪个源 IP，走哪个网关
```

`ip route` 就是老命令 `route -n` 的替代。没有 `default` 行时，跨网段一律到不了；同一网段内通信不经过网关。

**Step 3｜看服务在哪个端口监听**

为什么：网络通不通分两层——网络层能到机器，不代表应用层有人接电话。

```bash
ss -lntp
# 预期：列出正在监听的端口；State 为 LISTEN，Local Address:Port 形如 127.0.0.1:8080 或 0.0.0.0:80
ss -lntp | grep 80
# 预期：只看 80 端口；没有输出说明该端口当前没有服务在听
```

`0.0.0.0` 表示监听所有网卡，外部可以连进来；`127.0.0.1` 表示只对本机开放。老命令 `netstat -lntp` 对应新命令 `ss -lntp`。

**Step 4｜测网络可达性与域名解析**

为什么：`ping` 只走 ICMP，业务走 TCP 端口，两者必须分开测；域名能不能解析又是另一条链路。

```bash
ping -c 4 192.0.2.1
# 预期：4 行回包，time 数值稳定；全部 100% packet loss 说明网络层不通
getent hosts example.com
# 预期：走系统解析（含 /etc/hosts）返回一行 IP；无输出说明解析失败
dig +short example.com
# 预期：只打印解析到的 IP；报错或空结果说明 nameserver 不可用
```

解析顺序：先查本机 `/etc/hosts`，再按 `/etc/resolv.conf` 里的 nameserver 查询；`getent` 走系统完整链路，`dig` 直接问 DNS，两者结果不一致时，先怀疑本机 hosts 或 nsswitch 配置。

**Step 5｜查看并放行防火墙端口**

为什么：服务在听、网络也通，但防火墙没放行，外部连接照样到不了本机。

```bash
firewall-cmd --list-all
# 预期：列出已放行的服务与端口；Ubuntu 系改用 ufw：sudo ufw status
firewall-cmd --permanent --add-service=http
firewall-cmd --reload
# 预期：reload 后规则生效；先 --permanent 再 reload，避免重启后规则丢失
```

除了本机防火墙，云上环境还要看控制台里的安全组/网络 ACL，那一层本机命令看不到。

**Step 6｜故意体验一次"连不上"**

为什么：把三种典型报错亲眼跑一遍，下次遇到才分得清是哪一层断了。

```bash
nc -zv -w3 127.0.0.1 8080
# 预期：Connection refused —— 端口上没有服务在听；对照 ss -lntp 确认
curl -v http://127.0.0.1:8080
# 预期：refused 时连接在本机就被拒；若超时，则更可能是中间防火墙丢包
```

`Connection refused` 是本机明确回"没人接"，先查监听；`timeout` 是包被丢在半路，先查防火墙与安全组。

## 三、判据表

这张表左边是屏幕上真实会出现的现象，中间是最可能的原因，右边是先敲的排查命令。

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `ping` 返回 `Destination Host Unreachable`，100% 丢包 | 本机没默认路由，或网关地址配错 | `ip route` 看有没有 `default` 行；`ip route get 203.0.113.10` 看出口 |
| `ping` 能通，`nc` 报 `Connection refused` | 端口没服务在听，或只监听 `127.0.0.1` | `ss -lntp \| grep 端口号` 看监听地址是 `0.0.0.0` 还是回环 |
| `nc` 一直 `timeout`，不回 refused | 本机防火墙或上层安全组/ACL 拦截 | `firewall-cmd --list-all`（或 `ufw status`），再查云控制台安全组 |
| `getent hosts` 无输出，域名解析失败 | `/etc/hosts` 没写、nameserver 不可用，或域名本身写错 | `cat /etc/resolv.conf`；`dig +short example.com` 对比两种解析路径 |
| 域名能解析、端口能连，业务无响应 | 应用层卡住，不是网络问题 | `ss -antp \| grep 端口` 看连接状态；`journalctl -u 服务名 -n 30` 看应用日志 |
| 小包能通、大包被丢，`ping -M do -s 1400` 失败 | 链路 MTU 偏小，大包被分片或丢弃 | `ping -M do -s 1400 网关` 逐步减小包长定位临界点 |
| 敲 `ifconfig` 提示 `command not found` | 新系统未装 net-tools，命令已被 iproute2 替代 | 直接用 `ip addr`；不要再去找老命令的安装包 |
| 服务监听正常但本机访问被拒 | SELinux 拦截了该服务的访问 | `ausearch -m avc -ts recent` 看有没有 avc 拒绝记录 |

## 四、五个坑

1. **把 ping 通当成服务通**：`ping` 走 ICMP 协议，只证明网络层能到这台机器；业务走 TCP 端口，可能根本没人监听。正确做法是 `nc -zv` 或 `curl` 再测一次端口和应用，否则会误判成"网络坏了"。
2. **只看端口在听，不看监听地址**：服务绑在 `127.0.0.1` 上时，只有本机能连，外部一律到不了；改成监听 `0.0.0.0`（或具体内网地址）才对外开放。排查时一定要看 `ss` 输出最左边那一列地址。
3. **改防火墙先设默认拒绝、没先放行 SSH**：把策略切到 drop 之前，若没先放行 22 端口，当前远程会话会立刻断开，之后只能靠控制台或本地登录回来。顺序永远是：先放行管理端口，再收紧默认策略。
4. **抱着老教程死敲 `ifconfig`、`route`、`netstat`**：新发行版默认只装 iproute2，老命令要么不存在要么信息滞后。养成用 `ip addr`、`ip route`、`ss` 的习惯，老命令只在读旧文档时做对照。
5. **改了 `/etc/resolv.conf` 却不生效**：很多发行版由网络管理器或 systemd-resolved 自动生成这个文件，手动写的 nameserver 重启后会被覆盖。要持久化就改对应网络配置（网卡配置或 resolved 配置），改完再 `resolvectl status` 核对。

## 五、检查清单

```text
[ ] 会用 ip addr 看清每块网卡的地址、状态和回环 lo
[ ] 会用 ip route 和 ip route get 判断默认网关与数据包出口
[ ] 会用 ss -lntp 读出监听端口与监听地址，分得清 0.0.0.0 与 127.0.0.1
[ ] 会用 ping、getent hosts、dig 分别测网络可达性与域名解析
[ ] 知道解析顺序：先 /etc/hosts，再 nameserver，dig 与 getent 结果不一致时会对照
[ ] 会用 firewall-cmd 或 ufw 查看已放行规则，并按"先 permanent 再 reload"放行端口
[ ] 能区分 Connection refused（没人听）与 timeout（被拦截），并给出对应排查命令
[ ] 知道 ping 通不等于端口通，对外服务必须再测一次 TCP 连接
```
