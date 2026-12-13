---
title: 高可用：VRRP、双机与"切换后为什么不恢复"（手把手）
module: 熟练篇
summary: 双机热备靠虚拟网关与心跳选举主备，讲清抢占、状态同步、脑裂与回切。本章用 keepalived 在两台虚机（或 netns 模拟）上跑通"主备切换 + 抢占 + 回切"，并故意制造脑裂看清后果。
minutes: 195
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 不需要真硬件**：keepalived 在 RHEL 系是 `keepalived` 包，Ubuntu/Debian 也是 `keepalived`。**没有两台机器也能做**：用两个 netns 模拟主备，也能跑通 VRRP 选举（需要在同一广播域）。

| 系统 | 装 keepalived | 说明 |
| --- | --- | --- |
| Rocky 9/8 | `dnf install -y keepalived` | 推荐 |
| CentOS 7 | `yum install -y keepalived` | 已 EOL |
| Ubuntu | `apt install -y keepalived` | 推荐 |
| Debian | `apt install -y keepalived` | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| keepalived | VRRP |
| 两个 netns 或两台机 | 主备 |
| tcpdump | 看 VRRP 通告 |

```bash
command -v keepalived || echo "缺 keepalived，按上表安装"
mkdir -p ~/cn-lab/net08 && cd ~/cn-lab/net08
# 预期：keepalived -v 有输出
```

## 一、先弄懂：虚拟网关与心跳

### 三个角色

| 角色 | 职责 |
| --- | --- |
| MASTER | 持有 VIP，转发 |
| BACKUP | 待命，收通告 |
| VIP | 客户端看到的网关地址 |

### 两个机制

```text
选举：优先级高者为 MASTER，相同则比 IP 大者
通告：MASTER 周期性发 VRRP 通告（默认 1s）
失联：BACKUP 超过 3×advert_int + skew 未收到通告 → 抢占为 MASTER
```

### 三个"切换后不恢复"的原因

| 原因 | 表现 |
| --- | --- |
| 抢占被关 | 主恢复后不回切 |
| 状态不同步 | 切换后会话丢失/数据旧 |
| 脑裂 | 两边都是 MASTER，VIP 冲突 |

## 二、动手 A：两个 netns 跑通 VRRP

### 第 1 步：造共享广播域

```bash
sudo ip link add br-ha type bridge
sudo ip link set br-ha up
for i in 1 2; do
  sudo ip netns add ha$i
  sudo ip link add h$i type veth peer name h$i-br
  sudo ip link set h$i netns ha$i
  sudo ip link set h$i-br master br-ha
  sudo ip link set h$i-br up
  sudo ip netns exec ha$i ip link set lo up
  sudo ip netns exec ha$i ip addr add 10.80.0.1$i/24 dev h$i
  sudo ip netns exec ha$i ip link set h$i up
done
sudo ip netns exec ha1 ping -c 2 10.80.0.12
# 预期：通
```

> keepalived 在 netns 里默认会因缺少 `ip_vs`/权限报警；如果跑不起来，请换成两台虚机（更贴近生产）。下面配置两边通用。

### 第 2 步：写主备配置

```bash
mkdir -p /tmp/ka
cat > /tmp/ka/keepalived-master.conf <<'CONF'
global_defs {
  router_id HA1
  enable_script_security
}
vrrp_script chk_http {
  script "/usr/bin/curl -sf -m 2 http://127.0.0.1:18080/ || exit 1"
  interval 2
  weight -30
  fall 2
  rise 2
}
vrrp_instance VI_1 {
  state MASTER
  interface eth0
  virtual_router_id 51
  priority 150
  advert_int 1
  preempt_delay 30
  authentication { auth_type PASS; auth_pass ChangeMe2026 }
  virtual_ipaddress { 10.80.0.100/24 }
  track_script { chk_http }
}
CONF
sed 's/MASTER/BACKUP/; s/priority 150/priority 100/; s/HA1/HA2/' /tmp/ka/keepalived-master.conf > /tmp/ka/keepalived-backup.conf
grep -E 'state|priority' /tmp/ka/*.conf
# 预期：主 150/MASTER，备 100/BACKUP
```

| 参数 | 含义 | 建议 |
| --- | --- | --- |
| `virtual_router_id` | 同一组必须一致 | 1–255 不冲突 |
| `priority` | 高者为主 | 差 ≥20 便于观测 |
| `advert_int` | 通告间隔 | 1s |
| `preempt_delay` | 回切延迟 | 防抖动频繁切换 |
| `track_script` | 健康检查 | 失败降权 |

### 第 3 步：启动并验证 VIP 归属

```bash
# 在真机上（两台）分别执行
# systemctl enable --now keepalived
# 检查
# ip -br addr show eth0 | grep 10.80.0.100
# journalctl -u keepalived -n 20 --no-pager | grep -E 'MASTER|BACKUP|VRRP'
echo "MASTER 上应能看到 VIP 10.80.0.100；BACKUP 上不应有"
# 预期：VIP 只在主上
```

### 第 4 步：抓 VRRP 通告

```bash
sudo timeout 5 tcpdump -i any -n proto 112 > vrrp.txt 2>&1 &
sleep 4
wc -l vrrp.txt; head -3 vrrp.txt
# 预期：每秒一条 VRRP 通告（proto 112）
```

| 现象 | 结论 |
| --- | --- |
| 每秒一条 | 正常 |
| 完全没通告 | 组播被防火墙/交换机拦截 |
| 两边都在发 | 脑裂 |

## 三、动手 B：切换、抢占与回切

### 第 1 步：模拟主故障

```bash
# 真机：在主上停服务
# systemctl stop keepalived
# 或在主上把健康检查打挂：停掉 18080 服务
echo "停掉主上的 keepalived → BACKUP 应在 3–4 秒内接管 VIP"
# 预期：备上出现 VIP，业务恢复
```

### 第 2 步：验证"抢占被关就不回切"

```bash
sed -i 's/^  preempt_delay.*/  nopreempt/' /tmp/ka/keepalived-backup.conf
grep nopreempt /tmp/ka/keepalived-backup.conf
echo "配置 nopreempt 后：主恢复也不会自动回切，需人工切换"
# 预期：理解 nopreempt 的语义
```

| 配置 | 行为 |
| --- | --- |
| 默认（preempt） | 主恢复即回切 |
| `nopreempt` | 谁先起谁是主，不回切 |
| `preempt_delay 30` | 恢复后等 30s 再回切 |

### 第 3 步：故意造脑裂

```bash
cat > split_brain.md <<'MD'
# 脑裂复现（实验环境）
1 两台都写 state MASTER、priority 150
2 断开两者之间的链路（或防火墙拦 proto 112）
3 两边都认为自己是主，都配上 VIP
4 现象：客户端时通时断、ARP 冲突、连接被 RST
5 处置：断开其中一台的 VIP，恢复心跳后重新选举
MD
cat split_brain.md
# 预期：理解"心跳必须独立且可靠"
```

### 第 4 步：防脑裂三招

| 招 | 说明 |
| --- | --- |
| 独立心跳链路 | 与业务口分离 |
| 仲裁（ping 网关/第三方） | 失联时主动降级 |
| `unicast_peer` | 组播被禁时改单播 |

```bash
cat >> /tmp/ka/keepalived-master.conf <<'CONF'
# 单播心跳示例（追加到 vrrp_instance 内）
# unicast_src_ip 10.80.0.11
# unicast_peer { 10.80.0.12 }
CONF
tail -4 /tmp/ka/keepalived-master.conf
# 预期：知道怎么写单播
```

### 第 5 步：状态同步（真正的高可用）

```text
只切 VIP ≠ 高可用。还要：
  会话/连接跟踪同步（conntrackd）
  数据同步（数据库主从/共享存储）
  应用无状态化或会话外置（Redis）
```

| 层 | 同步方式 |
| --- | --- |
| 网络 | conntrackd |
| 会话 | Redis / sticky |
| 数据 | 主从复制 |
| 文件 | 共享存储/rsync |

## 四、动手 C：排障与验收

### 第 1 步：切换后不恢复的四种排查

| 现象 | 先查 |
| --- | --- |
| VIP 不在任何一台 | keepalived 未起 / 配置语法错 |
| 两台都有 VIP | `virtual_router_id` 冲突或脑裂 |
| 切换后连不上 | 后端服务未起 / ARP 未更新 |
| 回切不生效 | `nopreempt` |
| 频繁切换 | 健康检查阈值太敏感 |

```bash
# 语法检查（真机）
# keepalived -t -f /etc/keepalived/keepalived.conf
echo "先 -t 验配置，再启动，避免配置错误导致 VIP 漂移"
```

### 第 2 步：切换演练记录

```bash
cat > ha_drill.md <<'MD'
# 切换演练记录
- 时间 / 执行人
- 切换方式：停 keepalived / 停业务 / 断链路
- 检测时间：__ 秒（目标 ≤ 3s）
- VIP 漂移：__ 秒
- 业务恢复：__ 秒（目标 ≤ 30s）
- 数据一致性：抽查 __ 条，差异 __ 条
- 回切：__ 秒
- 遗留问题：
MD
cat ha_drill.md
# 预期：七项可量化
```

### 第 3 步：验收清单

```bash
cat > ha_check.md <<'MD'
- [ ] 心跳链路独立
- [ ] virtual_router_id 全网唯一
- [ ] 健康检查覆盖真实业务（不是只 ping）
- [ ] 防脑裂（独立心跳 / 仲裁 / 单播）
- [ ] 状态同步（会话/数据）
- [ ] 切换与回切都演练过
- [ ] 监控告警：VIP 漂移、切换次数
- [ ] 文档：谁切换、怎么切、怎么回滚
MD
cat ha_check.md
# 预期：八项
```

### 第 4 步：清理

```bash
for i in 1 2; do sudo ip netns del ha$i 2>/dev/null; done
sudo ip link del br-ha 2>/dev/null
rm -rf /tmp/ka
echo cleaned
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 无 VIP | keepalived 未起/配置错 | `keepalived -t` |
| 两 VIP 冲突 | 脑裂 / vrid 冲突 | `tcpdump proto 112` |
| 切换很慢 | advert/阈值 | `advert_int`、`fall` |
| 切完业务不通 | 后端/ARP | 服务状态、`ip neigh` |
| 频繁切换 | 健康检查抖动 | 加大 `fall` |
| 主恢复不回切 | `nopreempt` | 配置 |

## 六、五个坑

1. **只切 VIP 不切数据**
   现象：切过去数据是旧的。
   怎么避免：状态同步。

2. **心跳与业务同链路**
   现象：链路断了两台都成主。
   怎么避免：独立心跳。

3. **健康检查只 ping**
   现象：进程死了但 ping 通，不切换。
   怎么避免：检查真实业务端口。

4. **`virtual_router_id` 撞车**
   现象：跨网段互相抢。
   怎么避免：全局登记 vrid。

5. **从没演练**
   现象：真切换时手忙脚乱。
   怎么避免：季度演练 + 记录。

## 七、本章要点与练习

**要点**

- VRRP 靠优先级选举 + 周期通告；
- `preempt_delay` 防抖，`nopreempt` 禁止回切；
- 脑裂必须靠独立心跳/仲裁防；
- 高可用 = VIP + 会话 + 数据三层同步；
- 切换与回切都要演练并量化。

**练习**

1. 用两个 netns 或两台虚机跑通主备，抓 VRRP 通告。
2. 停掉主，记录检测与恢复时间。
3. 配置 `nopreempt`，验证主恢复后不回切。
4. 写出防脑裂的三条措施。
5. 用 `ha_drill.md` 完成一次演练记录。
