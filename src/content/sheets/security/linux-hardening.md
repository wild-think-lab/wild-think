---
title: Linux 加固速查
summary: SSH 禁 root 密码登录，账号权限最小化，审计监控，特权位文件检查，防火墙默认拒绝，访问控制与补丁验证。
group: 安全
order: 1
tags: [Linux, 安全, 加固]
---

### SSH 加固

SSH 是远程入口，加固重点是关掉 root 直连与密码登录、限制尝试次数、控制空闲超时。改完先 `sshd -t` 校验配置，再 reload；保留一个已登录会话，避免改坏把自己关在门外。

```bash
sed -i 's/^#*PermitRootLogin.*/PermitRootLogin no/' /etc/ssh/sshd_config
sed -i 's/^#*PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config
sed -i 's/^#*MaxAuthTries.*/MaxAuthTries 3/' /etc/ssh/sshd_config
sed -i 's/^#*ClientAliveInterval.*/ClientAliveInterval 300/' /etc/ssh/sshd_config
sshd -t && systemctl reload sshd
sshd -T | grep -E "permitrootlogin|passwordauthentication"
```

`sshd -T` 输出生效后的最终配置，`permitrootlogin no`、`passwordauthentication no` 才算落上。密钥登录要先把公钥放进对应用户的 `~/.ssh/authorized_keys` 并确认权限，再关密码登录。改配置前留一个活动会话，reload 后新开会话验证密钥可登，再断开旧会话。

### 账号与 sudo

清理可登录账号，sudo 权限按最小化授予，避免给普通账号 `ALL=(ALL) ALL`。

```bash
awk -F: '$7 !~ /nologin|false/ {print $1, $7}' /etc/passwd
grep -r "ALL" /etc/sudoers /etc/sudoers.d/ 2>/dev/null
usermod -L <user>            # 锁定账号密码
```

第一条列出有真实登录 shell 的账号，核对哪些还该保留；系统服务账号不应有可登录 shell。sudo 检查里重点看是否有无限制 `ALL`、是否给了不该有的用户。临时离职或废弃账号先锁定，确认无引用后再删除。普通运维用普通账号加 sudo，不直接共用 root。

### 审计

auditd 记录关键文件与权限变更，审计日志要集中留存、不可被本机随意删除。

```bash
systemctl status auditd
auditctl -l
auditctl -w /etc/passwd -p wa -k passwd_change
auditctl -w /etc/sudoers -p wa -k sudoers_change
```

`-w` 监控路径，`-p` 权限（w 写、a 属性变更），`-k` 给规则打关键字便于检索。规则查 `auditctl -l`，日志在 `/var/log/audit/`。审计规则应持久化到配置文件，否则重启失效；日志转发到集中平台，防止被入侵后本地擦除。

### 权限与特权位

排查 SUID/SGID 特权位文件与全局可写目录，这些是提权常用入口。

```bash
find / -perm -4000 -type f 2>/dev/null       # SUID 文件
find / -perm -2000 -type f 2>/dev/null       # SGID 文件
find / -perm -0002 -type f 2>/dev/null       # 全局可写文件
ls -l /etc/shadow /etc/passwd
```

`/etc/shadow` 必须不可被普通用户读，`/etc/passwd` 可读但不可写。发现非默认 SUID 文件先核对用途，来历不明的特权位程序优先处置。全局可写目录要核对 sticky bit（`/tmp` 类应设粘滞位），防止互相删改。

### 防火墙与监听端口

防火墙默认拒绝入站，只放行必要服务；再核对实际监听端口，关掉不需要暴露的服务。

```bash
firewall-cmd --set-default-zone=drop
firewall-cmd --permanent --add-service=ssh
firewall-cmd --reload
firewall-cmd --list-all
ss -lntp                                     # 确认只监听必要端口
```

默认 zone 设为 drop 后，未显式放行的入站连接被丢弃；SSH 必须先放行再切默认 zone，避免断连。`ss -lntp` 看监听端口与对应进程，发现陌生端口追到所属服务。云主机还要配合安全组，主机防火墙与云侧规则都要收敛。

### 内核网络参数与访问控制

关闭不需要的转发与重定向，开启地址空间随机化；访问控制机制保持强制或宽容，不要直接禁用。

```bash
sysctl -w net.ipv4.ip_forward=0               # 不作为路由转发就关
sysctl -w net.ipv4.conf.all.accept_redirects=0
sysctl -w net.ipv4.conf.all.send_redirects=0
sysctl -w kernel.randomize_va_space=2
getenforce
sestatus
```

`ip_forward` 只在网关/容器节点需要开启，普通业务机关掉。ICMP 重定向相关开关关闭，防止中间人利用。SELinux 不要设 Disabled；排查问题可临时 permissive 观察，最终回到 enforcing。sysctl 临时 `sysctl -w` 重启失效，持久化写 `/etc/sysctl.conf` 或 `/etc/sysctl.d/`。

### 补丁、时间与日志留存

安全补丁及时打，时间保持同步，系统日志与审计日志确认留存与转发。

```bash
dnf updateinfo list security          # 列出安全补丁（RHEL 系）
dnf update --security                 # 仅安装安全补丁
timedatectl
chronyc sources -v
journalctl --disk-usage
```

`updateinfo list security` 先看有哪些待打安全补丁，评估后再 `--security` 更新，不连带升级无关包。时间不同步会影响证书校验、日志排序与审计可信度。日志与审计要确认转发到集中平台，本机只留短期副本。

### 常用组合

按现场场景串命令，先保住现有登录通道，再逐项回读最终生效状态，不把命令执行成功当成配置落上。

```bash
# ① 加固后 SSH 登不进：先校验配置，保留已登录会话，再确认端口与防火墙
sshd -t
ss -lntp | grep ssh
firewall-cmd --list-all                  # 确认 ssh 已在放行列表；修好后新开会话验证再断旧会话

# ② 查 SUID 异常：枚举特权位文件，比对基线，再用包管理溯源
find / -perm -4000 -type f 2>/dev/null
rpm -qf /usr/bin/<可疑文件>               # 属哪个软件包，包内是否默认带此位
dpkg -S /usr/bin/<可疑文件>               # Debian 系对应溯源命令

# ③ sudo 权限收口：先校验语法，再验证目标用户实际可执行范围
visudo -c
sudo -l -U <user>                        # 列出该用户可跑命令，核对是否有无限制 ALL

# ④ 内核参数生效核验：临时写入对比持久化文件，再回读当前生效值
sysctl -w net.ipv4.ip_forward=0
cat /etc/sysctl.d/99-hardening.conf
sysctl -a | grep ip_forward               # 回读生效值，确认与持久化文件一致
```

组合使用要点：临时 `sysctl -w` 重启即失效，持久化值必须写进 `/etc/sysctl.d/`；审计规则、防火墙端口同样要回读最终状态，语法校验通过不等于策略已对外生效。

### 加固判据表

| 加固项 | 验证命令 | 合格状态 |
| --- | --- | --- |
| SSH 登录 | `sshd -T \| grep -E "rootlogin|password"` | root 拒绝、密码认证关闭 |
| 可登录账号 | `awk` 查 `/etc/passwd` | 无废弃可登录账号 |
| 审计 | `systemctl status auditd` + `auditctl -l` | 服务运行，关键目录有规则 |
| 特权位 | `find -perm -4000` | 无非默认可疑 SUID |
| 防火墙 | `firewall-cmd --list-all` + `ss -lntp` | 默认拒绝，仅必要端口暴露 |
| 访问控制 | `getenforce` | enforcing 或 permissive，非 disabled |

### 五个坑

1. **改 SSH 不留会话直接 reload**：万一密钥配置有误，新会话登不上、旧会话已断；先保留活动会话，验证新密钥可登后再清理。
2. **关密码登录却没配密钥**：`PasswordAuthentication no` 之前必须先部署好公钥，否则远程登录通道直接断掉。
3. **审计规则只在内存生效**：`auditctl` 临时规则重启丢失；持久化写审计配置文件，并确认日志已转发到集中平台。
4. **SELinux 图省事直接 disabled**：关闭访问控制等于去掉一层防护；排障可临时 permissive，定位后回到 enforcing，不要长期禁用。
5. **防火墙与云安全组只配一边**：主机 firewalld 放行但云安全组拒绝，或反过来，外部仍连不通；两侧规则都要按最小开放核对，服务端口只对需要的来源开放。
