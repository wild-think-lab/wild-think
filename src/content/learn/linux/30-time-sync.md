---
title: 第 30 章 · 时间同步服务：chrony 从装到校准（手把手）
module: 进阶篇
summary: 一步一步装 chrony、选时间源、校时区，用 chronyc 看懂偏差；讲清时间不准会引发的四类故障。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **系统**：Rocky Linux 9 / Ubuntu 22.04 及以上，能 `sudo`
- **网络**：能访问软件源（内网源也行）
- **前置章节**：第 2 章（弄一台能随便折腾的机器）、第 6 章（软件包管理）

**两条路线，任选一条**：

- **路线 A（推荐，本章按这条写）**：裸机或虚拟机，用 `dnf`/`apt` 直接装服务，`systemctl` 管理。
- **路线 B（用容器练）**：先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker，用 `docker run` 起同样的服务。**注意：容器里没有 systemd**，凡是 `systemctl` 的步骤要改成 `docker run`/`docker restart`，本章会逐处标注。

> 不会 Docker 不影响学习：路线 A 是主线，路线 B 只是给已有 Docker 的人省事。

## 一、先弄懂：服务器为什么必须对时

**一句话**：时间是服务器之间"讲道理的依据"。两台机器差 3 分钟，日志就对不上；差 5 分钟，TLS 证书校验失败；差 1 分钟，数据库主从复制可能报错；Kubernetes 节点时间漂移会让证书与 token 失效。

**关键概念**：

| 概念 | 说明 |
| --- | --- |
| UTC 与本地时区 | 系统内部按 UTC 走，`Asia/Shanghai` 只是显示偏移 +8 |
| 时间源（source） | 上游 NTP 服务器，`chronyc sources` 里的那些 IP/域名 |
| 偏移（offset） | 本机与上游的差值，越小越好，正常在毫秒级 |
| 漂移（skew） | 本机晶振走快走慢的固有误差，chrony 会持续补偿 |
| 阶跃（step）与微调（slew） | 偏差大时直接跳变，偏差小时慢慢追 |

**为什么用 chrony 不用 ntpd**：chrony 收敛更快、对虚拟机与断续网络更友好，RHEL/CentOS 8+ 默认就是它。`ntpdate` 已弃用，别再写进脚本。

## 二、动手：一步一步校准

### 第 1 步：装并设开机自启

```bash
dnf install -y chrony
# Ubuntu：apt install -y chrony
systemctl enable --now chronyd
systemctl status chronyd --no-pager | head -5
# 预期：active (running)
chronyc tracking
# 预期：Reference ID、System time（偏差）等字段都有值，不是全 0
```

### 第 2 步：设时区（这一步经常被忘）

```bash
timedatectl
# 预期：Time zone: Asia/Shanghai (CST, +0800)；若显示 UTC，执行下一条
timedatectl set-timezone Asia/Shanghai
timedatectl | grep -E 'Time zone|System clock synchronized|NTP service'
# 预期：Asia/Shanghai、synchronized: yes、NTP service: active
date
# 预期：与你的手机时间一致（差几秒内）
```

**注意**：改时区不会改时间点，只改显示。日志里出现 `+0000` 说明时区还是 UTC，排查跨机器问题时会被坑。

### 第 3 步：选时间源

```bash
grep -E '^(pool|server)' /etc/chrony.conf
# 默认：pool 2.pool.ntp.org iburst
```

国内机器建议换成国内源，减少丢包导致的抖动（改 `/etc/chrony.conf`，把默认 pool 注释掉）：

```text
server ntp.aliyun.com iburst
server time1.cloud.tencent.com iburst
server cn.pool.ntp.org iburst
```

`iburst` 表示启动时快速发一组包，缩短首次同步时间；不加可能要等几分钟才开始校准。

```bash
systemctl restart chronyd
chronyc sources -v
# 预期：每个源一行，行首 ^* 表示当前选中的源，^+ 表示备选，^? 表示不可达
```

### 第 4 步：放行 NTP 出站（内网自建时间源时才需要入站）

```bash
# 客户端只需能出 UDP 123，一般防火墙默认允许出站
# 若本机作为内网时间源给别的机器用：
firewall-cmd --permanent --add-service=ntp
firewall-cmd --reload
firewall-cmd --list-services
```

### 第 5 步：看懂偏差，判断"到底同没同步"

```bash
chronyc tracking
# 关键字段：
#   System time  : 0.000123 seconds fast of NTP time   ← 当前偏差，几毫秒内很好
#   Last offset  : +0.000087 seconds                   ← 上次校准修正量
#   RMS offset   : 0.000412 seconds                    ← 长期波动，越小越稳
#   Leap status  : Normal                              ← 异常时这里会提示
chronyc sources
# 预期：至少一个 ^* 源，且 Reach 为 377（八进制，全 1 表示最近 8 次都收到）
```

如果 `System time` 达到秒级且长时间不收敛，说明出站 123 被封或源不可达——先 `chronyc sources` 看是不是全是 `^?`。

### 第 6 步：处理"偏差太大，chrony 不敢跳"

chrony 默认对超过 1000 秒的偏差只做缓慢追赶，甚至拒绝调整（防止时间被恶意拉走）。新装的虚拟机常见这种情况：

```bash
# 允许启动时前三次校正直接阶跃
grep makestep /etc/chrony.conf
# 默认：# makestep 1.0 3
# 取消注释后：
sed -i 's/^# *makestep 1.0 3/makestep 1.0 3/' /etc/chrony.conf
systemctl restart chronyd
chronyc makestep
# 预期：200 OK，立即校正一次
chronyc tracking | grep 'System time'
# 预期：偏差回到毫秒级
```

### 第 7 步：验证"重启后依然准"

```bash
systemctl is-enabled chronyd
# 预期：enabled
# 重启机器后
timedatectl | grep synchronized
# 预期：System clock synchronized: yes
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `chronyc sources` 全是 `^?` | 出站 UDP 123 被封 / 域名解析失败 | `ping ntp.aliyun.com`、`chronyc sources -v` 的 Reach |
| 时间差好几分钟且不变 | 偏差超阈值，chrony 只慢速追 | `chronyc tracking` 的 System time，必要时 `makestep` |
| 日志时间显示为 UTC | 时区没设 | `timedatectl` |
| 重启后又漂了 | 服务没 enable，或容器内没权限改时钟 | `systemctl is-enabled chronyd` |
| 虚拟机时间越跑越偏 | 宿主机时间不准 / 未装 guest 工具 | 宿主机对时、`chronyc tracking` 的 skew |
| 自建时间源没人能同步 | 防火墙未放行 123/udp | `firewall-cmd --list-services` |

## 四、五个坑

1. **只改时区不对时**
   现象：显示时间对了，但和别的机器差几分钟。
   原因：时区只改显示，不改时钟。
   怎么避免：`timedatectl` 看 `synchronized`，用 `chronyc tracking` 看真实偏差。

2. **在脚本里用 `ntpdate`**
   现象：报命令不存在，或校时把时间跳错。
   原因：`ntpdate` 已弃用，且会与 chronyd 抢时钟。
   怎么避免：统一用 `chronyc makestep`。

3. **容器里跑 chronyd**
   现象：容器里时间怎么都不同步。
   原因：容器共享宿主时钟且通常无 CAP_SYS_TIME。
   怎么避免：宿主对时，容器跟随。

4. **偏差大却不配 makestep**
   现象：`tracking` 显示偏差几小时，一周都追不回来。
   原因：chrony 对大幅偏差默认拒绝阶跃。
   怎么避免：明确 `makestep 1.0 3`，并手动 `chronyc makestep` 一次。

5. **内网只配一个时间源**
   现象：那个源一挂，全网时间开始漂。
   原因：单点。
   怎么避免：至少 3 个源（`server`/`pool` 多行），或两台内网源互备。

## 五、本章要点与练习

**要点**

- 时间不准会连带日志、证书、主从、集群四类故障，先对时再排障。
- 时区管显示，chrony 管时钟，两件事分开做。
- 看 `chronyc sources`（能不能连上）与 `chronyc tracking`（差多少）。
- 大幅偏差要 `makestep`，否则永远追不上。
- 时间源至少三个，避免单点。

**练习**

1. 把 `chrony.conf` 里的源改成一个不存在的域名，重启后观察 `sources` 变成 `^?`，再改回来验证恢复。
2. 用 `timedatectl set-timezone UTC` 切换时区，对比 `date` 与 `date -u` 的输出差异，说明日志里为什么会出现两种时间。
3. 写一句话：如果你的 MySQL 主从报错里出现时间相关的告警，你会先查哪三个命令。
