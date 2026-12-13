---
title: 主机与基线安全：把默认打开的门关上（手把手）
module: 熟练篇
summary: 从"新买的云主机登录就是 root + 口令登录 + 一堆默认服务"讲起，先讲清基线加固的六个面，再动手逐项改：SSH 禁 root/禁口令、内核参数收紧、umask 与权限、关闭无用服务、开启审计，最后用脚本自检打分。
minutes: 180
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 需要 root**：SSH 配置两系路径相同但重启命令不同（`sshd` vs `ssh`）；内核参数在 CentOS 7 用 `sysctl` 持久化方式与 Rocky 9 略有差异。**改 SSH 前请保持一个已登录会话不退出。**

| 系统 | 重启 SSH | 说明 |
| --- | --- | --- |
| Rocky 9/8 | `systemctl restart sshd` | 推荐 |
| CentOS 7 | `systemctl restart sshd` | 同上 |
| Ubuntu/Debian | `systemctl restart ssh` | 服务名不同 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| root | 必须 |
| 一个备用登录会话 | ⚠️ 防锁死 |
| 30 分钟 | 逐项改 |

```bash
id -u; (. /etc/os-release; echo $PRETTY_NAME); ls /etc/ssh/sshd_config
mkdir -p ~/cn-lab/sec7 && cd ~/cn-lab/sec7
# 预期：root；发行版；sshd 配置存在
```

> ⚠️ **护栏**：每改一项 SSH 配置，先 `sshd -t` 语法检查，再新开窗口验证，最后才关旧窗口。

### 装法与发行版差异（审计 / 防火墙 / 完整性校验）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 审计 | `yum install -y audit`，`systemctl enable --now auditd` | `dnf install -y audit` | `apt install -y auditd`，`systemctl enable --now auditd` | 同 Ubuntu |
| 防火墙 | firewalld：`firewall-cmd --add-port=8080/tcp --permanent` | firewalld 同上 | ufw：`ufw allow 8080/tcp` | nftables：`nft add rule inet filter input tcp dport 8080 accept` |
| 文件完整性 | `yum install -y aide` | `dnf install -y aide` | `apt install -y aide` | 同 Ubuntu |
| 加固检查 | `yum install -y openscap-scanner` | `dnf install -y openscap-scanner` | `apt install -y libopenscap8` | 同 Ubuntu |

> **EOL 坑**：CentOS 7 的 firewalld 版本较老，`--add-rich-rule` 部分语法不支持；Ubuntu 默认没开 ufw，`ufw status` 显示 `inactive` 时要先 `ufw enable`，否则规则不生效。

## 一、先弄懂：六个面

### 六个面

| 面 | 默认风险 | 加固目标 |
| --- | --- | --- |
| 账号 | root 可登、空口令 | 禁 root、禁空口令 |
| SSH | 口令登录、无限制重试 | 密钥 + 限速 |
| 内核 | 允许转发、无 SYN 保护 | 收紧参数 |
| 权限 | umask 022、world-readable | 敏感文件 600 |
| 服务 | 默认装一堆 | 关闭不需要 |
| 审计 | 未开 | auditd + 关键规则 |

### 基线三原则

```text
1 默认拒绝（能关就关）
2 最小权限（能不给就不给）
3 可回滚（每步都能改回去）
```

### 用 CIS 思路但别照抄

| 项 | 建议 |
| --- | --- |
| 全量照搬 CIS | 容易把业务搞挂 |
| 选 Level 1 基础项 | 风险低、收益高 |
| 记录偏离项 | 说明为什么不做 |

## 二、动手 A：账号与 SSH

### 第 1 步：账号侧加固

```bash
cat > harden_account.sh <<'SH'
#!/usr/bin/env bash
set -u
echo "=== 1 锁定空口令账号 ==="
awk -F: '($2==""){print $1}' /etc/shadow 2>/dev/null | while read -r u; do
  [ -n "$u" ] && { passwd -l "$u" >/dev/null 2>&1 && echo "已锁定空口令: $u"; }
done
echo "=== 2 系统账号禁止 shell ==="
for u in $(awk -F: '$3<1000 && $7 !~ /(nologin|false)$/ {print $1}' /etc/passwd); do
  case "$u" in root|sync|shutdown|halt) continue;; esac
  usermod -s /sbin/nologin "$u" 2>/dev/null && echo "已禁用 shell: $u"
done
echo "=== 3 口令策略 ==="
if [ -f /etc/security/pwquality.conf ]; then
  grep -qE '^minlen' /etc/security/pwquality.conf || echo 'minlen = 12' >> /etc/security/pwquality.conf
  echo "pwquality: $(grep -E '^minlen' /etc/security/pwquality.conf)"
fi
SH
chmod +x harden_account.sh && ./harden_account.sh
# 预期：空口令被锁、系统账号无 shell、minlen=12
```

| 项 | 目标值 |
| --- | --- |
| 空口令账号 | 0 |
| 系统账号 shell | nologin |
| 口令最小长度 | ≥ 12 |

### 第 2 步：SSH 加固（分步、可回滚）

```bash
cat > harden_ssh.sh <<'SH'
#!/usr/bin/env bash
set -eu
CONF=/etc/ssh/sshd_config
BK=/etc/ssh/sshd_config.bak-$(date +%Y%m%d%H%M)
cp "$CONF" "$BK"
echo "已备份到 $BK"

set_kv(){
  k=$1; v=$2
  if grep -qE "^#?\s*${k}\b" "$CONF"; then
    sed -i -E "s|^#?\s*${k}\b.*|${k} ${v}|" "$CONF"
  else
    echo "${k} ${v}" >> "$CONF"
  fi
}

set_kv PermitRootLogin prohibit-password
set_kv PasswordAuthentication yes          # 先保留，确认密钥可用后再改 no
set_kv MaxAuthTries 3
set_kv LoginGraceTime 30
set_kv ClientAliveInterval 300
set_kv ClientAliveCountMax 2
set_kv X11Forwarding no
set_kv AllowAgentForwarding no

sshd -t && echo "语法 OK" || { echo "语法错误，回滚"; cp "$BK" "$CONF"; exit 1; }
grep -E '^(PermitRootLogin|PasswordAuthentication|MaxAuthTries|LoginGraceTime|X11Forwarding)' "$CONF"
SH
chmod +x harden_ssh.sh && ./harden_ssh.sh
# 预期：配置被改且语法检查通过
```

> 只有在你**确认密钥登录可用**后，才把 `PasswordAuthentication` 改成 `no`，再 `systemctl restart sshd` 并用新窗口验证。

```bash
# 查看当前是否允许口令登录（不改动，仅确认）
grep -E '^PasswordAuthentication' /etc/ssh/sshd_config 2>/dev/null || echo "未显式设置（默认 yes）"
# 预期：yes 表示仍可口令登录
```

| 项 | 建议 |
| --- | --- |
| root 登录 | `prohibit-password`（仅密钥） |
| 口令登录 | 密钥铺好后关 |
| 最大重试 | ≤ 3 |
| 空闲超时 | 5–10 分钟 |

### 第 3 步：验证改动（新窗口）

```bash
systemctl restart sshd 2>/dev/null || systemctl restart ssh 2>/dev/null || echo "重启失败，检查服务名"
sleep 1
systemctl is-active sshd 2>/dev/null || systemctl is-active ssh 2>/dev/null
ss -ltn | grep -E ':22\b' || echo "22 端口未监听（危险，立即回滚）"
# 预期：服务 active；22 仍监听；保持当前会话不退出，开新窗口测试登录
```

## 三、动手 B：内核、权限与服务

### 第 1 步：内核参数收紧

```bash
cat > harden_sysctl.sh <<'SH'
#!/usr/bin/env bash
set -eu
F=/etc/sysctl.d/99-cn-lab.conf
cat > "$F" <<'EOF'
# 禁止 IP 转发（非路由器）
net.ipv4.ip_forward = 0
# 忽略 ICMP 重定向
net.ipv4.conf.all.accept_redirects = 0
net.ipv4.conf.default.accept_redirects = 0
net.ipv6.conf.all.accept_redirects = 0
# 禁止源路由
net.ipv4.conf.all.accept_source_route = 0
# 记录可疑包
net.ipv4.conf.all.log_martians = 1
# SYN flood 保护
net.ipv4.tcp_syncookies = 1
net.ipv4.tcp_max_syn_backlog = 2048
net.ipv4.tcp_synack_retries = 2
# 不转发 IPv6 路由通告
net.ipv6.conf.all.accept_ra = 0
EOF
sysctl -p "$F" 2>/dev/null | tail -5 || sysctl --system >/dev/null 2>&1
echo "=== 生效检查 ==="
sysctl net.ipv4.tcp_syncookies net.ipv4.conf.all.accept_redirects 2>/dev/null
SH
chmod +x harden_sysctl.sh && ./harden_sysctl.sh
# 预期：syncookies=1、accept_redirects=0
```

| 参数 | 作用 |
| --- | --- |
| `tcp_syncookies` | 抗 SYN flood |
| `accept_redirects=0` | 防路由劫持 |
| `log_martians` | 记录异常源地址 |
| `ip_forward=0` | 防被当跳板（除非做网关） |

> 容器/K8s 节点、做 NAT 的机器需要 `ip_forward=1`，改动前先确认角色。

### 第 2 步：权限与 umask

```bash
cat > harden_perm.sh <<'SH'
#!/usr/bin/env bash
echo "=== 全局 umask ==="
grep -q 'umask 027' /etc/profile || echo 'umask 027' >> /etc/profile
tail -1 /etc/profile
echo "=== 敏感文件权限 ==="
for f in /etc/shadow /etc/gshadow /etc/ssh/sshd_config; do
  [ -f "$f" ] && { chmod 600 "$f" 2>/dev/null; ls -l "$f"; }
done
echo "=== 世界可写的关键目录（应无） ==="
find /etc /bin /sbin /usr/bin -maxdepth 1 -perm -0002 2>/dev/null | head -5 || echo "无"
echo "=== 无主文件（示例，限 /tmp） ==="
find /tmp -maxdepth 1 -nouser 2>/dev/null | head -3 || true
SH
chmod +x harden_perm.sh && ./harden_perm.sh
# 预期：umask 027；敏感文件 600；无世界可写关键目录
```

### 第 3 步：关闭无用服务

```bash
cat > harden_service.sh <<'SH'
#!/usr/bin/env bash
# 只列出建议项，不自动关（避免误关业务）
echo "=== 已启用的常见高风险服务 ==="
for s in telnet.socket rsh.socket rexec.socket vsftpd rpcbind nfs-server cups avahi-daemon; do
  st=$(systemctl is-enabled "$s" 2>/dev/null || true)
  [ -n "$st" ] && echo "  $s: $st"
done
echo "=== 建议 ==="
echo "  systemctl disable --now <服务>  # 确认业务不依赖后执行"
SH
chmod +x harden_service.sh && ./harden_service.sh
# 预期：列出本机启用的高风险服务（可能为空）
```

## 四、动手 C：基线自检与打分

### 第 1 步：写自检脚本

```bash
cat > baseline_check.py <<'PY'
import subprocess, os, re

def sh(c):
    return subprocess.run(c, shell=True, capture_output=True, text=True).stdout.strip()

checks = []

# 1 root 仅密钥登录
ssh = open('/etc/ssh/sshd_config', errors='ignore').read() if os.path.exists('/etc/ssh/sshd_config') else ''
checks.append(('SSH 禁 root 口令登录', bool(re.search(r'^PermitRootLogin\s+(no|prohibit-password)', ssh, re.M))))

# 2 口令登录关闭（提醒项，不强制）
checks.append(('SSH 已关口令登录（可选）', bool(re.search(r'^PasswordAuthentication\s+no', ssh, re.M))))

# 3 空口令账号为 0
empty = sh("awk -F: '($2==\"\"){print $1}' /etc/shadow 2>/dev/null")
checks.append(('无空口令账号', empty == ''))

# 4 UID 0 只有 root
uid0 = sh("awk -F: '$3==0 {print $1}' /etc/passwd").split()
checks.append(('UID0 仅 root', uid0 == ['root']))

# 5 syncookies
checks.append(('SYN cookies 开启', sh('sysctl -n net.ipv4.tcp_syncookies') == '1'))

# 6 世界可写关键目录为空
ww = sh('find /etc /bin /sbin -maxdepth 1 -perm -0002 2>/dev/null')
checks.append(('关键目录无世界可写', ww == ''))

# 7 审计在跑
checks.append(('auditd 运行中', sh('systemctl is-active auditd') == 'active'))

# 8 时间同步
td = sh('timedatectl 2>/dev/null')
checks.append(('时间同步开启', 'synchronized: yes' in td or 'System clock synchronized: yes' in td))

# 9 无世界可读的私钥
keys = sh('find /root /home -name "id_*" ! -name "*.pub" -perm -0004 2>/dev/null')
checks.append(('私钥不可被他人读', keys == ''))

ok = sum(1 for _, v in checks if v)
for name, v in checks:
    print(('✅' if v else '❌'), name)
print(f'\n得分 {ok}/{len(checks)}')
PY
sudo python3 baseline_check.py
# 预期：逐项打勾，给出得分
```

| 得分 | 结论 |
| --- | --- |
| 9/9 | 基线良好 |
| 7–8 | 补齐缺口 |
| ≤ 6 | 优先整改 |

### 第 2 步：把基线做成"可复现"

| 做法 | 说明 |
| --- | --- |
| 脚本化 | 所有改动写进脚本 |
| 幂等 | 重复执行不报错 |
| 备份 | 每步先备份配置 |
| 记录 | 改了哪项、为什么偏离 |

```bash
cat > baseline.md <<'MD'
# 基线清单（本机）
| 项 | 目标 | 当前 | 偏离原因 |
| --- | --- | --- | --- |
| root 登录 | 仅密钥 | 仅密钥 | — |
| 口令登录 | 关闭 | 开启 | 密钥未铺完，12-20 关 |
| 空口令 | 0 | 0 | — |
| ip_forward | 0 | 1 | 本机做容器 NAT |
| 世界可写 | 无 | 无 | — |
MD
cat baseline.md
# 预期：偏离必须写原因
```

### 第 3 步：新机上线流程

```bash
cat > onboarding.md <<'MD'
新机 30 分钟基线：
1 建个人账号 + 密钥 + sudo 白名单（不直接用 root）
2 跑 harden_account.sh / harden_ssh.sh / harden_sysctl.sh / harden_perm.sh
3 跑 baseline_check.py，得分 ≥ 8
4 配日志转发 + 时间同步
5 登记资产清单与端口台账
MD
cat onboarding.md
# 预期：五步，可交给任何人执行
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 改 SSH 后登不上 | 语法/服务名/防火墙 | `sshd -t`、`ss -ltn` |
| 容器网络不通 | `ip_forward=0` | 角色确认 |
| 基线反复退化 | 无脚本/无自检 | 上线流程 |
| 审计无记录 | auditd 未启 | `systemctl status` |
| 时间漂移 | 无 chrony | `timedatectl` |

## 六、五个坑

1. **一次改完所有 SSH 项**
   现象：锁死自己。
   怎么避免：改一项验一项，留旧会话。

2. **照抄 CIS 全量**
   现象：业务挂。
   怎么避免：只做 Level 1 + 记录偏离。

3. **关服务不看依赖**
   现象：监控/备份失效。
   怎么避免：先查谁在用。

4. **内核参数不区分角色**
   现象：网关/NAT 机器故障。
   怎么避免：按角色分模板。

5. **基线只做一次**
   现象：半年后全失效。
   怎么避免：月度自检打分。

## 七、本章要点与练习

**要点**

- 六个面：账号、SSH、内核、权限、服务、审计；
- 默认拒绝 + 最小权限 + 可回滚；
- 改 SSH 必须留旧会话并逐项验证；
- 内核参数要按机器角色区分；
- 基线要脚本化、幂等、可自检打分。

**练习**

1. 用 `harden_account.sh` 处理你机器上的空口令与系统账号。
2. 用 `harden_ssh.sh` 改配置，并新开窗口验证仍可登录。
3. 用 `baseline_check.py` 给你的机器打分并列出缺口。
4. 写一份"本机基线偏离说明"（至少一项）。
5. 把新机上线五步写成可交付的检查单。
