---
title: 抓包：用证据代替猜测（手把手）
module: 入门篇
summary: 抓包是定论收发双方各执一词的唯一手段，本章讲清 tcpdump 过滤表达式、握手与重传怎么看，以及抓不到包的常见原因。全程在本机 netns 里造真实流量，抓出握手、超时、重传、RST 四种典型场景。
minutes: 180
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：`tcpdump` 需装包，`ss`/`ip` 自带。**不需要 Docker**；只在 loopback 上抓包时连 root 的网络命名空间都不必开。

| 系统 | 装 tcpdump | 装 wireshark-cli（可选） | 说明 |
| --- | --- | --- | --- |
| Rocky 9/8 | `dnf install -y tcpdump` | `dnf install -y wireshark-cli` | 推荐 |
| CentOS 7 | `yum install -y tcpdump` | `yum install -y wireshark` | 已 EOL |
| Ubuntu/Debian | `apt install -y tcpdump` | `apt install -y tshark` | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| tcpdump | 抓包 |
| ss / ip | 看连接与路由 |
| root/sudo | 抓包需要 |
| Python 3 | 造流量 |

```bash
tcpdump --version 2>/dev/null | head -1; ss -V; which curl nc 2>/dev/null
mkdir -p ~/cn-lab/net04 && cd ~/cn-lab/net04
# 预期：tcpdump 可用
```

## 一、先弄懂：抓包能回答什么

### 抓包能定论的四类问题

| 问题 | 看什么 |
| --- | --- |
| 包到没到 | 对应方向是否有该包 |
| 谁先不发 | 握手停在哪一步 |
| 是不是网络慢 | 重传、RTT、零窗口 |
| 是不是被拒 | RST 从哪来、带不带 payload |

### 抓包位置决定结论

```text
客户端抓：证明"我发了"
服务端抓：证明"我收到/我回了"
中间抓（网关）：证明"路上有没有被丢/被改"
同一现象在不同位置抓，结论完全不同 —— 所以必须写清"在哪抓的"
```

### 三种"抓不到"

| 抓不到 | 原因 |
| --- | --- |
| 接口选错 | 流量走另一块网卡 / 走了 loopback |
| 过滤器写错 | `port 80` 但实际是 8080 |
| 根本没发出去 | 应用没发 / 被本机防火墙挡在 output |

## 二、动手 A：抓一次完整握手

### 第 1 步：起一个本地服务

```bash
python3 -m http.server 18080 --bind 127.0.0.1 >/dev/null 2>&1 &
sleep 1
ss -lntp | grep 18080
# 预期：LISTEN 127.0.0.1:18080
```

### 第 2 步：抓 loopback 上的握手

```bash
sudo timeout 6 tcpdump -i lo -n -c 20 'tcp port 18080' > handshake.txt 2>&1 &
sleep 1
curl -sS -m 3 http://127.0.0.1:18080/ -o /dev/null -w "code=%{http_code}\n"
wait
cat handshake.txt | head -12
# 预期：看到 S → S. → . → P. → . 的典型序列
```

| 简写 | 含义 |
| --- | --- |
| `[S]` | SYN |
| `[S.]` | SYN+ACK |
| `[.]` | ACK |
| `[P.]` | PSH+ACK（带数据） |
| `[F.]` | FIN+ACK |
| `[R]` | RST |

### 第 3 步：读握手三行

```bash
grep -E '\[S\]|\[S\.\]' handshake.txt | head -2
# 读法：源端口是随机高位端口，目的 18080；seq 号之后靠 ack 递增
```

| 行 | 谁发的 | 说明 |
| --- | --- | --- |
| 第 1 行 `[S]` | 客户端 | 发起连接 |
| 第 2 行 `[S.]` | 服务端 | 同意 |
| 第 3 行 `[.]` | 客户端 | 确认，连接建立 |

## 三、动手 B：抓四种故障现场

### 第 1 步：造"连接被拒"（RST）

```bash
sudo timeout 5 tcpdump -i lo -n 'tcp port 18081' > rst.txt 2>&1 &
sleep 1
curl -sS -m 2 http://127.0.0.1:18081/ -o /dev/null 2>&1 | head -1 || true
wait
grep -c '\[R' rst.txt; head -2 rst.txt
# 预期：有 SYN，紧接着 RST —— 端口没人听，内核直接拒
```

**判据**：`SYN` 后立刻 `RST` = 对端端口未监听或被防火墙 reject（而非 drop）。

### 第 2 步：造"超时"（SYN 无应答）

```bash
# 用一个不可达地址，SYN 会重传
sudo timeout 8 tcpdump -i any -n 'tcp port 9' > timeout.txt 2>&1 &
sleep 1
curl -sS -m 4 http://10.255.255.1:9/ -o /dev/null 2>&1 | head -1 || true
wait
grep -c '\[S\]' timeout.txt; head -4 timeout.txt
# 预期：多个 [S]（重传），没有 [S.]
```

| 现象 | 结论 |
| --- | --- |
| SYN 重传 3 次无应答 | 路由黑洞/防火墙 drop/对端不存在 |
| SYN 有应答但后续失败 | 看后续握手与数据 |
| 有 SYN 有 RST | 对端拒绝（端口/策略） |

### 第 3 步：造"慢"（延迟与重传）

```bash
# 用 tc 在 lo 上加 200ms 延迟（需 root，实验后立即删除）
sudo tc qdisc add dev lo root netem delay 200ms 2>/dev/null || echo "tc 不可用，跳过"
sudo timeout 6 tcpdump -i lo -n 'tcp port 18080' > slow.txt 2>&1 &
sleep 1
curl -sS -m 5 http://127.0.0.1:18080/ -o /dev/null -w "耗时=%{time_total}s\n"
wait
sudo tc qdisc del dev lo root 2>/dev/null || true
grep -c 'retrans' slow.txt 2>/dev/null || echo "（tcpdump 需 -v 才显示重传统计）"
# 预期：耗时明显变大；说明"慢"能被量化
```

### 第 4 步：加上 -v 看窗口与重传

```bash
sudo timeout 6 tcpdump -i lo -n -v 'tcp port 18080' > v.txt 2>&1 &
sleep 1; curl -sS -m 3 http://127.0.0.1:18080/ -o /dev/null; wait
grep -E 'win |length ' v.txt | head -5
# 预期：能看到 win（接收窗口）与 length（载荷长度）
```

| 字段 | 异常含义 |
| --- | --- |
| `win 0` | 接收方缓冲满（零窗口），发送方会停 |
| `length 0` 但没有 FIN/RST | 纯 ACK 或探测 |
| `retransmission` 频繁 | 丢包或 RTT 突增 |

## 四、动手 C：过滤器与抓不到的原因

### 第 1 步：五种必须会写的过滤器

```bash
cat > filters.md <<'MD'
# 按主机
tcpdump -i any -n host 10.0.0.5
# 按网段
tcpdump -i any -n net 10.0.0.0/24
# 按端口（源或目的）
tcpdump -i any -n port 443
# 按方向 + 端口
tcpdump -i any -n dst port 3306
# 组合：某主机访问某端口且非本机
tcpdump -i any -n 'host 10.0.0.5 and port 8080 and not src 10.0.0.5'
MD
cat filters.md
# 预期：五条覆盖 90% 场景
```

### 第 2 步：验证"过滤器写错就抓空"

```bash
sudo timeout 4 tcpdump -i lo -n -c 1 'tcp port 9999' > empty.txt 2>&1 &
sleep 1; curl -sS -m 2 http://127.0.0.1:18080/ -o /dev/null; wait
wc -l empty.txt
# 预期：0 行 —— 端口写错，抓不到（这是最常见的"抓不到"）
```

### 第 3 步：抓"从别的机器来"的流量

```bash
ip -br addr
sudo timeout 4 tcpdump -i any -n -c 3 'port 18080' > any.txt 2>&1 &
sleep 1; curl -sS -m 2 http://127.0.0.1:18080/ -o /dev/null; wait
head -3 any.txt
# 读法：-i any 会显示包在哪个接口进出（lo 或 eth0）
```

| 抓不到 | 排查 |
| --- | --- |
| 接口错 | `ip -br addr` 确认走哪块 |
| 走了容器网络 | 抓 `docker0`/`cni0`/`veth*` |
| 被 offload 合并 | 加 `-i any` 或用 `--immediate-mode` |
| 权限不足 | 用 sudo 或 `cap_net_raw` |

### 第 4 步：把抓包结果落成报告

```bash
cat > capture_report.md <<'MD'
# 抓包结论模板
- 抓包位置：<哪台机器、哪个接口>
- 时间范围：<起止>
- 过滤器：<原始表达式>
- 关键现象：SYN 重传 3 次无应答
- 证据文件：timeout.txt
- 结论：去程在网关被 drop（需网关侧规则确认）
- 下一步：在网关抓同一五元组
MD
cat capture_report.md
# 预期：六项，能被别人复核
```

### 第 5 步：清理

```bash
pkill -f "http.server 18080" 2>/dev/null
rm -f handshake.txt rst.txt timeout.txt v.txt empty.txt any.txt slow.txt
echo cleaned
```

## 五、判据表

| 抓包现象 | 结论 | 下一步 |
| --- | --- | --- |
| SYN 后立即 RST | 端口未监听 / reject | 查 `ss -lntp`、防火墙 |
| SYN 重传无应答 | drop / 路由黑洞 | 下一跳抓包 |
| 有 SYN 无 SYN+ACK 但服务在听 | 中间设备丢 | 网关抓 |
| 连接建立但无数据 | 应用层未处理 | 看应用日志 |
| win 0 长时间 | 接收方处理慢 | 查应用/GC |
| 大量 retrans | 链路质量/拥塞 | 看 RTT 与丢包 |

## 六、五个坑

1. **只在一端抓就下结论**
   现象：各说各话。
   怎么避免：两端 + 中间都抓。

2. **过滤器过宽**
   现象：文件几个 G，看不清。
   怎么避免：五元组精确过滤 + `-c` 限包数。

3. **忘了 `-n`**
   现象：DNS 反向解析卡住，丢包。
   怎么避免：永远加 `-n`。

4. **抓完不留证据**
   现象：事后无法复核。
   怎么避免：保存 pcap + 写位置和时间。

5. **在生产长时间全量抓**
   现象：磁盘写满、CPU 飙高。
   怎么避免：限包数/限时长/限大小。

## 七、本章要点与练习

**要点**

- 抓包是唯一能定论"包到没到"的手段；
- 位置决定结论，必须写明在哪抓；
- 握手三行、RST、重传是三类最关键现象；
- `-n` + 精确过滤器 + `-c` 是标配；
- 抓不到先查接口、容器网络、权限。

**练习**

1. 抓一次 127.0.0.1 的完整握手并标出三行。
2. 造一个"端口未监听"场景，用 RST 证明。
3. 造一个"不可达"场景，数清 SYN 重传次数。
4. 用 `-v` 观察一次传输中的 win 与 length。
5. 用报告模板给一次真实故障出结论。
