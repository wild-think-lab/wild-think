---
title: 接入层：无线、POE 与"最后一公里"（手把手）
module: 熟练篇
summary: 接入层是终端进网的第一跳，讲清 AP 上线漫游、POE 供电预算与端口隔离。本章用一份可算的供电预算表 + 端口隔离实验，把"AP 老是掉线""摄像头重启"这类最后一公里问题落到可验证的数字上。
minutes: 175
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 不需要真 AP**：端口隔离用 Linux 网桥的 `isolated` 口验证；无线部分给出可对照的配置项与排查点。**不需要 Docker**。

| 系统 | bridge/ip | 无线工具（可选） | 说明 |
| --- | --- | --- | --- |
| Rocky 9/8 | 自带 | `iw`（`dnf install -y iw`） | 推荐 |
| CentOS 7 | 自带 | `iw`（`yum install -y iw`） | 已 EOL |
| Ubuntu/Debian | 自带 | `iw`（`apt install -y iw`） | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| root/sudo | 建网桥、改隔离 |
| Python 3 | 算 POE 预算 |
| 三个 netns | 验证隔离 |

```bash
python3 -V; which bridge ip; sudo ip netns add t && sudo ip netns del t && echo netns-ok
mkdir -p ~/cn-lab/net07 && cd ~/cn-lab/net07
# 预期：工具齐、netns 可用
```

## 一、先弄懂：最后一公里的四件事

### 接入层要解决的四件事

| 事 | 判断标准 |
| --- | --- |
| 供电 | POE 总功率够不够、单口够不够 |
| 覆盖 | 信号强度、漫游切换是否掉线 |
| 隔离 | 终端之间是否要互通（访客/摄像头） |
| 认证 | 谁能接入（802.1X / MAC 白名单 / Portal） |

### POE 两个数字

```text
单口预算：802.3af 15.4W / 802.3at 30W / 802.3bt 60–90W
整机预算：交换机总 POE 功率（如 370W）
可带设备数 = 整机预算 ÷ 单设备峰值功率（要留 20% 余量）
```

### 漫游为什么掉线

| 原因 | 表现 |
| --- | --- |
| 两个 AP 不同 SSID | 切换即重连 |
| 不同 VLAN/网段 | 切换后 IP 变，会话断 |
| 未开 802.11r/k/v | 切换慢，语音断 |
| AP 功率过大 | 终端"粘"在远 AP 上不切 |

## 二、动手 A：算清 POE 预算

### 第 1 步：列出设备峰值功率

```bash
cat > devices.csv <<'CSV'
name,type,peak_w,count
AP-办公,ap,12.9,2
AP-会议室,ap,12.9,1
摄像头-走廊,cam,7.5,8
摄像头-门口,cam,12.95,2
IP电话,phone,6.5,10
CSV
cat devices.csv
# 预期：五类设备，峰值与数量
```

### 第 2 步：算总功率与余量

```bash
cat > poe_budget.py <<'PY'
import csv

SWITCH_BUDGET = 370.0   # 交换机整机 POE 预算（W）
MARGIN = 0.20           # 预留 20%

rows = list(csv.DictReader(open('devices.csv')))
total = 0.0
print(f"{'设备':<14}{'单台W':>8}{'数量':>6}{'小计W':>9}")
for r in rows:
    sub = float(r['peak_w']) * int(r['count'])
    total += sub
    print(f"{r['name']:<14}{r['peak_w']:>8}{r['count']:>6}{sub:>9.1f}")

limit = SWITCH_BUDGET * (1 - MARGIN)
print(f"\n总需求 {total:.1f} W / 交换机 {SWITCH_BUDGET} W / 可用(留{MARGIN:.0%}) {limit:.1f} W")
print('结论:', '✅ 够用' if total <= limit else f'❌ 超预算 {total-limit:.1f} W，需减设备或换更高功率交换机')
PY
python3 poe_budget.py
# 预期：算出总需求并与可用额度比较
```

| 判断 | 处置 |
| --- | --- |
| 超预算 | 减摄像头/换 bt 交换机/就近取电 |
| 接近上限 | 至少留 20%，防启动峰值 |
| 单口超限 | 换 802.3at/bt 口，别硬接 |

### 第 3 步：验证"启动峰值"才是坑

```bash
cat > poe_peak.py <<'PY'
# 摄像头启动瞬间常达额定 1.5–2 倍
base = 7.5 * 8 + 12.95 * 2
peak = base * 1.8
print(f'稳态 {base:.1f} W，启动峰值约 {peak:.1f} W')
print('若交换机预算按稳态选，上电瞬间可能触发过载保护 → 部分口反复重启')
PY
python3 poe_peak.py
# 预期：峰值明显高于稳态，解释"为什么刚上电总有几个摄像头重启"
```

## 三、动手 B：端口隔离（终端之间不通）

### 第 1 步：造三个终端 + 一个网桥

```bash
sudo ip link add br-acc type bridge
sudo ip link set br-acc up
for i in 1 2 3; do
  sudo ip netns add pc$i
  sudo ip link add p$i type veth peer name p$i-br
  sudo ip link set p$i netns pc$i
  sudo ip link set p$i-br master br-acc
  sudo ip link set p$i-br up
  sudo ip netns exec pc$i ip link set lo up
  sudo ip netns exec pc$i ip addr add 10.70.0.1$i/24 dev p$i
  sudo ip netns exec pc$i ip link set p$i up
done
sudo ip addr add 10.70.0.1/24 dev br-acc 2>/dev/null || true
sudo ip link set br-acc up
sudo ip netns exec pc1 ping -c 2 10.70.0.12
# 预期：通（同一广播域）
```

### 第 2 步：开启端口隔离

```bash
for i in 1 2 3; do sudo bridge link set dev p$i-br isolated on; done
bridge link show | grep p[123]-br
sudo ip netns exec pc1 ping -c 2 -W 1 10.70.0.12
# 预期：100% loss（终端之间不通）
sudo ip netns exec pc1 ping -c 2 10.70.0.1
# 预期：仍通（隔离口可以访问网关/上行口，这就是"端口隔离"的语义）
```

| 配置 | 效果 |
| --- | --- |
| `isolated on` | 隔离口之间不能互通，但能到非隔离口 |
| VLAN 隔离 | 彻底不同广播域 |
| ACL | 精细到 IP/端口 |

### 第 3 步：对比"VLAN 隔离"与"端口隔离"

```bash
# 端口隔离：同网段、不能互访，配置简单，适合访客/客房
# VLAN 隔离：不同网段、需三层转发与策略，适合业务分区
echo "选择依据：要不要同网段？要不要互访？策略精细到哪一层？"
```

### 第 4 步：清理

```bash
for i in 1 2 3; do sudo ip netns del pc$i 2>/dev/null; done
sudo ip link del br-acc 2>/dev/null
echo cleaned
```

## 四、动手 C：无线上线与漫游排查

### 第 1 步：AP 上线要过的四关

| 关 | 检查 |
| --- | --- |
| 供电 | POE 口协商到 at/bt？`show power inline` |
| 地址 | AP 拿到管理段 IP（DHCP option 或静态） |
| 注册 | 能到 AC/控制器，证书/版本匹配 |
| 射频 | 信道不重叠、功率合理 |

```bash
# Linux 侧看无线（若有无线网卡）
iw dev 2>/dev/null | head -5 || echo "无无线设备，跳过"
iw dev wlan0 info 2>/dev/null | head -3 || true
# 预期：有线机器无输出属正常
```

### 第 2 步：漫游不掉线的三条要求

```text
1 同一 SSID + 同一安全方式（否则等于重连）
2 同一 VLAN/网段（否则换 IP 断会话）
3 开启 802.11r/k/v（快速切换 + 邻区上报 + 网络提示）
```

### 第 3 步：常见"AP 掉线"定位表

| 现象 | 先查 | 结论 |
| --- | --- | --- |
| 深夜批量掉线 | POE 预算/温度 | 供电或过热 |
| 走动时断 | 是否同 SSID/VLAN | 漫游配置 |
| 某个房间弱 | 信道/功率/遮挡 | 覆盖 |
| 连上无网 | AP 的管理 VLAN 与业务 VLAN | 打标错误 |
| 认证失败 | RADIUS/证书 | 认证链 |

### 第 4 步：接入层交付清单

```bash
cat > access_check.md <<'MD'
## 接入层交付
- [ ] POE 预算表（含 20% 余量）
- [ ] 单口功率与设备匹配（af/at/bt）
- [ ] AP 管理地址规划
- [ ] SSID 与 VLAN 对应表
- [ ] 访客网络端口隔离或 VLAN 隔离
- [ ] 摄像头独立 VLAN（禁止访问办公网）
- [ ] 802.1X 或 MAC 白名单（如需）
- [ ] 上行 Trunk 允许列表与规划一致
- [ ] 弱电间温度与 UPS
MD
cat access_check.md
# 预期：九项
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 设备反复重启 | POE 峰值超预算 | `poe_peak.py` |
| 终端之间能互访（不该） | 未做端口隔离 | `bridge link show` |
| 走动掉线 | 漫游配置缺失 | SSID/VLAN/11r |
| AP 上线失败 | 供电/地址/注册 | 四关逐个查 |
| 访客能访问内网 | 隔离未做 | 隔离或 ACL |
| 某房间信号差 | 信道/功率 | 现场勘测 |

## 六、五个坑

1. **POE 按稳态算**
   现象：上电瞬间几个口反复重启。
   怎么避免：按峰值 ×1.5–1.8 + 20% 余量。

2. **两个 AP 用不同 SSID**
   现象：一走就断。
   怎么避免：统一 SSID + 统一安全。

3. **漫游跨网段**
   现象：切换即换 IP，视频会议断。
   怎么避免：同一 VLAN 或做隧道。

4. **访客与办公同 VLAN**
   现象：访客能扫内网。
   怎么避免：VLAN 隔离 + 端口隔离。

5. **摄像头与办公混用**
   现象：一个中毒终端横向到摄像头。
   怎么避免：摄像头独立 VLAN + 禁互访。

## 七、本章要点与练习

**要点**

- 接入层四件事：供电、覆盖、隔离、认证；
- POE 要按峰值算并留 20% 余量；
- 端口隔离 = 同网段不互访，VLAN 隔离 = 不同广播域；
- 漫游不断线要求同 SSID、同 VLAN、开 11r/k/v；
- 摄像头与访客必须独立隔离。

**练习**

1. 用 `poe_budget.py` 算你环境的总功率，判断是否够。
2. 造三个终端，开启 `isolated`，验证"互不通但能到网关"。
3. 给一个"走动掉线"的场景写出三条检查项。
4. 写出访客网络的三条隔离要求。
5. 为什么摄像头要单独 VLAN？给出两条理由。
