---
title: 安全基线加固：从"能跑"到"能过检查"
description: Linux 与 Windows 主机的 20 项基线检查：账号、SSH、防火墙、SELinux、日志审计、补丁与文件权限，附一键自查脚本思路。
date: 2021-12-21
tags: [安全,加固,合规,SSH]
---

### 起因：系统"能跑"不等于"能过检查"，等保问题大多出在基础项

基线是**系统上线前必须满足的最小安全状态**，本质是清单：无弱口令空口令、禁 root 直登、防火墙不全关、日志留够时间、补丁必打。等保检查 80% 的问题都在这些基础项上。

### 账号、权限与 SSH 加固

```bash
awk -F: '($2==""){print $1}' /etc/shadow
awk -F: '($3==0){print $1}' /etc/passwd
grep -v '/sbin/nologin\|/bin/false' /etc/passwd
grep -r 'NOPASSWD' /etc/sudoers /etc/sudoers.d/
```

处置：删除无用账号（`userdel -r` 前确认无进程在用）；`NOPASSWD:ALL` 收敛到具体命令；口令策略写入 `/etc/security/pwquality.conf`：长度 8、三类字符、历史 5 次。

| 基线项 | 检查命令 | 不合格的处置 |
| --- | --- | --- |
| 空口令账号 | `awk -F: '($2==""){print $1}' /etc/shadow` | 锁口令或删无用账号，策略写入 pwquality.conf |
| UID 0 后门 | `awk -F: '($3==0){print $1}' /etc/passwd` | 停用并排查来源，轮换相关密钥 |
| root 远程登录 | `grep -E '^PermitRootLogin' /etc/ssh/sshd_config` | 改 `no`，只留公钥，先 `sshd -t` 再 reload |
| 监听端口 | `ss -tulnp` | 关无用端口，管理端口限制来源 IP |
| 审计日志 | `systemctl is-active auditd` | 开启 auditd 并集中转发，保留 180 天 |

**SSH 加固（收益最高的一步）**

```ini
# /etc/ssh/sshd_config
PermitRootLogin no
PasswordAuthentication no
MaxAuthTries 3
LoginGraceTime 30
ClientAliveInterval 300
ClientAliveCountMax 2
AllowUsers ops deploy
Protocol 2
```

```bash
sudo sshd -t
sudo systemctl reload sshd
```

**reload 前务必确认另一个会话能登录**，这是最常见把自己锁在门外的方式。

### 防火墙最小化与强制访问控制

```bash
ss -tulnp | sort -k4
sudo firewall-cmd --list-all
sudo ufw status verbose
```

原则：只开业务端口 + 管理端口（管理端口限制来源 IP）。

```bash
sudo ufw allow from 10.10.10.0/24 to any port 22
sudo ufw default deny incoming
sudo ufw enable
```

**SELinux / AppArmor**

```bash
getenforce
sestatus
aa-status
```

临时排查可以 `setenforce 0`，但**不允许长期停留在 Permissive**，那等于没开。

### 日志审计与补丁内核加固

```bash
sudo systemctl status auditd
sudo auditctl -l
```

最小要求：`auditd` 开启，记录 `execve`、账号与权限变更；日志经 rsyslog/journald 集中转发，本地被清也不影响取证；保留 180 天。

```bash
-w /etc/passwd -p wa -k user_modify
-w /etc/shadow -p wa -k shadow_modify
-w /etc/sudoers -p wa -k sudoers
-a always,exit -F arch=b64 -S execve -k cmd_exec
```

**补丁与内核参数**

```bash
sudo yum update --security -y
sudo unattended-upgrade -d
uname -r
kernel.randomize_va_space = 2
net.ipv4.tcp_syncookies = 1
net.ipv4.conf.all.accept_redirects = 0
net.ipv4.conf.all.send_redirects = 0
net.ipv4.ip_forward = 0
fs.suid_dumpable = 0
sudo sysctl --system
```

### 文件权限与 Windows 对应项

```bash
find / -xdev -type d -perm -0002 -print 2>/dev/null
find / -xdev -type f -perm -0002 -print 2>/dev/null
find / -xdev \( -nouser -o -nogroup \) -print 2>/dev/null
find / -xdev -perm -4000 -type f -print 2>/dev/null
```

`/tmp` 单独分区 + `nosuid,noexec,nodev` 挂载，能挡掉一批提权手法。

**Windows 侧对应项**

```powershell
Get-LocalGroupMember -Group Administrators
Get-SmbShare
Get-NetFirewallProfile | Select Name, Enabled
Get-HotFix | Sort InstalledOn -Descending | Select -First 5
Get-Service wuauserv | Select Status
Get-ItemProperty 'HKLM:\System\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp' -Name UserAuthentication
```

要点：管理员组只留必要账号；关闭 `C$`/`ADMIN$` 之外的无用共享；RDP 强制 NLA 并限制来源；开启登录与对象访问审核。

### 一键自查脚本思路

不要手抄命令，写脚本汇总报告：

```bash
#!/usr/bin/env bash
set -uo pipefail
report=/var/log/baseline-$(hostname)-$(date +%F).txt
{
  awk -F: '($2==""){print $1}' /etc/shadow
  awk -F: '($3==0){print $1}' /etc/passwd
  grep -E '^(PermitRootLogin|PasswordAuthentication)' /etc/ssh/sshd_config
  getenforce 2>/dev/null
  (firewall-cmd --state || ufw status) 2>/dev/null
  systemctl is-active auditd
  ss -tulnp
  find / -xdev -type d -perm -0002 -print 2>/dev/null | head -20
} > "$report" 2>&1
echo "报告: $report"
```

跑完对照清单逐条修，修完再跑一次直到全绿。

### 加固的顺序（按风险收益）

1. SSH 禁止 root + 只允许公钥。
2. 防火墙最小开放。
3. 账号清理 + sudo 收敛。
4. 补丁。
5. 日志与审计。
6. 文件权限与内核参数。
7. 定期复查（每月一次脚本比对）。

没人复查的基线，三个月后就回到加固前的样子。

### 本章要点

- 基线是上线前必须满足的最小安全状态，等保问题多在弱口令、root 直登、防火墙、日志、补丁等基础项
- 账号清空口令、收敛 UID 0 与 NOPASSWD；SSH 禁 root、只留公钥与白名单，改完先 `sshd -t` 再 reload
- 防火墙最小开放，只留业务端口和限源管理端口；SELinux/AppArmor 不允许长期停在宽容模式
- 审计记录账号与命令变更，日志集中转发保留 180 天；及时打安全补丁并核对内核版本与 sysctl 加固项
- 清理全局可写、无主文件与 SUID 清单，/tmp 单独挂载 nosuid/noexec；按风险收益排序并每月脚本复查
