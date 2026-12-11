---
title: 第 12 章 · 主机安全加固：从"能用"到"敢放公网"（手把手基线）
module: 熟练篇
summary: 按盘点端口 → 补丁 → 关多余服务 → 账号与 sudo → 防火墙默认拒绝 → SELinux → 审计 的顺序，一步步把一台新机器收紧。
minutes: 75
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

## 一、先弄懂：加固是"减少入口"，不是"把门焊死"

**一句话**：加固就是让机器上"能被人碰的东西"越少越好，同时留下完整的记录，出事能查。

**顺序很重要**，错顺序会把自己锁在门外：

```text
1 盘点现状 → 2 补丁 → 3 关多余服务 → 4 账号与 sudo → 5 SSH → 6 防火墙 → 7 SELinux → 8 审计
```

**先梳理四个概念**：

| 概念 | 说明 | 常见误解 |
| --- | --- | --- |
| 攻击面 | 一切对外可访问的端口、账号、服务 | 以为只有 Web 端口算 |
| 最小权限 | 只给完成工作必需的权限 | 图省事全给 root |
| 默认拒绝 | 防火墙先全拒，再逐条放行 | 先全开再"记得关"，最后总忘 |
| 基线 | 一份可复核的检查清单 | 加固一次就完事，没人复查 |

**一条铁律**：任何改动前，先确保还有一个**已登录的会话**或**控制台 VNC** 可用。

## 二、动手：一步一步收紧

### 第 1 步：盘点"谁在听、谁在跑"

```bash
ss -ltnp
# 预期：列出所有监听端口与进程；把不认识的记下来
systemctl list-units --type=service --state=running --no-pager
# 预期：正在运行的服务清单
ps aux --sort=-%cpu | head -8
# 预期：看有没有陌生高占用进程（挖矿的第一特征）
crontab -l; ls -l /etc/cron.d/
# 预期：确认没有陌生定时任务（挖矿持久化的常用位置）
```

**盘点比改配置更重要**：不知道开了什么，就不知道关什么。

### 第 2 步：补丁先打，别急着调参数

```bash
dnf check-update || true
dnf -y update
# 预期：列出并安装可用更新；内核更新后需重启才生效
needs-restarting -r || echo "需要重启"
```

漏洞利用大多打的是"几个月没打补丁"的服务，不是配置细节。

### 第 3 步：关掉不需要的服务

```bash
systemctl list-unit-files --state=enabled --no-pager | head -30
# 常见可关：bluetooth、cups、avahi-daemon、rpcbind（不用 NFS 时）
systemctl disable --now avahi-daemon cups 2>/dev/null || true
systemctl mask avahi-daemon.socket 2>/dev/null || true
```

`disable` 只是取消开机自启，`mask` 才是"谁都别想启动它"。关之前确认业务没依赖，`systemctl status` 与 `ss` 各看一遍。

### 第 4 步：账号与 sudo

```bash
awk -F: '($3==0){print $1}' /etc/passwd
# 预期：只有 root（出现别的 UID 为 0 的账号要立刻查清）
awk -F: '($2==""){print $1}' /etc/shadow
# 预期：无输出（空密码账号必须处理）
passwd -l <可疑账号>          # 锁定
usermod -s /sbin/nologin <账号>  # 禁登录但保留服务运行
chage -l root
# 预期：看到密码策略；建议 chage -M 90 root 设最长使用期
```

sudo 只给需要的人，且要留痕：

```bash
cat >> /etc/sudoers.d/ops <<'EOF'
%wheel ALL=(ALL) ALL
Defaults logfile=/var/log/sudo.log
EOF
chmod 440 /etc/sudoers.d/ops
visudo -c
# 预期：/etc/sudoers: parsed OK
```

`visudo -c` 是 sudoers 的语法校验，写错会导致所有人无法 sudo，必须先校验。

### 第 5 步：SSH 收紧（细节见第 29 章）

```bash
grep -E '^(PermitRootLogin|PasswordAuthentication|MaxAuthTries)' /etc/ssh/sshd_config
```

目标状态：`PermitRootLogin prohibit-password`、`PasswordAuthentication no`、`MaxAuthTries 3`。**先确保密钥能登录，再关密码**，改完 `sshd -t && systemctl reload sshd`。

### 第 6 步：防火墙改成默认拒绝

```bash
firewall-cmd --state
firewall-cmd --get-default-zone
firewall-cmd --list-all
# 预期：看到当前放行的服务与端口
firewall-cmd --permanent --add-service=ssh
firewall-cmd --permanent --remove-service=cockpit 2>/dev/null || true
firewall-cmd --reload
firewall-cmd --list-all
# 预期：services 里只剩你真正需要的
```

**别用 `--panic-on` 测试**（那会切断所有连接）。想验证"默认拒绝"是否生效，从另一台机器扫一个没放行的端口：

```bash
# 从另一台机器
nc -zv 10.0.0.10 8080
# 预期：Connection refused 或 timeout（说明被拦）
```

### 第 7 步：SELinux 保持 Enforcing

```bash
getenforce
# 预期：Enforcing（Disabled 说明装系统时关了，需要改内核参数并重启）
sestatus | head -6
# 预期：Current mode: enforcing，Loaded policy: targeted
ausearch -m avc -ts recent 2>/dev/null | tail -5
# 预期：最近的拒绝记录；有记录说明有程序被拦，按记录补标签或布尔值
```

**不要用 `setenforce 0` 当解决方案**。它只是把报警器关掉，问题还在；正确做法是 `semanage fcontext` 打标签或 `setsebool -P` 开布尔。

### 第 8 步：开审计，留下证据

```bash
dnf install -y audit
systemctl enable --now auditd
auditctl -l
# 预期：列出当前规则（可能为空）
cat > /etc/audit/rules.d/basic.rules <<'EOF'
-w /etc/passwd -p wa -k identity
-w /etc/shadow -p wa -k identity
-w /etc/sudoers -p wa -k privilege
-w /etc/ssh/sshd_config -p wa -k sshd
-a always,exit -F arch=b64 -S execve -C uid!=euid -F euid=0 -k setuid_exec
EOF
augenrules --load
auditctl -l | head
# 预期：能看到刚加载的规则
```

`-p wa` 表示监控写与属性变更；`-k` 是标签，方便日后 `ausearch -k identity` 直接筛。四条规则覆盖"谁能登录、谁能提权、SSH 配置有没有被改"。

### 第 9 步：写一份自己的复核清单

```bash
cat > /root/hardening-check.sh <<'EOF'
#!/usr/bin/env bash
echo "== 监听端口 =="; ss -ltn | tail -n +2
echo "== 防火墙 =="; firewall-cmd --list-all 2>/dev/null | head -6
echo "== SELinux =="; getenforce
echo "== UID 0 账号 =="; awk -F: '($3==0){print $1}' /etc/passwd
echo "== 空密码 =="; awk -F: '($2==""){print $1}' /etc/shadow
echo "== SSH =="; grep -E '^(PermitRootLogin|PasswordAuthentication)' /etc/ssh/sshd_config
EOF
chmod 700 /root/hardening-check.sh && /root/hardening-check.sh
```

每月跑一次，比"加固过一次"更接近真实的安全。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 改完连不上 | SSH/防火墙改错，把管理入口关了 | 控制台 VNC、`sshd -t`、`firewall-cmd --list-all` |
| 服务突然访问不了 | 加固时关了依赖服务或端口 | `ss -ltnp`、`journalctl -u 服务名` |
| 应用报 Permission denied | SELinux 拦了 | `ausearch -m avc -ts recent`、`ls -Z` |
| sudo 全员失效 | sudoers 语法错 | `visudo -c`，用 root 从控制台修 |
| 有陌生高 CPU 进程 | 被入侵/挖矿 | `ps aux`、`ls -l /etc/cron.d`、`systemctl list-units` |
| 补丁打了没生效 | 内核更新未重启 | `needs-restarting -r` |
| 端口扫得到但业务不通 | 只放了端口，服务没监听该地址 | `ss -ltnp` 看 bind 地址 |

## 四、五个坑

1. **先关 SSH 密码再配密钥**
   现象：改完立刻失联。
   怎么避免：先验证密钥登录，再关密码，全程保留旧会话。

2. **用 `setenforce 0` 解决一切**
   现象：安全策略形同虚设，被入侵也没记录。
   怎么避免：按 AVC 记录补标签/布尔，保持 Enforcing。

3. **防火墙先全开再"回头收紧"**
   现象：永远想不起来收，机器裸奔。
   怎么避免：默认拒绝 + 逐条放行，一开始就这么配。

4. **给业务账号 NOPASSWD 全权限**
   现象：一个弱口令等于 root。
   怎么避免：只授具体命令，日志必留。

5. **加固完不复核**
   现象：半年后新装的服务又把端口开出去了，没人知道。
   怎么避免：把第 9 步的脚本挂进月度检查。

## 五、本章要点与练习

**要点**

- 顺序：盘点 → 补丁 → 关服务 → 账号 → SSH → 防火墙 → SELinux → 审计。
- 盘点优先：不知道开了什么就没法收紧。
- 防火墙默认拒绝、逐条放行；SELinux 保持 Enforcing。
- 空密码账号、UID 0 账号必须清零。
- 加固是月度动作，不是一次性工程。

**练习**

1. 对一台实验机跑完本章 1–9 步，保存 `hardening-check.sh` 的输出作为基线。
2. 故意装一个 `httpd` 并放行 80，再从外部扫描，记录"哪些端口开着、哪些被拦"。
3. 用 `auditctl` 监控 `/etc/passwd`，新建一个用户，从 `ausearch -k identity` 里找出这条记录。
