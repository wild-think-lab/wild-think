---
title: 账号与权限：把"谁能做什么"管住（手把手）
module: 入门篇
summary: 从"一个离职同事的账号还能登生产"讲起，先讲清账号生命周期与最小权限的四条边界，再动手查清本机所有可登录账号、造一个"只读运维"账号并验证权限边界、审计 sudo 与 SSH 免密登录，最后写出一份账号盘点表。
minutes: 160
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 需要 root**：`useradd`/`usermod` 各发行版参数略有差异（CentOS 7 默认 `useradd` 行为与 Ubuntu 不同）；`sudo` 组在 RHEL 系是 `wheel`，Debian 系是 `sudo`。

| 系统 | sudo 组 | 加用户到 sudo |
| --- | --- | --- |
| Rocky 9/8 | wheel | `usermod -aG wheel user` |
| CentOS 7 | wheel | 同上 |
| Ubuntu/Debian | sudo | `usermod -aG sudo user` |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| root 权限 | 必须 |
| 一台可实验的机器 | 云主机/虚拟机 |
| 不要在生产上改 | ⚠️ |

```bash
id -u; getent group wheel sudo 2>/dev/null; ls -l /etc/shadow
mkdir -p ~/cn-lab/sec2 && cd ~/cn-lab/sec2
# 预期：root；能看到 wheel/sudo 组；shadow 仅 root 可读
```

### 装法与发行版差异（审计 / 防火墙 / 完整性校验）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 审计 | `yum install -y audit`，`systemctl enable --now auditd` | `dnf install -y audit` | `apt install -y auditd`，`systemctl enable --now auditd` | 同 Ubuntu |
| 防火墙 | firewalld：`firewall-cmd --add-port=8080/tcp --permanent` | firewalld 同上 | ufw：`ufw allow 8080/tcp` | nftables：`nft add rule inet filter input tcp dport 8080 accept` |
| 文件完整性 | `yum install -y aide` | `dnf install -y aide` | `apt install -y aide` | 同 Ubuntu |
| 加固检查 | `yum install -y openscap-scanner` | `dnf install -y openscap-scanner` | `apt install -y libopenscap8` | 同 Ubuntu |

> **EOL 坑**：CentOS 7 的 firewalld 版本较老，`--add-rich-rule` 部分语法不支持；Ubuntu 默认没开 ufw，`ufw status` 显示 `inactive` 时要先 `ufw enable`，否则规则不生效。

## 一、先弄懂：生命周期与四条边界

### 账号生命周期

| 阶段 | 动作 | 常见漏洞 |
| --- | --- | --- |
| 入职 | 建号 + 最小权限 + MFA | 直接给管理员 |
| 在岗 | 定期复核 | 权限只增不减 |
| 转岗 | 收回旧权限 | 旧项目权限未撤 |
| 离职 | 当日禁用 + 取密钥 | 账号还在、密钥没换 |

### 四条边界

| 边界 | 含义 |
| --- | --- |
| 身份 | 谁在用（禁止共享账号） |
| 授权 | 能做什么（最小权限） |
| 认证 | 怎么证明（口令 + MFA + 密钥） |
| 审计 | 做了什么（sudo 日志、登录记录） |

### 最小权限三问

```text
1 这个账号真的需要登录吗？（服务账号不需要 shell）
2 需要 root 吗？（多数运维只需特定命令 sudo）
3 需要长期有效吗？（临时权限应带过期）
```

## 二、动手 A：查清现状

### 第 1 步：列出可登录账号

```bash
echo "=== 可登录账号 ==="
awk -F: '$7 !~ /(nologin|false)$/ {printf "%-16s uid=%-6s shell=%s\n", $1, $3, $7}' /etc/passwd
echo "=== 空口令账号（应无） ==="
awk -F: '($2 == "" ) {print $1}' /etc/shadow 2>/dev/null || echo "无权限读 shadow"
# 预期：可登录账号清单；空口令应为空
```

| 检查 | 风险 |
| --- | --- |
| UID 0 的非 root 账号 | 隐形超管 |
| 空口令 | 直接可登 |
| 服务账号有 shell | 可被当作跳板 |

```bash
echo "=== UID 0 账号 ==="
awk -F: '$3 == 0 {print $1}' /etc/passwd
# 预期：只有 root（若多出其他名字要立刻查）
```

### 第 2 步：看谁在 sudo 组、sudo 有多宽

```bash
getent group wheel sudo 2>/dev/null
echo "=== sudoers 中的 NOPASSWD ==="
grep -rhn 'NOPASSWD' /etc/sudoers /etc/sudoers.d/ 2>/dev/null | head -5 || echo "无 NOPASSWD 规则"
echo "=== 允许 ALL 的规则 ==="
grep -rhnE 'ALL\s*=\s*\(ALL' /etc/sudoers /etc/sudoers.d/ 2>/dev/null | head -5 || echo "无"
# 预期：能看到是否有免密 sudo 与全权 sudo
```

| 规则 | 风险 |
| --- | --- |
| `NOPASSWD: ALL` | 拿到账号即 root |
| `ALL=(ALL) ALL` | 权限过宽 |
| 特定命令白名单 | 推荐 |

### 第 3 步：看认证方式

```bash
echo "=== SSH 关键配置 ==="
grep -E '^\s*(PermitRootLogin|PasswordAuthentication|PubkeyAuthentication|MaxAuthTries)' /etc/ssh/sshd_config 2>/dev/null || echo "使用默认值（需确认）"
echo "=== 授权密钥 ==="
ls -l ~/.ssh/authorized_keys 2>/dev/null || echo "root 无 authorized_keys"
wc -l ~/.ssh/authorized_keys 2>/dev/null
# 预期：能看到是否允许 root 登录、是否允许口令登录、有几把公钥
```

| 配置 | 建议 |
| --- | --- |
| `PermitRootLogin` | `no` 或 `prohibit-password` |
| `PasswordAuthentication` | 内网可 yes，公网建议 no |
| `MaxAuthTries` | ≤ 3 |

## 三、动手 B：建一个"只读运维"账号并验证边界

### 第 1 步：建号（禁用 shell 登录，只允许特定操作）

```bash
USER=ops-readonly
id $USER >/dev/null 2>&1 || useradd -m -s /bin/bash $USER
passwd -l $USER >/dev/null 2>&1 || true     # 锁定口令，只允许密钥
id $USER
# 预期：账号存在，口令被锁
```

> ⚠️ `passwd -l` 会锁定口令登录；生产应改用 SSH 密钥 + 禁止口令。

### 第 2 步：给最小 sudo 权限（只允许看日志与状态）

```bash
cat > /etc/sudoers.d/ops-readonly <<'EOF'
# 只允许只读诊断命令，禁止 shell 逃逸
ops-readonly ALL=(root) NOPASSWD: /usr/bin/journalctl, /bin/systemctl status *, /usr/bin/ss, /bin/df, /usr/bin/free
EOF
chmod 440 /etc/sudoers.d/ops-readonly
visudo -c 2>/dev/null | tail -2 || echo "无 visudo，跳过语法检查"
# 预期：语法 OK
```

| 白名单写法 | 说明 |
| --- | --- |
| 具体二进制路径 | 必须绝对路径 |
| 带 `*` 的参数 | 注意通配风险 |
| 禁止 `ALL` | 避免逃逸 |

### 第 3 步：验证"能做"与"不能做"

```bash
su -s /bin/bash -c 'sudo -n /usr/bin/free -m | head -2' $USER 2>&1 | head -3
su -s /bin/bash -c 'sudo -n /bin/cat /etc/shadow' $USER 2>&1 | head -2
# 预期：free 成功；cat /etc/shadow 被拒绝（不在白名单）
```

| 结果 | 说明 |
| --- | --- |
| 白名单内命令成功 | 权限生效 |
| 白名单外被拒 | 边界有效 |
| 能 `sudo su` | 配置有逃逸漏洞 |

```bash
# 检查是否存在逃逸（应全部被拒）
for c in 'sudo -n su -' 'sudo -n bash' 'sudo -n vi /etc/passwd'; do
  su -s /bin/bash -c "$c" $USER >/dev/null 2>&1 && echo "⚠️ 可逃逸: $c" || echo "已拒绝: $c"
done
# 预期：全部已拒绝
```

### 第 4 步：清理

```bash
userdel -r $USER 2>/dev/null; rm -f /etc/sudoers.d/ops-readonly
id $USER 2>/dev/null || echo "账号已删除"
# 预期：清理完成
```

## 四、动手 C：把账号治理做成制度

### 第 1 步：账号盘点表

```bash
cat > accounts.md <<'MD'
| 账号 | 类型 | 用途 | 责任人 | 权限 | 认证 | 上次复核 | 状态 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| root | 特权 | 系统管理 | 水野亚美 | 全部 | 密钥+MFA | 2026-12-01 | 启用 |
| ops-readonly | 运维 | 只读诊断 | 火野丽 | 白名单命令 | 密钥 | 2026-12-01 | 启用 |
| deploy | 服务 | 发布 | 木野真琴 | 特定目录 | 密钥 | 2026-12-01 | 启用 |
| www-data | 服务 | Web 运行 | 爱野美奈子 | 无登录 | — | 2026-12-01 | 无 shell |
MD
cat accounts.md
# 预期：四类账号各一行，含复核日期
```

### 第 2 步：离职/转岗的检查单

```bash
cat > offboarding.md <<'MD'
# 离职当日必做（按顺序）
- [ ] 禁用账号（`usermod -L` / `passwd -l`），不要立刻删（保留审计）
- [ ] 从所有 sudo/特权组移除
- [ ] 撤销 SSH 公钥（authorized_keys 逐条确认）
- [ ] 轮换该人知道的共享口令/密钥
- [ ] 收回 VPN、堡垒机、云平台、代码仓库权限
- [ ] 检查其创建的计划任务与定时脚本
- [ ] 30 天后归档账号
MD
cat offboarding.md
# 预期：七步，含"保留审计"与"轮换共享密钥"
```

### 第 3 步：MFA 与口令策略

| 项 | 建议 |
| --- | --- |
| 特权账号 | 必须 MFA |
| 口令长度 | ≥ 12，禁用常见口令 |
| 轮换 | 泄露才换（强制频繁轮换反而弱化） |
| 共享账号 | 禁止；用个人账号 + 提权 |

```bash
echo "=== 口令策略（两系不同） ==="
grep -E '^(PASS_MAX_DAYS|PASS_MIN_LEN|minlen)' /etc/login.defs 2>/dev/null | head -4
cat /etc/security/pwquality.conf 2>/dev/null | grep -vE '^#|^$' | head -5 || echo "无 pwquality（RHEL 系默认有）"
# 预期：能看到最小长度与有效期
```

### 第 4 步：季度复核（脚本化）

```bash
cat > review.py <<'PY'
import subprocess, datetime

def sh(c):
    return subprocess.run(c, shell=True, capture_output=True, text=True).stdout

print('== 季度权限复核 ==')
print('1 可登录账号:', sh("awk -F: '$7 !~ /(nologin|false)$/ {print $1}' /etc/passwd").split())
print('2 UID0 账号:', sh("awk -F: '$3==0 {print $1}' /etc/passwd").split())
print('3 sudo 组成员:', sh('getent group wheel sudo 2>/dev/null').strip().replace('\n', ' | '))
print('4 免密 sudo 规则数:', len(sh("grep -rh NOPASSWD /etc/sudoers /etc/sudoers.d/ 2>/dev/null").splitlines()))
print('5 root 公钥数:', len(sh('wc -l < /root/.ssh/authorized_keys 2>/dev/null').strip() or '0'))
print('复核时间:', datetime.date.today())
PY
python3 review.py
# 预期：五项现状，可作为季度对比基线
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 出事查不到是谁 | 共享账号 | 账号清单 |
| 权限越用越大 | 无复核 | 季度盘点 |
| 离职后仍能登 | 未禁用/密钥未撤 | authorized_keys |
| 有人能 `sudo su` | sudoers 过宽 | NOPASSWD/ALL |
| 服务被当跳板 | 服务账号有 shell | `/etc/passwd` 第 7 列 |

## 六、五个坑

1. **共享 root**
   现象：无法追责。
   怎么避免：个人账号 + sudo + 审计。

2. **离职直接删号**
   现象：审计链断裂。
   怎么避免：先禁用，30 天后归档。

3. **只撤账号不撤密钥**
   现象：免密仍可登。
   怎么避免：密钥逐条核对。

4. **NOPASSWD: ALL**
   现象：账号即 root。
   怎么避免：命令白名单。

5. **从不复核**
   现象：权限腐化。
   怎么避免：季度脚本 + 责任人签字。

## 七、本章要点与练习

**要点**

- 账号四阶段：入职、在岗、转岗、离职；
- 四条边界：身份、授权、认证、审计；
- 服务账号不应有登录 shell；
- sudo 用命令白名单，禁用 `NOPASSWD: ALL`；
- 离职先禁用后归档，密钥必须轮换。

**练习**

1. 用 `awk` 找出你机器上所有可登录账号并说明用途。
2. 建一个只允许 `journalctl` 的账号并验证越权被拒。
3. 检查 `sshd_config` 的四个关键项并给出建议值。
4. 写一份离职检查单（含密钥轮换）。
5. 用 `review.py` 建立你的季度复核基线。
