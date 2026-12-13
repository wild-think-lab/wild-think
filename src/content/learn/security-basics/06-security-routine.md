---
title: 把安全变成日常：每月一次的六件事（手把手）
module: 熟练篇
summary: 从"安全只在出事和等保检查时才想起"讲起，先讲清月度安全例程的六件事与各自判据，再动手写一个能真跑的月度巡检脚本：补丁、权限、备份、日志、暴露面、演练，输出一份可交差的报告。
minutes: 170
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 需要 root**：补丁检查两系命令不同（`dnf check-update`/`yum check-update` vs `apt list --upgradable`）；备份工具本章用 `tar`，通用。

| 系统 | 检查补丁 | 包列表 |
| --- | --- | --- |
| Rocky 9/8 | `dnf check-update` | `rpm -qa` |
| CentOS 7 | `yum check-update` | `rpm -qa` |
| Ubuntu/Debian | `apt list --upgradable` | `dpkg -l` |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| root | 检查类操作 |
| 200MB 空间 | 备份实验 |
| 30 分钟 | 跑完六件事 |

```bash
id -u; command -v dnf yum apt 2>/dev/null | head -3
mkdir -p ~/cn-lab/sec6 && cd ~/cn-lab/sec6
# 预期：root；包管理器路径
```

## 一、先弄懂：六件事与判据

### 六件事

| # | 事项 | 目标 | 判据 |
| --- | --- | --- | --- |
| 1 | 补丁 | 高危漏洞不过月 | 高危补丁 0 未装 |
| 2 | 权限 | 账号与 sudo 干净 | 无未知 UID0/无过宽 sudo |
| 3 | 备份 | 能恢复 | 每月一次真实恢复演练 |
| 4 | 日志 | 有留、有人看 | 关键日志连续、告警有处理 |
| 5 | 暴露面 | 无多余端口 | 公网端口 = 白名单 |
| 6 | 演练 | 流程可用 | 每季一次，月度查预案是否更新 |

### 为什么是"每月"

```text
每周太频繁（噪音大、没人看）
每季太稀疏（漏洞窗口太长）
每月：与补丁节奏、合规检查、复盘周期都对得上
```

### 输出的三样东西

| 产物 | 给谁 |
| --- | --- |
| 巡检报告 | 自己/lead |
| 问题清单（带责任人） | 相关团队 |
| 下月重点 | 自己 |

## 二、动手 A：补丁与权限

### 第 1 步：检查补丁

```bash
cat > check_patch.sh <<'SH'
#!/usr/bin/env bash
echo "=== 系统 ==="; (. /etc/os-release 2>/dev/null; echo "$PRETTY_NAME")
echo "=== 可更新数量 ==="
if command -v dnf >/dev/null; then
  n=$(dnf -q check-update 2>/dev/null | grep -c '^[a-zA-Z0-9]' || true); echo "dnf: $n 个可更新"
  dnf -q check-update --security 2>/dev/null | head -10 || true
elif command -v yum >/dev/null; then
  n=$(yum -q check-update 2>/dev/null | grep -c '^[a-zA-Z0-9]' || true); echo "yum: $n 个可更新"
  echo "（CentOS 7 需装 yum-plugin-security 才有安全更新分类）"
elif command -v apt >/dev/null; then
  n=$(apt list --upgradable 2>/dev/null | grep -c upgradable || true); echo "apt: $n 个可更新"
  apt list --upgradable 2>/dev/null | grep -i security | head -5 || true
fi
echo "=== 内核版本与运行版本 ==="
uname -r
rpm -q kernel 2>/dev/null | tail -2 || dpkg -l 'linux-image*' 2>/dev/null | tail -2
SH
chmod +x check_patch.sh && ./check_patch.sh
# 预期：给出可更新数量与内核版本（若内核与运行不一致 → 需重启）
```

| 判据 | 动作 |
| --- | --- |
| 高危补丁 > 0 | 本月内装 |
| 内核更新未重启 | 安排窗口重启 |
| EOL 系统 | 上迁移计划（CentOS 7 已 EOL） |

### 第 2 步：检查权限

```bash
cat > check_perm.sh <<'SH'
#!/usr/bin/env bash
echo "=== UID 0 账号 ==="
awk -F: '$3==0 {print $1}' /etc/passwd
echo "=== 可登录账号 ==="
awk -F: '$7 !~ /(nologin|false)$/ {printf "%s ", $1}' /etc/passwd; echo
echo "=== sudo 组 ==="
getent group wheel sudo 2>/dev/null | cut -d: -f4
echo "=== 过宽 sudo ==="
grep -rhE 'NOPASSWD: *ALL|ALL=\(ALL' /etc/sudoers /etc/sudoers.d/ 2>/dev/null | head -5 || echo "无"
echo "=== root 公钥数 ==="
wc -l < /root/.ssh/authorized_keys 2>/dev/null || echo 0
echo "=== 空口令账号 ==="
awk -F: '($2==""){print $1}' /etc/shadow 2>/dev/null || echo "无权限"
SH
chmod +x check_perm.sh && ./check_perm.sh
# 预期：五项现状
```

### 第 3 步：把结果记成对比基线

```bash
cat > baseline.py <<'PY'
import json, datetime

baseline = {
    'month': '2026-12',
    'uid0': ['root'],
    'login_users': 3,
    'sudo_members': 2,
    'wide_sudo': 0,
    'empty_pw': 0,
    'public_ports': [22, 80, 443],
}
print('本月基线:', json.dumps(baseline, ensure_ascii=False))
print('下月对比：任何一项数值上升都要说明原因')
PY
python3 baseline.py
# 预期：形成可比对的快照
```

## 三、动手 B：备份、日志、暴露面

### 第 1 步：备份并**真的恢复一次**

```bash
cat > backup_restore.sh <<'SH'
#!/usr/bin/env bash
set -eu
SRC=/etc
BKP=backup-$(date +%Y%m%d).tar.gz
tar czf "$BKP" "$SRC" 2>/dev/null || { echo "备份失败"; exit 1; }
echo "备份: $BKP $(du -h "$BKP" | cut -f1)"
sha256sum "$BKP" > "$BKP.sha256"
# 恢复演练（恢复到临时目录，不动系统）
TMP=$(mktemp -d)
tar xzf "$BKP" -C "$TMP"
diff -r "$SRC" "$TMP/etc" >/dev/null 2>&1 && echo "恢复校验: 一致" || echo "恢复校验: 有差异（检查权限/文件类型）"
du -sh "$TMP" | cut -f1
rm -rf "$TMP"
SH
chmod +x backup_restore.sh && sudo ./backup_restore.sh
# 预期：备份成功 + 恢复校验一致
```

> 只有"恢复成功"才算备份有效；备份文件损坏是常见坑。

| 判据 | 说明 |
| --- | --- |
| 能解压 | 压缩包完整 |
| 内容一致 | 关键文件齐全 |
| 耗时可知 | 恢复要多久 |
| 有异地副本 | 不与本机同盘 |

### 第 2 步：日志连续性

```bash
cat > check_logs.sh <<'SH'
#!/usr/bin/env bash
LOG=/var/log/secure; [ -f "$LOG" ] || LOG=/var/log/auth.log
echo "日志文件: $LOG"
[ -f "$LOG" ] && echo "大小: $(du -h "$LOG" | cut -f1)  行数: $(wc -l < "$LOG")" || echo "缺失"
echo "=== 最近记录时间 ==="
tail -1 "$LOG" 2>/dev/null | cut -c1-60
echo "=== 轮转配置 ==="
ls /etc/logrotate.d/ 2>/dev/null | head -5
echo "=== auditd ==="
systemctl is-active auditd 2>/dev/null || echo "未运行"
auditctl -l 2>/dev/null | wc -l
echo "=== 时间同步 ==="
timedatectl 2>/dev/null | grep -E 'synchronized|NTP' || chronyc tracking 2>/dev/null | head -3 || echo "无 chrony"
SH
chmod +x check_logs.sh && sudo ./check_logs.sh
# 预期：日志在写、审计在跑、时间同步正常
```

| 判据 | 不合格表现 |
| --- | --- |
| 日志连续 | 中间断档（重启/磁盘满） |
| 轮转生效 | 单文件几个 GB |
| 时间同步 | `synchronized: no` |
| 审计规则 | 0 条 |

### 第 3 步：暴露面

```bash
cat > check_surface.py <<'PY'
import subprocess, json

out = subprocess.run('ss -ltn', shell=True, capture_output=True, text=True).stdout
ports = set()
for line in out.splitlines()[1:]:
    p = line.split()
    if len(p) >= 4 and (p[3].startswith('0.0.0.0') or p[3].startswith('[::]') or p[3].startswith('*')):
        ports.add(int(p[3].rpartition(':')[2]))

ALLOW = {22, 80, 443}
extra = sorted(ports - ALLOW)
print('公网绑定端口:', sorted(ports))
print('不在白名单:', extra if extra else '无')
if extra:
    print('处理：改绑 127.0.0.1 或加防火墙白名单')
print(json.dumps({'public_ports': sorted(ports), 'extra': extra}, ensure_ascii=False))
PY
python3 check_surface.py
# 预期：不在白名单的端口被列出
```

## 四、动手 C：演练与月报

### 第 1 步：月度演练（15 分钟桌演）

| 场景 | 问题 |
| --- | --- |
| 弱口令被登 | 怎么发现？多久发现？ |
| 密钥泄露 | 怎么轮换？影响哪些系统？ |
| 备份损坏 | 还有别的副本吗？ |
| 主机被控 | 谁有权隔离？ |

```bash
cat > drill.md <<'MD'
# 本月桌演记录
场景：运维账号口令泄露，攻击者凌晨登录
Q1 发现：失败登录告警 + 异常时段登录规则 → 预计 10 分钟内
Q2 处置：禁用账号 + 隔离主机 + 轮换所有共享密钥
Q3 缺口：__（本次发现）
改进项：__（责任人/截止）
MD
cat drill.md
# 预期：一次桌演产出至少一条改进项
```

### 第 2 步：一键月度巡检

```bash
cat > monthly_all.sh <<'SH'
#!/usr/bin/env bash
set -u
OUT="sec-report-$(date +%Y%m).md"
{
echo "# 安全月度巡检 $(date +%F)"
echo
echo "## 1 补丁"; ./check_patch.sh 2>&1 | head -12
echo
echo "## 2 权限"; ./check_perm.sh 2>&1 | head -16
echo
echo "## 3 备份"; ./backup_restore.sh 2>&1 | tail -4
echo
echo "## 4 日志"; ./check_logs.sh 2>&1 | head -14
echo
echo "## 5 暴露面"; python3 check_surface.py 2>&1
echo
echo "## 6 演练"; head -6 drill.md 2>/dev/null
} > "$OUT" 2>&1
echo "报告已生成: $OUT"
grep -c '^##' "$OUT"
SH
chmod +x monthly_all.sh && sudo ./monthly_all.sh
# 预期：生成六段报告
```

### 第 3 步：月报怎么写得有用

| 段落 | 内容 |
| --- | --- |
| 结论 | 本月风险等级与三件最该做的事 |
| 数据 | 六项指标与上月对比 |
| 问题 | 带责任人与截止 |
| 下月 | 一项重点改进 |

```bash
cat > report_template.md <<'MD'
# 2026-12 安全月报
## 结论
本月整体可控；最需处理：高危急补丁 3 个、公网 8080 未收敛。

## 数据（与 11 月对比）
| 项 | 11 月 | 12 月 | 变化 |
| --- | --- | --- | --- |
| 高危补丁未装 | 5 | 3 | ↓ |
| 超宽 sudo | 1 | 0 | ↓ |
| 公网非白名单端口 | 2 | 1 | ↓ |
| 恢复演练 | 未做 | 通过 | ✅ |

## 问题与责任人
| 问题 | 责任人 | 截止 |
| --- | --- | --- |
| 8080 改绑内网 | 水野亚美 | 12-20 |
| 3 个高危补丁 | 火野丽 | 12-18 |

## 下月重点
完成 CentOS 7 剩余机器的迁移评估。
MD
cat report_template.md
# 预期：四段，可直接套用
```

### 第 4 步：排进日历

```bash
cat > schedule.md <<'MD'
- 每月 1 日：跑 monthly_all.sh，生成报告
- 每月 5 日：问题清单过一遍，确认责任人与截止
- 每季末：一次真实恢复演练 + 一次安全桌演
- 每年：EOL 评估、证书与密钥轮换计划
MD
cat schedule.md
# 预期：四项固定节奏
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 补丁长期不装 | 无窗口/怕影响业务 | 分批 + 回滚 |
| 备份从未恢复过 | 只备不验 | 月度恢复演练 |
| 日志断档 | 磁盘满/轮转错 | `df`、logrotate |
| 端口越开越多 | 无上线检查 | 暴露面台账 |
| 巡检报告没人看 | 只有数据没结论 | 三件最该做的事 |

## 六、五个坑

1. **只打补丁不重启**
   现象：内核漏洞仍在。
   怎么避免：记录待重启项。

2. **备份不验证**
   现象：真需要时恢复不了。
   怎么避免：每月恢复一次。

3. **巡检做成截图大赛**
   现象：没人看。
   怎么避免：结论 + 三件事。

4. **问题无责任人**
   现象：永远不修。
   怎么避免：责任人 + 截止。

5. **CentOS 7 继续硬撑**
   现象：无补丁可用。
   怎么避免：迁移计划。

## 七、本章要点与练习

**要点**

- 六件事：补丁、权限、备份、日志、暴露面、演练；
- 每月一次，与补丁/合规/复盘节奏对齐；
- 备份必须恢复验证；
- 巡检输出要"结论 + 数据 + 问题 + 下月重点"；
- 每个问题必须有责任人和截止。

**练习**

1. 跑 `check_patch.sh`，列出你机器的高危待装补丁。
2. 用 `backup_restore.sh` 做一次 `/etc` 备份与恢复校验。
3. 用 `check_surface.py` 找出不在白名单的公网端口。
4. 用 `monthly_all.sh` 生成一份完整月报。
5. 给你的团队定一份"每月安全例程"日历。
