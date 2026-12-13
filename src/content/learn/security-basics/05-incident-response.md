---
title: 应急响应：前 60 分钟做什么（手把手）
module: 熟练篇
summary: 从"发现异常后第一反应是重启，证据全没了"讲起，先讲清前 60 分钟的六个阶段与"先取证后处置"的顺序，再动手在一台实验机上按流程做一次演练：确认、隔离（不断网不断电）、内存与磁盘取证、上报、恢复验证。
minutes: 170
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 需要 root**：`ps`/`ss`/`lsof`/`tar` 各发行版通用；`LiME` 等内存取证工具需要内核模块，本章用 `/proc` 只读采集替代。**演练只在你有权处置的机器上进行。**

| 系统 | 装 lsof | 说明 |
| --- | --- | --- |
| Rocky 9/8 | `dnf install -y lsof` | 推荐 |
| CentOS 7 | `yum install -y lsof` | 可用 |
| Ubuntu/Debian | `apt install -y lsof` | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| root | 必须 |
| 实验机 | 不要在生产演练 |
| 200MB 空间 | 存证据包 |

```bash
id -u; which ps ss lsof tar sha256sum 2>/dev/null
mkdir -p ~/cn-lab/sec5 && cd ~/cn-lab/sec5
# 预期：root；工具路径齐全
```

## 一、先弄懂：六阶段与前 60 分钟

### 六阶段

| 阶段 | 目标 | 时间 |
| --- | --- | --- |
| 确认 | 是不是真的 | 0–10min |
| 遏制 | 阻断扩散（不破坏证据） | 10–20min |
| 取证 | 保存现场 | 20–40min |
| 上报 | 通知对的人 | 同步进行 |
| 清除 | 移除入口与后门 | 40–60min |
| 恢复 | 验证后回归 | 60min+ |

### 三条铁律

```text
1 不关机、不重启（内存与临时文件会没）
2 不断网就隔离（先改安全组/防火墙，保留连接信息）
3 每个动作都记录时间与命令（否则事后说不清）
```

### 最常被破坏的证据

| 证据 | 被什么破坏 |
| --- | --- |
| 内存中的进程/连接 | 重启 |
| `/tmp` 下的载荷 | 清理脚本 |
| 登录与命令历史 | 攻击者清理 |
| 网络连接状态 | 断网后消失 |

## 二、动手 A：确认与遏制

### 第 1 步：先做"只读"确认

```bash
echo "=== 当前用户与登录 ==="; who; last -n 5 2>/dev/null | head -5
echo "=== 异常进程（CPU/内存异常或可疑命令） ==="
ps -eo pid,ppid,user,pcpu,pmem,etime,cmd --sort=-pcpu | head -8
echo "=== 可疑网络连接 ==="
ss -tnp state established 2>/dev/null | head -8
echo "=== 最近登录失败 ==="
LOG=/var/log/secure; [ -f "$LOG" ] || LOG=/var/log/auth.log
grep 'Failed password' "$LOG" 2>/dev/null | tail -3 || echo "无"
# 预期：形成第一手现状快照（不要改动任何东西）
```

| 观察 | 可疑信号 |
| --- | --- |
| 进程 cmd 含 `/tmp/`、随机串 | 可疑载荷 |
| 进程父为 1 但无服务名 | 守护化后门 |
| 外连陌生 IP:4444 | C2 |
| 新增 UID 0 账号 | 后门账号 |

### 第 2 步：遏制（先隔离，不关机）

```bash
cat > contain.md <<'MD'
# 遏制顺序（从影响最小开始）
1 云安全组：只允许你的运维 IP 访问 22，其余全拒
2 主机防火墙：保留已建立连接，拒绝新入站
3 应用层：摘掉负载均衡后端（若在集群里）
4 最后才考虑关机（仅在无法隔离时）
MD
cat contain.md
# 预期：四级遏制，明确"不首选关机"
```

```bash
# 演示：只记录当前连接，不做实际拦截（避免影响你自己的机器）
ss -tn state established 2>/dev/null | awk 'NR>1 {print $5}' | sort | uniq -c | sort -rn | head -5 > conn_snapshot.txt
cat conn_snapshot.txt
# 预期：保存连接快照，便于隔离后对比
```

### 第 3 步：记录时间线（从第一分钟开始）

```bash
cat > timeline.md <<'MD'
| 时间 | 阶段 | 动作 | 执行人 | 证据文件 |
| --- | --- | --- | --- | --- |
| T+0 | 确认 | 发现异常外连 | 值班 | conn_snapshot.txt |
| T+5 | 确认 | 核对进程与账号 | 值班 | ps_snapshot.txt |
| T+12 | 遏制 | 安全组只放运维 IP | 水野亚美 | 安全组截图 |
| T+20 | 取证 | 采集内存与磁盘 | 火野丽 | evidence.tar.gz |
MD
cat timeline.md
# 预期：边做边记，时间精确到分钟
```

## 三、动手 B：取证（只读采集）

### 第 1 步：一键采集脚本

```bash
cat > collect.sh <<'SH'
#!/usr/bin/env bash
set -u
OUT="evidence-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$OUT"
log(){ echo "[$(date '+%F %T')] $*" | tee -a "$OUT/collect.log"; }

log "开始采集：主机 $(hostname)"

# 1 系统与时间
{ uname -a; date; uptime; } > "$OUT/system.txt" 2>&1
log "system.txt"

# 2 进程（全字段）与进程树
ps -eo pid,ppid,user,uid,gid,stat,lstart,etime,pcpu,pmem,args > "$OUT/ps.txt" 2>&1
ps -ef --forest > "$OUT/pstree.txt" 2>&1
log "ps.txt / pstree.txt"

# 3 网络连接与监听
ss -tunap > "$OUT/ss.txt" 2>&1
cat /proc/net/tcp /proc/net/udp > "$OUT/proc_net.txt" 2>/dev/null
log "ss.txt"

# 4 账号与权限
{ cat /etc/passwd; echo '---'; cat /etc/group; echo '---'; ls -l /etc/sudoers.d/ 2>/dev/null; } > "$OUT/accounts.txt" 2>&1
log "accounts.txt"

# 5 登录与命令历史
last -n 50 > "$OUT/last.txt" 2>&1
for h in /root/.bash_history /home/*/.bash_history; do
  [ -f "$h" ] && cp "$h" "$OUT/$(echo "$h" | tr '/' '_')" 2>/dev/null
done
log "history"

# 6 定时任务与自启
{ crontab -l 2>/dev/null; ls -l /etc/cron.* 2>/dev/null; systemctl list-unit-files --state=enabled 2>/dev/null | head -40; } > "$OUT/persistence.txt" 2>&1
log "persistence.txt"

# 7 可疑目录清单（不复制内容，避免带走恶意文件）
{ ls -la /tmp /var/tmp /dev/shm 2>/dev/null; } > "$OUT/tmp_listing.txt" 2>&1
log "tmp_listing.txt"

# 8 打开的文件与网络句柄（关键：谁在连谁）
command -v lsof >/dev/null && lsof -nP -i 2>/dev/null | head -100 > "$OUT/lsof_net.txt"
log "lsof_net.txt"

# 9 校验与打包
find "$OUT" -type f -exec sha256sum {} \; > "$OUT.sha256" 2>/dev/null
tar czf "$OUT.tar.gz" "$OUT" 2>/dev/null
sha256sum "$OUT.tar.gz" | tee -a "$OUT.sha256"
log "打包完成：$OUT.tar.gz"
SH
chmod +x collect.sh && ./collect.sh
# 预期：生成 evidence-*.tar.gz 与校验文件
```

| 采集项 | 价值 |
| --- | --- |
| 进程全字段 | 启动时间、父进程 |
| 网络连接 | C2 与外传 |
| 账号与 sudo | 后门账号 |
| 历史与 cron | 持久化 |
| lsof | 进程与文件/端口对应 |

### 第 2 步：内存与易失数据（只读）

```bash
OUT=$(ls -d evidence-* | tail -1)
{
  echo "=== 已加载模块（可疑 rootkit 线索） ==="; lsmod | head -30
  echo "=== /proc 中的可疑进程 cmdline ==="
  for p in /proc/[0-9]*; do
    c=$(tr '\0' ' ' < $p/cmdline 2>/dev/null)
    case "$c" in *"/tmp/"*|*"/dev/shm/"*) echo "$p: $c";; esac
  done
} > "$OUT/memory_hints.txt" 2>&1
head -10 "$OUT/memory_hints.txt"
# 预期：列出可疑路径启动的进程
```

> 真正的内存镜像需要专门工具（LiME/AVML）与足够磁盘，生产应由专业团队做；这里先保住"进程与连接"这类易失信息。

### 第 3 步：证据保管

| 要求 | 做法 |
| --- | --- |
| 完整性 | sha256 校验 + 只读存储 |
| 链条 | 谁在何时采集/移交/打开 |
| 隔离 | 不与业务机同盘 |
| 保留 | 按合规期保存 |

```bash
cat > chain.md <<'MD'
# 证据移交记录
| 时间 | 从 | 到 | 文件 | sha256 |
| --- | --- | --- | --- | --- |
| 2026-12-13 03:20 | 值班 | 安全组 | evidence-*.tar.gz | 见 .sha256 |
MD
cat chain.md
# 预期：一条可追溯的移交记录
```

## 四、动手 C：上报、清除与恢复

### 第 1 步：上报要说什么

```bash
cat > report.md <<'MD'
# 事件初报（5 分钟内发出）
- 何时发现：
- 影响范围：哪些系统/账号/数据
- 当前状态：已隔离/仍在扩散
- 已做动作：遏制与取证
- 需要谁：安全、法务、业务负责人
- 下一步：清除入口 + 全量排查
MD
cat report.md
# 预期：六项，能在 5 分钟内填完
```

| 对象 | 何时通知 |
| --- | --- |
| 直属负责人 | 确认后立即 |
| 安全团队 | 立即 |
| 业务负责人 | 影响用户时 |
| 法务/合规 | 涉及个人信息 |

### 第 2 步：清除（先找入口，再清）

| 步骤 | 动作 |
| --- | --- |
| 1 | 定位入口（弱口令/漏洞/密钥泄露） |
| 2 | 移除持久化（cron、systemd、authorized_keys） |
| 3 | 删除载荷（保留副本到证据包） |
| 4 | 改所有相关口令与密钥 |
| 5 | 补漏洞再上线 |

```bash
# 演示：检查持久化点（只读）
echo "=== 可疑 authorized_keys ==="
for f in /root/.ssh/authorized_keys /home/*/.ssh/authorized_keys; do
  [ -f "$f" ] && { echo "--- $f"; wc -l < "$f"; }
done
echo "=== 可疑 systemd 单元（非包管理器安装） ==="
ls -lt /etc/systemd/system/*.service 2>/dev/null | head -5 || echo "无自定义服务"
# 预期：列出需人工核对的位置
```

### 第 3 步：恢复与验证

| 验证 | 标准 |
| --- | --- |
| 无异常进程/连接 | 与基线对比 |
| 账号干净 | 无新增 UID0/无未知密钥 |
| 持久化干净 | cron/systemd 无异常 |
| 漏洞已补 | 入口不可再复现 |
| 业务正常 | 关键链路验证 |

```bash
cat > recover.md <<'MD'
恢复前必须：入口已封堵 + 全量排查完成 + 凭据已轮换
恢复顺序：先内部只读流量 → 10% → 50% → 100%
观察期：至少 24 小时，重点看异常外连与账号变更
MD
cat recover.md
# 预期：三步恢复与观察期
```

### 第 4 步：演练记录

```bash
cat > drill.md <<'MD'
# 演练复盘（本次）
- 从发现到隔离：__ 分钟（目标 ≤ 15）
- 从隔离到取证完成：__ 分钟（目标 ≤ 30）
- 遗漏的证据项：__
- 流程卡点：__
- 改进项（带责任人/截止）：__
MD
cat drill.md
# 预期：五个空待填，形成可改进的闭环
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 重启后查不到原因 | 破坏易失证据 | 是否先取证 |
| 清了又来 | 入口未堵/持久化未清 | cron/密钥/漏洞 |
| 说不清影响范围 | 无资产与日志 | 资产清单+日志 |
| 移交后证据无效 | 无校验/被修改 | sha256 链 |
| 恢复后又中招 | 凭据未轮换 | 口令与密钥 |

## 六、五个坑

1. **第一反应重启**
   现象：内存与连接全丢。
   怎么避免：只读确认 + 隔离。

2. **直接删可疑文件**
   现象：失去取证价值。
   怎么避免：先复制到证据包。

3. **只清不补**
   现象：二次入侵。
   怎么避免：找入口 + 轮换凭据。

4. **不记录时间**
   现象：复盘与合规都过不去。
   怎么避免：边做边记。

5. **演练当考试**
   现象：真实事件手忙脚乱。
   怎么避免：按真实流程走一遍。

## 七、本章要点与练习

**要点**

- 六阶段：确认、遏制、取证、上报、清除、恢复；
- 不关机、不断网、全程记录；
- 先取证后清理，证据要校验与移交记录；
- 清除的关键是找入口 + 清持久化 + 换凭据；
- 演练要按真实流程，产出改进项。

**练习**

1. 用 `collect.sh` 在你机器上跑一次，检查证据包内容是否齐全。
2. 在 `timeline.md` 里记录一次"模拟发现"的完整时间线。
3. 找出本机所有持久化点（cron/systemd/authorized_keys）。
4. 写一份 5 分钟内能发出的初报模板。
5. 组织一次 60 分钟桌面演练并填 `drill.md`。
