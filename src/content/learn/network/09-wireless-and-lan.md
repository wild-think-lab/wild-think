---
title: 第 9 章 · 无线与内网：信号满格却不快（手把手）
module: 熟练篇
summary: 从"手机显示满格但网页转圈"讲起，分清信号强度、信道干扰、协商速率、内网交换能力四件事，逐个动手测量：看速率与信道、扫邻居 AP、测内网吞吐、查双工与丢包，最后给一张"满格却慢"的定位单。
minutes: 95
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky 用 `dnf`，Ubuntu/Debian 用 `apt`；**无线工具包名差异大**：Rocky 用 `iw`、`wireless-tools`，Ubuntu 用 `iw`、`iwconfig`（需 `wireless-tools`），`nmcli` 由 NetworkManager 提供（CentOS 7 默认有）。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| 一台 Linux 机器 | 有线网卡 | 内网吞吐测试 |
| 一块无线网卡（可选） | 支持 `iw` | 无线的部分需要 |
| 第二台机器 | 同为内网 | iperf3 对测 |
| 权限 | root | 安装与网卡管理 |

```bash
sudo dnf install -y iw wireless-tools iperf3 2>/dev/null \
 || sudo apt install -y iw wireless-tools iperf3
command -v iw iperf3 nmcli; echo "---"; ip -br link
# 预期：iw/iperf3 路径存在，列出 lo/ens*/wlan*
```

## 一、先弄懂：满格 ≠ 快，中间隔着四道关

```
① 信号强度(RSSI) → ② 信道与干扰 → ③ 协商速率(MCS/带宽) → ④ 上行链路与内网设备
```

| 指标 | 看什么 | 满格能骗人的原因 |
| --- | --- | --- |
| 信号强度 | `-30~-50 dBm` 很好，`-70` 开始糟 | 图标只看强度，不看质量 |
| 干扰/噪声 | 同信道邻居多 | 强度高但噪声也高 |
| 协商速率 | 实际 link 速率 | 802.11n 只协商到 65Mbps |
| 内网/上行 | 交换机、宽带、对端 | 无线没问题，出口被占满 |

### 两个最容易被忽略的量

| 量 | 含义 | 为什么重要 |
| --- | --- | --- |
| 信道宽度 | 20/40/80/160MHz | 2.4G 用 40M 反而更容易互相干扰 |
| 双工/速率 | 100M 半双工 | 有线跑不满千兆的常见原因 |

## 二、动手 A：看清无线现状

### 第 1 步：链路基本信息

```bash
ip -br a show wlan0 2>/dev/null || ip -br a
# 预期：wlan0 UP 且有 IP

iw dev 2>/dev/null | head -20
# 预期：列出 phy#0 / Interface wlan0 / type managed
```

**没有 `wlan0`**：先 `ip link` 看真实网卡名（可能是 `wlp3s0`），或用 `nmcli device` 确认。

### 第 2 步：信号与速率

```bash
iw dev wlan0 link 2>/dev/null
# 预期：Connected to xx:xx...  signal: -52 dBm  tx bitrate: 144.4 MBit/s
```

```bash
cat /proc/net/wireless
# 预期：第二行给出 link quality 与 level（dBm）
```

| 读数 | 判定 |
| --- | --- |
| ≥ -55 dBm | 近距离，信号好 |
| -55 ~ -67 dBm | 可用，视频通话可能抖 |
| -67 ~ -75 dBm | 勉强，丢包开始出现 |
| < -75 dBm | 不可用，先解决覆盖 |

### 第 3 步：扫邻居，看信道拥挤

```bash
sudo iw dev wlan0 scan 2>/dev/null | grep -E 'SSID|freq:|signal:' | head -30
# 预期：多个 AP 的 SSID/频率/信号

# 只统计 2.4G 各信道 AP 数
sudo iw dev wlan0 scan 2>/dev/null | awk '/freq:/{f=$2} /SSID:/{if(f<2500) c[f]++} END{for(k in c) print k, c[k]" 个AP"}' | sort -n
# 预期：如 2412 8 个AP / 2437 11 个AP
```

**2.4G 只有 1/6/11 三个不重叠信道**，邻居都在 6 时你把路由器也设 6，就是自己找干扰。

## 三、动手 B：内网吞吐到底多少

### 第 1 步：起 iperf3 服务端

```bash
# 机器 A
iperf3 -s
# 预期：Server listening on 5201
```

### 第 2 步：客户端打流

```bash
# 机器 B
iperf3 -c <A的IP> -t 10
# 预期：Bitrate 约 90~95 Mbits/sec（百兆）或 900+（千兆）

iperf3 -c <A的IP> -t 10 -R
# 预期：反向（下载方向）速率，常与上行不同
```

### 第 3 步：多流与 UDP 抖动

```bash
iperf3 -c <A的IP> -t 10 -P 4
# 预期：SUM 行是 4 流合计

iperf3 -c <A的IP> -u -b 50M -t 10
# 预期：Jitter 与 Lost/Total 列，无线下 jitter 常 >2ms
```

### 第 4 步：对照有线与无线

```bash
for i in 1 2 3; do iperf3 -c <A的IP> -t 5 | tail -2 | head -1; done
# 有线跑一次，无线跑一次，对比 Bitrate
```

| 场景 | 期望 | 实际偏低时先查 |
| --- | --- | --- |
| 千兆有线 | ≥ 900 Mbps | 网线类别、双工、交换机 |
| 百兆有线 | ≥ 90 Mbps | 是否插在百兆口 |
| 5G 无线 | 200~600 Mbps | 信道宽度、距离 |
| 2.4G 无线 | 40~90 Mbps | 干扰、协商速率 |

## 四、动手 C：查出"有线也不快"的原因

### 第 1 步：看协商速率与双工

```bash
IP=$(ip -br a | awk '/ens|eth/{print $1; exit}')
sudo ethtool "$IP" | grep -E 'Speed|Duplex|Link detected'
# 预期：Speed: 1000Mb/s  Duplex: Full  Link detected: yes
```

**`Speed: 100Mb/s` 却插着千兆口**：网线是超五类但水晶头只压了 4 芯，或交换机口是百兆。

### 第 2 步：看错误与丢弃计数

```bash
ip -s link show "$IP"
# 预期：RX/TX errors、dropped 计数
```

```bash
# 采样两次看是否持续增长
a=$(ip -s link show "$IP" | awk '/RX:/{getline; print $3}'); sleep 5
b=$(ip -s link show "$IP" | awk '/RX:/{getline; print $3}')
echo "rx_errors: $a -> $b"
# 预期：数值不变；持续增长说明物理层有问题
```

### 第 3 步：排除本机与对端

```bash
ping -c 20 -i 0.2 <网关>
# 预期：0% packet loss，rtt 稳定

ping -c 20 -s 1400 <网关>
# 预期：仍 0% 丢失；丢包说明 MTU 或链路质量问题
```

### 第 4 步：验证 MTU 与分片

```bash
ping -M do -s 1472 -c 2 <网关>
# 预期：成功（1472+28=1500）
ping -M do -s 1473 -c 2 <网关>
# 预期：Packet too big / 100% loss —— 证明路径 MTU 为 1500
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 满格但网页慢 | 干扰/上行拥塞 | `iw link` 的 signal 与 tx bitrate |
| 2.4G 只有 20~50Mbps | 信道挤、宽度 20M | `iw scan` 数邻居 |
| 5G 也慢 | 距离远协商降级 | tx bitrate 是否掉到 200 以下 |
| 有线只跑 100M | 网线/端口百兆 | `ethtool` Speed |
| 有线丢包 | 网线/水晶头/网卡 | `ip -s link` errors |
| 大包不通小包通 | MTU 不匹配（VPN/隧道） | `ping -M do -s` |
| 只有某台设备慢 | 该设备无线网卡老 | 对比同位置其他设备 |

## 六、五个坑

1. **只看信号格数**
   现象：满格仍卡。
   怎么避免：看 `dBm` 与 `tx bitrate` 两个数。

2. **2.4G 设 40MHz**
   现象：和邻居互相干扰，反而更慢。
   怎么避免：2.4G 固定 20MHz，只用 1/6/11。

3. **用 ping 判断带宽**
   现象："ping 很快啊"。
   怎么避免：带宽用 iperf3，ping 只看时延与丢包。

4. **忽略双工与协商**
   现象：千兆环境跑百兆。
   怎么避免：`ethtool` 看 Speed/Duplex。

5. **VPN/隧道下不测 MTU**
   现象：网页能开、SSH 卡死。
   怎么避免：`ping -M do` 逐级试到边界。

## 七、本章要点与练习

**要点**

- 满格只是 RSSI，不代表速率与质量；
- 无线三看：dBm、tx bitrate、邻居信道数；
- 带宽用 iperf3 测，方向和多流都要试；
- 有线先看 `ethtool` 的 Speed/Duplex 与 errors 计数；
- 隧道环境必须验证 MTU。

**练习**

1. 在你所在位置记录 `iw link` 的 dBm 与速率，移动 10 米后再记一次。
2. 统计 2.4G 各信道 AP 数，选出最空的信道并说明理由。
3. 用 iperf3 测有线与无线的上行/下行，做成一张对比表。
4. 用 `ethtool` 找一台只跑百兆的机器，定位原因。
5. 用 `ping -M do` 找出某 VPN 链路的真实 MTU。
