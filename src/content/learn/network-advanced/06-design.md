---
title: 设计：一张小型网络该怎么规划（手把手）
module: 熟练篇
summary: 规划一张小型网络先从设备角色与规模清单出发，再定网段、VLAN、地址分配、出口冗余与命名规范。本章带你用一份可执行清单把 50 人办公室从零规划到可交付，并用脚本校验地址规划是否冲突。
minutes: 190
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 不需要真实设备**：本章产出是**表格 + 校验脚本**，只需 Python 3；如果你有虚机，可以用 netns 验证规划出的网段可达性。



### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一张纸或表格 | 记录规划 |
| Python 3 | 校验网段冲突 |
| 需求方联系方式 | 确认人数与业务 |

```bash
python3 -V; mkdir -p ~/cn-lab/net06 && cd ~/cn-lab/net06
# 预期：Python 3.9+
```


### 装法与发行版差异（抓包与防火墙）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 抓包 | `yum install -y tcpdump` | `dnf install -y tcpdump` | `apt install -y tcpdump` | 同 Ubuntu |
| 桥接/VLAN | `yum install -y bridge-utils`（`brctl` 已弃用，优先 `ip link`） | `dnf install -y bridge-utils` | `apt install -y bridge-utils` | 同 Ubuntu |
| 防火墙 | `yum install -y nftables`；或继续用 firewalld | `dnf install -y nftables` | `apt install -y nftables`；或 `ufw` | `apt install -y nftables` |
| 路由查看 | `ip route`（iproute 自带） | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 自带的内核与 nft 版本较旧，部分 `nft` 语法（如 `inet` 家族的某些表达式）不支持，遇到就退回 `iptables` 写等价规则；Ubuntu 20.04 之后默认 `iptables` 是 nft 后端，看到 `iptables-nft` 属正常。

## 一、先弄懂：设计从清单开始，不从设备开始

### 第一步永远是清单

| 清单 | 要问出什么 |
| --- | --- |
| 人 | 多少人、几年后多少人 |
| 设备 | 有线多少口、无线多少 AP、摄像头/NVR |
| 业务 | 办公/研发/测试/访客/生产，是否要隔离 |
| 出口 | 几条宽带、是否需要固定 IP、要不要双线 |
| 服务 | 是否自建 DNS/DHCP/文件服务器 |
| 合规 | 是否涉及等保/行业监管 |

### 三个"先定"

| 先定 | 为什么 |
| --- | --- |
| 网段规划 | 后改成本高 |
| VLAN 划分 | 隔离与广播域 |
| 命名规范 | 设备一多就乱 |

### 地址规划原则

```text
1 按业务分大段，每业务一个 /24，留 2 倍余量
2 网关统一取 .1，服务器段取 .10–.99，DHCP 池取 .100–.200
3 管理地址单独一段（带外/带内）
4 互联地址用 /30 或 /31，单独段
5 保留段写进文档，禁止随意占用
```

## 二、动手 A：按清单定网段

### 第 1 步：写需求清单

```bash
cat > requirements.md <<'MD'
# 需求清单（示例：50 人办公室）
- 人数：50，3 年内 ≤ 80
- 有线：办公工位 60 口、会议室 8 口
- 无线：2 个 AP，员工 + 访客
- 业务分区：办公、研发、访客、运维管理、服务器
- 出口：1 条 500M 宽带 + 1 条备用 200M
- 自建服务：DHCP、内网 DNS、文件服务器、监控 NVR
- 合规：无等保要求，但需审计上网日志 6 个月
MD
cat requirements.md
# 预期：七类信息齐全
```

### 第 2 步：定网段表

```bash
cat > plan.md <<'MD'
# 网段与 VLAN 规划（10.20.0.0/16 内）
| VLAN | 名称 | 网段 | 网关 | 用途 | 备注 |
| --- | --- | --- | --- | --- | --- |
| 10 | OFFICE | 10.20.10.0/24 | .1 | 办公终端 | DHCP .100–.200 |
| 20 | RD | 10.20.20.0/24 | .1 | 研发 | 静态为主 |
| 30 | SERVER | 10.20.30.0/24 | .1 | 服务器 | .10–.99 静态 |
| 40 | MGMT | 10.20.40.0/24 | .1 | 网络设备管理 | 仅运维可进 |
| 50 | GUEST | 10.20.50.0/24 | .1 | 访客无线 | 仅出网 |
| 60 | VOICE | 10.20.60.0/24 | .1 | IP 电话（预留） | — |
| 99 | TRANSIT | 10.20.99.0/30 | — | 出口互联 | 与运营商/防火墙 |
MD
cat plan.md
# 预期：七个 VLAN，含管理段与互联段
```

| 段 | 分配规则 |
| --- | --- |
| `.1` | 网关 |
| `.2–.9` | 网络设备 |
| `.10–.99` | 服务器/打印机 |
| `.100–.200` | DHCP 池 |
| `.201–.250` | 预留 |
| `.251–.254` | 高可用/虚拟网关 |

### 第 3 步：设备与端口规划

```bash
cat > devices.md <<'MD'
# 设备角色
| 角色 | 型号/数量 | 说明 |
| --- | --- | --- |
| 出口防火墙/路由 | 1 | 双 WAN，做 NAT + 策略 |
| 核心交换机 | 1 | 三层，SVI 做网关 |
| 接入交换机 | 3 | 24 口 ×3，接终端与 AP |
| 无线 AP | 2 | 员工 SSID→VLAN10，访客→VLAN50 |
| 服务器 | 2 | 文件 + 内网 DNS |
| NVR | 1 | 摄像头独立 VLAN（可加 VLAN70） |

# 端口约定
- 接入交换机上行口 → Trunk（放行 10,20,30,40,50）
- AP 口 → Trunk（10,50）
- 服务器口 → Access 30
- 管理口 → Access 40（独立物理口更佳）
MD
cat devices.md
# 预期：角色与端口约定清晰
```

## 三、动手 B：用脚本校验规划

### 第 1 步：检查网段是否重叠

```bash
cat > check_plan.py <<'PY'
import ipaddress, sys

nets = [
    ('OFFICE', '10.20.10.0/24'),
    ('RD', '10.20.20.0/24'),
    ('SERVER', '10.20.30.0/24'),
    ('MGMT', '10.20.40.0/24'),
    ('GUEST', '10.20.50.0/24'),
    ('VOICE', '10.20.60.0/24'),
    ('TRANSIT', '10.20.99.0/30'),
]

bad = 0
parsed = [(n, ipaddress.ip_network(c, strict=False)) for n, c in nets]
for i in range(len(parsed)):
    for j in range(i + 1, len(parsed)):
        n1, a = parsed[i]; n2, b = parsed[j]
        if a.overlaps(b):
            print(f'❌ 重叠: {n1}({a}) 与 {n2}({b})'); bad += 1

total = sum(n.num_addresses for _, n in parsed)
print(f'共 {len(parsed)} 个网段，地址总量 {total}')
for name, n in parsed:
    usable = n.num_addresses - 2 if n.prefixlen < 31 else n.num_addresses
    print(f'{name:<9}{str(n):<18}可用 {usable:>4}')
sys.exit(1 if bad else 0)
PY
python3 check_plan.py; echo "退出码=$?"
# 预期：无重叠，退出码 0
```

### 第 2 步：检查地址占用是否越界

```bash
cat > check_hosts.py <<'PY'
import ipaddress

def check(net, hosts):
    n = ipaddress.ip_network(net, strict=False)
    ok = True
    for name, ip in hosts:
        a = ipaddress.ip_address(ip)
        if a not in n:
            print(f'❌ {name} {ip} 不在 {net} 内'); ok = False
            continue
        if a == n.network_address or a == n.broadcast_address:
            print(f'❌ {name} {ip} 是网络/广播地址'); ok = False
    if ok:
        print(f'✅ {net} 下 {len(hosts)} 个地址全部合法')
    return ok

check('10.20.30.0/24', [
    ('gw', '10.20.30.1'), ('dns', '10.20.30.10'), ('file', '10.20.30.11'),
    ('nvr', '10.20.30.12'), ('printer', '10.20.30.20'),
])
check('10.20.30.0/24', [('bad', '10.20.31.10')])
PY
python3 check_hosts.py
# 预期：一组通过，故意越界的报错
```

### 第 3 步：生成 DHCP 池与保留

```bash
cat > dhcp_plan.py <<'PY'
import ipaddress

net = ipaddress.ip_network('10.20.10.0/24')
gw = '10.20.10.1'
pool_start, pool_end = '10.20.10.100', '10.20.10.200'
reserved = ['10.20.10.2', '10.20.10.3', '10.20.10.10']  # 交换机/AP/打印机

print(f'网段 {net}  网关 {gw}')
print(f'DHCP 池 {pool_start} – {pool_end}（{int(ipaddress.ip_address(pool_end)) - int(ipaddress.ip_address(pool_start)) + 1} 个）')
print('静态保留:', ', '.join(reserved))
# 冲突检查
lo, hi = int(ipaddress.ip_address(pool_start)), int(ipaddress.ip_address(pool_end))
clash = [r for r in reserved if lo <= int(ipaddress.ip_address(r)) <= hi]
print('池内冲突:', clash or '无')
PY
python3 dhcp_plan.py
# 预期：明确池范围与保留，冲突为空
```

| 校验项 | 通过标准 |
| --- | --- |
| 网段不重叠 | `overlaps` 全 False |
| 主机在段内 | 非网络/广播地址 |
| 保留不落池内 | 冲突为空 |
| 网关唯一 | 每段一个 `.1` |

## 四、动手 C：出口、冗余与命名

### 第 1 步：出口与 NAT 规划

```bash
cat > egress.md <<'MD'
# 出口规划
- 主线路 500M：默认路由 metric 10
- 备线路 200M：默认路由 metric 20（浮动）
- 健康检查：每 10s ping 运营商网关，连续 3 次失败切换
- SNAT：内网所有 VLAN 出网统一走防火墙出口地址
- 入方向：仅放行必要端口，其余默认拒绝
- 日志：上网日志保留 6 个月（合规要求）
MD
cat egress.md
# 预期：主备 + 健康检查 + NAT + 默认拒绝
```

### 第 2 步：冗余要点

| 层次 | 冗余做法 |
| --- | --- |
| 电源 | 核心交换机双电源 |
| 上行 | 双上行到核心（LACP 或 STP） |
| 出口 | 双 WAN + 浮动路由 |
| 网关 | VRRP/双机热备（可选） |
| 配置 | 每次变更前导出配置 |

### 第 3 步：命名与文档规范

```bash
cat > naming.md <<'MD'
# 命名规范
设备：<站点>-<角色><序号>   例：BJ-CORE01、BJ-ACC03、BJ-FW01
接口描述：<对端设备>-<对端口>  例：to-BJ-CORE01-Gi1/0/1
VLAN：业务缩写 + ID           例：OFFICE-10
IP 备注：用途 + 责任人        例：file-server / 水野亚美
文档：plan.md（网段）、devices.md（设备）、egress.md（出口）、changes.md（变更）
MD
cat naming.md
# 预期：四类命名 + 四份文档
```

### 第 4 步：交付清单（上线前）

```bash
cat > handover.md <<'MD'
## 交付清单
- [ ] 网段表（含保留段）
- [ ] VLAN 与端口对应表
- [ ] 设备清单与固件版本
- [ ] 出口配置与 NAT 规则
- [ ] 防火墙策略（默认拒绝 + 白名单）
- [ ] DHCP/DNS 配置
- [ ] 监控项（链路、丢包、温度、会话数）
- [ ] 备份：配置文件已导出并异地存放
- [ ] 变更记录与回滚方案
- [ ] 运维手册（谁负责、怎么报障）
MD
cat handover.md
# 预期：十项，缺一项不算交付
```

### 第 5 步：用 netns 验证规划的一段

```bash
sudo ip netns add d1 2>/dev/null && sudo ip netns del d1 && {
  echo "可选用 netns 验证 VLAN10 与 VLAN20 隔离："
  echo "  参照第 01 章 bridge + vlan_filtering 的做法，把 10.20.10.0/24 与 10.20.20.0/24 放到不同 VID"
}
# 预期：给出验证路径，确认规划可落地
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 地址冲突 | 规划未校验 | `check_plan.py` |
| 地址不够用 | 未留余量 | 网段容量表 |
| 访客能访问内网 | VLAN/策略未隔离 | 策略与 ACL |
| 出口单点 | 无双 WAN | `egress.md` |
| 设备命名混乱 | 无规范 | `naming.md` |
| 故障找不到人 | 无运维手册 | `handover.md` |

## 六、五个坑

1. **从买设备开始设计**
   现象：买回来才发现口不够/不够隔离。
   怎么避免：先清单后设备。

2. **网段随手划**
   现象：后期冲突、无法聚合。
   怎么避免：连续分配 + 留余量。

3. **管理段和业务段混用**
   现象：一台终端中毒影响管理。
   怎么避免：独立 MGMT VLAN。

4. **只做单出口**
   现象：宽带故障全公司断网。
   怎么避免：双 WAN + 浮动路由。

5. **没有文档**
   现象：换人即失控。
   怎么避免：四份文档 + 变更记录。

## 七、本章要点与练习

**要点**

- 设计从清单开始：人、设备、业务、出口、服务、合规；
- 先定网段、VLAN、命名，再选设备；
- 地址分配有固定规则（.1 网关、.10–.99 静态、.100+ DHCP）；
- 用脚本校验重叠与越界，比人眼看可靠；
- 交付要有清单，含备份与回滚。

**练习**

1. 按 80 人规模重做 `plan.md`，留够余量。
2. 用 `check_plan.py` 校验你的网段，故意造一个重叠看能否发现。
3. 给访客网络写出"仅出网、不能访问内网"的策略要点。
4. 设计双 WAN 浮动路由的 metric 与健康检查参数。
5. 用 `handover.md` 给一个真实小网络做交付自评。
