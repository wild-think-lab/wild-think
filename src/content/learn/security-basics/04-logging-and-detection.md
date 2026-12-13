---
title: 日志与检测：出了事多久能知道（手把手）
module: 入门篇
summary: 从"被登录了 11 天才发现"讲起，先讲清"该留哪些日志、留多久、集中到哪"，再动手开启关键审计、用脚本识别四类异常信号（爆破、异常时段登录、提权、异常外连），并算出你的平均发现时间。
minutes: 170
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 需要 root**：`auditd` 在 RHEL 系默认安装，Debian 系需 `apt install auditd`；日志路径两系不同（RHEL：`/var/log/secure`，Debian：`/var/log/auth.log`）。

| 系统 | 认证日志 | 装 auditd |
| --- | --- | --- |
| Rocky 9/8 | `/var/log/secure` | 自带 |
| CentOS 7 | `/var/log/secure` | 自带 |
| Ubuntu | `/var/log/auth.log` | `apt install -y auditd` |
| Debian 12 | `/var/log/auth.log` | `apt install -y auditd` |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| root | 看审计日志 |
| 一台机器 | 实验 |
| 30 分钟 | 观察窗口 |

```bash
id -u; ls /var/log/secure /var/log/auth.log 2>/dev/null; systemctl is-active auditd 2>/dev/null || echo "auditd 未运行"
mkdir -p ~/cn-lab/sec4 && cd ~/cn-lab/sec4
# 预期：能看到认证日志路径与 auditd 状态
```

### 装法与发行版差异（审计 / 防火墙 / 完整性校验）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 审计 | `yum install -y audit`，`systemctl enable --now auditd` | `dnf install -y audit` | `apt install -y auditd`，`systemctl enable --now auditd` | 同 Ubuntu |
| 防火墙 | firewalld：`firewall-cmd --add-port=8080/tcp --permanent` | firewalld 同上 | ufw：`ufw allow 8080/tcp` | nftables：`nft add rule inet filter input tcp dport 8080 accept` |
| 文件完整性 | `yum install -y aide` | `dnf install -y aide` | `apt install -y aide` | 同 Ubuntu |
| 加固检查 | `yum install -y openscap-scanner` | `dnf install -y openscap-scanner` | `apt install -y libopenscap8` | 同 Ubuntu |

> **EOL 坑**：CentOS 7 的 firewalld 版本较老，`--add-rich-rule` 部分语法不支持；Ubuntu 默认没开 ufw，`ufw status` 显示 `inactive` 时要先 `ufw enable`，否则规则不生效。

## 一、先弄懂：日志三问

### 三问

| 问 | 答法 |
| --- | --- |
| 留什么 | 认证、提权、关键文件变更、网络连接、应用错误 |
| 留多久 | 热 30 天可查，冷 180 天合规 |
| 放哪里 | 集中存储，本机只做缓冲 |

### 必留的五类

| 类 | 来源 | 用途 |
| --- | --- | --- |
| 登录 | sshd、console | 谁进来了 |
| 提权 | sudo、su | 谁变 root |
| 账号变更 | useradd/usermod | 谁加了后门账号 |
| 关键文件 | auditd watch | 配置被改 |
| 外连 | 防火墙/conntrack | 数据外传 |

### 四类异常信号

| 信号 | 特征 |
| --- | --- |
| 口令爆破 | 同 IP 短时间大量 Failed |
| 异常时段登录 | 凌晨 3 点从非常用 IP 登录成功 |
| 提权异常 | 非运维账号执行 sudo |
| 异常外连 | 服务器主动连陌生 IP/端口 |

### 发现时间的算法

```text
MTTD = 从"事件发生"到"有人知道"的平均时长
多数团队的 MTTD 是"天"级，因为没人看日志
把 MTTD 压到小时级，靠的是"自动规则 + 有人接"
```

## 二、动手 A：把该留的日志打开

### 第 1 步：确认认证日志正在写

```bash
LOG=/var/log/secure; [ -f "$LOG" ] || LOG=/var/log/auth.log
echo "使用日志: $LOG"
tail -3 "$LOG" 2>/dev/null || echo "读不到（需 root 或日志未产生）"
echo "=== 登录成功记录 ==="
grep -c 'Accepted' "$LOG" 2>/dev/null || echo 0
echo "=== 登录失败记录 ==="
grep -c 'Failed password' "$LOG" 2>/dev/null || echo 0
# 预期：能看到两类计数
```

### 第 2 步：开启 auditd 关键规则

```bash
cat > /etc/audit/rules.d/cn-lab.rules <<'EOF'
# 监控关键账号文件变更
-w /etc/passwd -p wa -k identity
-w /etc/shadow -p wa -k identity
-w /etc/sudoers -p wa -k privilege
-w /etc/sudoers.d/ -p wa -k privilege
# 监控 SSH 配置
-w /etc/ssh/sshd_config -p wa -k sshd
# 记录提权执行
-a always,exit -F arch=b64 -S execve -F euid=0 -F auid>=1000 -k root_cmd
EOF
augenrules --load 2>/dev/null || service auditd restart 2>/dev/null || systemctl restart auditd 2>/dev/null || echo "加载失败，检查 auditd 是否安装"
auditctl -l 2>/dev/null | head -6
# 预期：能看到刚加的规则
```

| 规则 | 监控什么 |
| --- | --- |
| `-w file -p wa` | 文件写/属性变更 |
| `-k key` | 便于检索的标签 |
| `execve + euid=0` | root 执行的命令 |

### 第 3 步：制造一次变更并验证

```bash
touch /etc/sudoers.d/.cn-lab-test && rm -f /etc/sudoers.d/.cn-lab-test
sleep 1
ausearch -k privilege -ts recent 2>/dev/null | tail -10 || echo "无 ausearch 或无记录"
# 预期：能看到对 sudoers.d 的操作记录
```

## 三、动手 B：写四类异常检测规则

### 第 1 步：爆破检测

```bash
cat > detect.py <<'PY'
import re, collections, sys, os

LOG = '/var/log/secure' if os.path.exists('/var/log/secure') else '/var/log/auth.log'

def scan(path, top=5):
    fails = collections.Counter()
    ok = []
    pat_fail = re.compile(r'Failed password for (?:invalid user )?(\S+) from ([\d.]+)')
    pat_ok = re.compile(r'Accepted \S+ for (\S+) from ([\d.]+)')
    try:
        with open(path, errors='ignore') as f:
            for line in f:
                m = pat_fail.search(line)
                if m:
                    fails[m.group(2)] += 1
                m2 = pat_ok.search(line)
                if m2:
                    ok.append((m2.group(1), m2.group(2)))
    except PermissionError:
        print('需要 root 读取', path); return
    print('失败次数 Top:', fails.most_common(top))
    for ip, n in fails.most_common(3):
        if n >= 10:
            print(f'  ⚠️ ALERT 疑似爆破: {ip} 失败 {n} 次')
    print('最近成功登录:', ok[-3:])

scan(LOG)
PY
sudo python3 detect.py 2>/dev/null || python3 detect.py
# 预期：输出失败 Top 与成功登录；若你是 root 会有真实数据
```

| 阈值 | 建议 |
| --- | --- |
| 单 IP 5 分钟 ≥ 10 次失败 | 告警 |
| 单账号 10 分钟 ≥ 20 次 | 告警 + 临时锁 |
| 失败后紧跟成功 | 高危（可能已突破） |

### 第 2 步：异常时段与非常用 IP

```bash
cat > anomaly.py <<'PY'
import re, datetime, os, collections

LOG = '/var/log/secure' if os.path.exists('/var/log/secure') else '/var/log/auth.log'
pat = re.compile(r'^(\w{3}\s+\d+ \d{2}:\d{2}:\d{2}).*Accepted \S+ for (\S+) from ([\d.]+)')

rows = []
try:
    for line in open(LOG, errors='ignore'):
        m = pat.search(line)
        if m:
            rows.append((m.group(1), m.group(2), m.group(3)))
except PermissionError:
    print('需要 root')
    raise SystemExit

if not rows:
    print('无成功登录记录（本机可能无人登录）'); raise SystemExit

hours = collections.Counter(r[0].split()[2].split(':')[0] for r in rows)
print('登录小时分布:', dict(sorted(hours.items())))
ips = collections.Counter(r[2] for r in rows)
common = {ip for ip, n in ips.items() if n >= 2}
print('常见 IP:', common)
for t, user, ip in rows[-5:]:
    flag = '⚠️ 非常用IP' if ip not in common else ''
    night = '⚠️ 凌晨时段' if int(t.split()[2].split(':')[0]) in (1, 2, 3, 4, 5) else ''
    print(f'{t} {user:<10}{ip:<16}{flag}{night}')
PY
sudo python3 anomaly.py 2>/dev/null || python3 anomaly.py
# 预期：给出小时分布与非常用 IP 提示
```

### 第 3 步：提权与外连

```bash
echo "=== 非 root 提权记录 ==="
LOG=/var/log/secure; [ -f "$LOG" ] || LOG=/var/log/auth.log
grep -E 'sudo:.*COMMAND' "$LOG" 2>/dev/null | tail -5 || echo "无 sudo 记录"
echo "=== auditd 提权命令 ==="
ausearch -k root_cmd -ts today 2>/dev/null | grep -E 'exe=|comm=' | tail -5 || echo "无记录"
# 预期：能看到谁执行了什么命令
```

```bash
echo "=== 异常外连（当前连接） ==="
ss -tnp state established 2>/dev/null | awk 'NR>1 {print $5}' | sort | uniq -c | sort -rn | head -8
# 预期：列出已建立连接的远端地址，陌生 IP 需核对
```

| 信号 | 判据 |
| --- | --- |
| 服务器主动连陌生 443/80 | 可能是 C2 或数据外传 |
| 连非常见端口（4444/6667） | 高危 |
| 夜间大量外连 | 高危 |

## 四、动手 C：集中、保留与响应

### 第 1 步：集中化最小方案

| 方案 | 组成 | 适合 |
| --- | --- | --- |
| rsyslog 转发 | 各机 → 中心 rsyslog | 小规模 |
| Filebeat → ES/Loki | 采集 + 检索 | 中等 |
| 云日志服务 | 托管 | 无自建 |

```bash
cat > rsyslog-client.conf <<'CONF'
# 放在 /etc/rsyslog.d/50-remote.conf（客户端）
*.* @@log-center.example.com:514
CONF
cat rsyslog-client.conf
# 预期：所有日志转发到中心（@@ 表示 TCP）
```

> 注意：转发要加密（TLS）与鉴权，否则中心端可能被伪造日志污染。

### 第 2 步：保留策略

| 层 | 时长 | 位置 |
| --- | --- | --- |
| 热 | 30 天 | 中心可查 |
| 温 | 90 天 | 压缩存储 |
| 冷 | 180 天+ | 对象存储（合规） |

```bash
cat > retention.md <<'MD'
- 认证日志：热 30 天、冷 180 天
- auditd：热 30 天（量大，可用 `max_log_file` 控制）
- 应用错误日志：热 14 天
- 外连/防火墙：热 30 天
- 合规要求（等保）：≥ 180 天，且不可篡改
MD
cat retention.md
# 预期：五类日志的保留期
```

### 第 3 步：从"看见"到"有人接"

```bash
cat > alert_flow.md <<'MD'
# 检测到告警后的 15 分钟
1 确认（0–3 分钟）：是否真实？影响哪台/哪个账号
2 判定（3–8 分钟）：是误报、扫描、还是已突破
3 动作（8–15 分钟）：
   - 爆破：封 IP + 确认无成功登录
   - 已突破：隔离主机（不关机）、保留内存与磁盘证据、上报
   - 提权异常：冻结账号、查其执行命令
4 记录：时间点、判据、动作、结论
MD
cat alert_flow.md
# 预期：四段，含"不关机"关键动作
```

### 第 4 步：算你的 MTTD

```bash
cat > mttd.py <<'PY'
cases = [
    ('爆破', 0.2, 6),      # 事件耗时 0.2h，发现耗时 6h
    ('异常登录', 0.1, 26),
    ('提权', 0.1, 72),
    ('外连', 0.5, 240),
]
tot_ev = sum(c[1] for c in cases); tot_de = sum(c[2] for c in cases)
for name, ev, det in cases:
    print(f'{name:<8}发现耗时 {det:>4}h')
print(f'平均 MTTD ≈ {tot_de/len(cases):.0f} 小时（目标：< 2 小时）')
PY
python3 mttd.py
# 预期：看到"天"级 MTTD 的现实与目标差距
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 出了事查不到 | 日志没留/已轮转 | 保留期与轮转 |
| 爆破没告警 | 无规则 | 失败计数 |
| 告警太多没人看 | 阈值太低/无误报处理 | 分级与抑制 |
| 中心日志缺失 | 转发中断 | rsyslog 队列 |
| 审计日志被改 | 未设不可变 | 远程存储/append-only |

## 六、五个坑

1. **只留应用日志**
   现象：登录与提权看不到。
   怎么避免：认证 + 审计必开。

2. **日志只在本机**
   现象：主机被控后日志被删。
   怎么避免：实时转发。

3. **不做时间同步**
   现象：多机日志对不上。
   怎么避免：chrony/ntp。

4. **告警无处理人**
   现象：看见等于没看见。
   怎么避免：告警接值班。

5. **保留期不足**
   现象：合规审计拿不出。
   怎么避免：按 180 天设计。

## 七、本章要点与练习

**要点**

- 五类必留：登录、提权、账号变更、关键文件、外连；
- 四类信号：爆破、异常时段、提权异常、异常外连；
- MTTD 是检测能力的核心指标；
- 日志必须集中 + 时间同步 + 不可篡改；
- 告警必须有人接，否则等于没有。

**练习**

1. 用 `detect.py` 统计你机器的失败登录 Top IP。
2. 给 `sshd` 制造 3 次失败登录（本机），观察日志变化。
3. 用 `ausearch` 查一次对 `/etc/passwd` 的修改。
4. 用 `anomaly.py` 找出非常用 IP 登录。
5. 写出你的日志保留策略表（五类 + 时长 + 位置）。
