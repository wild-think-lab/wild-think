---
title: 网络层排错：从 ping 到抓包（手把手）
module: 入门篇
summary: 从"服务在本机 curl 正常，别人访问不通"讲起，先讲清连通性、端口、路由、丢包、队列五步顺序，再动手复现五类故障：DNS 解析失败、端口未监听、防火墙拦截、路由不通、丢包与队列堆积，并各给一条定位命令。
minutes: 180
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 部分命令需要 root**：`ss`/`ip`/`tcpdump` 需装 iproute2 与 tcpdump；`firewalld` 与 `ufw` 不同；CentOS 7 用 `firewall-cmd`，Ubuntu 用 `ufw`，Debian 12 默认无防火墙。

| 系统 | 装工具 | 防火墙 |
| --- | --- | --- |
| Rocky 9/8 | `dnf install -y iproute tcpdump bind-utils` | firewalld |
| CentOS 7 | `yum install -y iproute tcpdump bind-utils` | firewalld |
| Ubuntu | `apt install -y iproute2 tcpdump dnsutils` | ufw |
| Debian 12 | `apt install -y iproute2 tcpdump dnsutils` | 默认无 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Linux（可 root） | 实验用 |
| 本地回环 | 大部分实验不需外网 |
| 端口 | 8501 |

```bash
id -u; ss -V 2>/dev/null | head -1; ip -V 2>/dev/null | head -1
mkdir -p ~/cn-lab/ts3 && cd ~/cn-lab/ts3
# 预期：root 为 0；ss/ip 可用
```

## 一、先弄懂：五步顺序

### 五步

| 步 | 验什么 | 命令 |
| --- | --- | --- |
| 1 名字 | DNS 能否解析 | `getent hosts` / `dig` |
| 2 连通 | 能不能到 | `ping` / `nc -zv` |
| 3 端口 | 服务在不在听 | `ss -ltnp` |
| 4 路径 | 走了哪条路由 | `ip route get` / `traceroute` |
| 5 质量 | 丢包/延迟/队列 | `ping -c`、`ss -s`、`tc` |

### 判读表（先记结论）

| 现象 | 指向 |
| --- | --- |
| 解析失败 | DNS |
| ping 通、端口不通 | 服务未监听 / 防火墙 |
| 本机通、外部不通 | 安全组 / 绑定地址 |
| 通但慢 | 路由绕远 / 丢包 |
| 偶发超时 | 队列满 / conntrack 满 |

### 一个易错点

```text
服务监听 127.0.0.1 时，外部永远连不上——不是防火墙问题。
ss -ltnp 里 Local Address 是 127.0.0.1:8501 就是这个问题。
```

## 二、动手 A：DNS 与端口

### 第 1 步：复现"解析失败"

```bash
getent hosts localhost
getent hosts no-such-host-abc.internal || echo "解析失败（预期）"
cat /etc/resolv.conf 2>/dev/null | head -5
# 预期：localhost 正常；不存在域名失败
```

| 检查 | 命令 |
| --- | --- |
| 用哪个 DNS | `cat /etc/resolv.conf` |
| 指定 DNS 查 | `dig @8.8.8.8 example.com` |
| 只看解析顺序 | `getent hosts <name>` |

### 第 2 步：复现"只监听本地"

```bash
cat > srv.py <<'PY'
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
BIND = sys.argv[1] if len(sys.argv) > 1 else '127.0.0.1'
PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 8501
class H(BaseHTTPRequestHandler):
    def do_GET(self):
        body = b'ok'
        self.send_response(200); self.send_header('Content-Length', '2')
        self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass
HTTPServer((BIND, PORT), H).serve_forever()
PY
python3 srv.py 127.0.0.1 8501 &
sleep 1
ss -ltnp | grep 8501
IP=$(hostname -I | awk '{print $1}'); echo "本机 IP: $IP"
curl -s -m 2 -o /dev/null -w '回环: %{http_code}\n' http://127.0.0.1:8501/
curl -s -m 2 -o /dev/null -w '外部IP: %{http_code}\n' http://$IP:8501/ || echo "外部IP: 连接失败（预期）"
# 预期：127.0.0.1 通；本机 IP 不通
```

### 第 3 步：改成监听全部再测

```bash
pkill -f 'srv.py 127.0.0.1'; sleep 0.3
python3 srv.py 0.0.0.0 8501 & sleep 1
ss -ltnp | grep 8501
curl -s -m 2 -o /dev/null -w '外部IP: %{http_code}\n' http://$IP:8501/
# 预期：Local Address 变 0.0.0.0，外部 IP 可通
```

| Local Address | 外部可达 |
| --- | --- |
| 127.0.0.1 | 否 |
| 0.0.0.0 | 是（还要过防火墙） |
| 具体 IP | 仅该网卡 |

## 三、动手 B：防火墙与路由

### 第 1 步：看清本机防火墙状态（三发行版不同）

```bash
if command -v firewall-cmd >/dev/null; then
  firewall-cmd --state 2>/dev/null; firewall-cmd --list-ports 2>/dev/null
elif command -v ufw >/dev/null; then
  ufw status 2>/dev/null | head -5
else
  echo "无 firewalld/ufw；看 iptables/nftables"
  iptables -S 2>/dev/null | head -5 || nft list ruleset 2>/dev/null | head -10
fi
# 预期：能看到当前策略与开放端口
```

### 第 2 步：临时拒绝一个端口（实验后务必删）

```bash
if command -v firewall-cmd >/dev/null && firewall-cmd --state 2>/dev/null | grep -q running; then
  firewall-cmd --add-port=8501/tcp >/dev/null 2>&1 && echo "已放行 8501（firewalld）"
  firewall-cmd --remove-port=8501/tcp >/dev/null 2>&1 && echo "已撤销（实验）"
elif command -v ufw >/dev/null; then
  ufw allow 8501/tcp >/dev/null 2>&1 && echo "已放行 8501（ufw）"
  ufw delete allow 8501/tcp >/dev/null 2>&1 && echo "已撤销（实验）"
else
  echo "无防火墙，跳过"
fi
# 预期：放行/撤销各打印一行
```

### 第 3 步：路由看"走哪条路"

```bash
ip route
ip route get 8.8.8.8
ip route get 127.0.0.1
# 预期：默认路由指向网关；到 8.8.8.8 走默认路由
```

| 检查 | 结论 |
| --- | --- |
| 无默认路由 | 出网不可能 |
| 多默认路由 | 可能走错 |
| `ip route get` 与预期不符 | 策略路由/多网卡 |

```bash
# 看是否存在策略路由（问题高发区）
ip rule 2>/dev/null | head -8
# 预期：一般只有 local/main/default 三条
```

## 四、动手 C：丢包、队列与抓包

### 第 1 步：测丢包与延迟

```bash
ping -c 5 -i 0.2 127.0.0.1 | tail -3
ping -c 5 -i 0.2 8.8.8.8 2>/dev/null | tail -3 || echo "无外网，跳过"
# 预期：回环 0% 丢包；外网看实际
```

### 第 2 步：看连接队列与统计

```bash
ss -s | head -8
ss -lnt | head -6
cat /proc/sys/net/core/somaxconn
cat /proc/sys/net/ipv4/ip_local_port_range
# 预期：能看到 TIME-WAIT 数量、监听队列上限、端口范围
```

| 指标 | 异常含义 |
| --- | --- |
| `Send-Q` 持续 > 0（监听） | accept 队列满，应用处理慢 |
| TIME-WAIT 极多 | 短连接多/主动关闭多 |
| 端口范围耗尽 | 无法新建连接 |

### 第 3 步：抓包确认"包到没到"

```bash
which tcpdump >/dev/null 2>&1 && echo "tcpdump 可用" || echo "无 tcpdump（可跳过，用 ss 判断）"
timeout 5 tcpdump -i lo -nn -c 5 'tcp port 8501' 2>/dev/null &
sleep 1
curl -s -o /dev/null http://127.0.0.1:8501/
wait
# 预期：能看到三次握手与请求包
```

| 抓包看到 | 结论 |
| --- | --- |
| SYN 有、SYN-ACK 无 | 服务未监听/被拦 |
| SYN 反复重传 | 链路丢包/对端不回 |
| 握手成功但无响应 | 应用卡住 |
| RST | 端口关闭/被拒 |

### 第 4 步：常见队列问题

```bash
# conntrack 表是否接近上限（NAT 场景常见）
cat /proc/sys/net/netfilter/nf_conntrack_max 2>/dev/null
cat /proc/sys/net/netfilter/nf_conntrack_count 2>/dev/null
# 预期：count 远小于 max 为正常
```

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| 新连接随机失败 | conntrack 满 | 调大 max 或减短连接 |
| 大量 TIME-WAIT | 短连接 | 连接复用 |
| accept 队列满 | 应用 accept 慢 | 提升并发/加实例 |

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 域名解析失败 | DNS/搜索域 | `getent hosts` |
| 本机通外部不通 | 绑定 127.0.0.1 | `ss -ltnp` |
| ping 通端口不通 | 防火墙/服务 | `firewall-cmd`/`ufw` |
| 外部全不通 | 安全组/默认路由 | `ip route` |
| 偶发超时 | 队列/conntrack | `ss -s` |
| 传输大包卡住 | MTU | `ping -M do -s 1472` |

## 六、五个坑

1. **只 ping 不测端口**
   现象：ping 通就以为服务正常。
   怎么避免：`nc -zv` 或 `curl`。

2. **忽略绑定地址**
   现象：查半天防火墙。
   怎么避免：先看 `ss -ltnp`。

3. **改完防火墙不重载**
   现象：规则看着对但不生效。
   怎么避免：`--reload` / `ufw reload`。

4. **把 MTU 问题当丢包**
   现象：小包通、大包卡。
   怎么避免：`ping -M do -s 1472`。

5. **抓包不过滤**
   现象：刷屏看不出重点。
   怎么避免：明确 host/port。

## 七、本章要点与练习

**要点**

- 五步：名字 → 连通 → 端口 → 路径 → 质量；
- 绑定 127.0.0.1 是最常见的"外部不通"；
- ping 通不代表端口通；
- 队列满与 conntrack 满是偶发超时的常见原因；
- 抓包只用于验证假设，不用于"看看有啥"。

**练习**

1. 用 `nc -zv 127.0.0.1 8501` 与 `nc -zv <外网IP> 8501` 对比。
2. 用 `ping -M do -s 1472` 探测路径 MTU。
3. 制造 1000 个短连接，观察 TIME-WAIT 增长。
4. 用 `tcpdump` 抓一次"服务未监听"的握手过程。
5. 写出你环境里"外部访问不通"的五步检查清单。
