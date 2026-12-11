---
title: 第 9 章 · 巡检与备份脚本：两份能直接跑的运维脚本
module: 进阶篇
summary: 写磁盘、内存、服务、证书巡检脚本，再写带保留策略、校验与告警的备份脚本。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **Shell**：bash 4.0+（`bash --version`），Linux / macOS / WSL 均可
- **权限**：普通用户即可，涉及系统目录时才用 `sudo`
- **编辑器**：任意文本编辑器，注意保存为 LF 换行
- **前置章节**：[第 1 章](/wild-think/learn/shell/01-what-is-a-script/) 已跑通第一个脚本

> Windows 用户请用 WSL 或 Git Bash，PowerShell 语法不同，本章命令不适用。

## 一、先弄懂它是什么

想象物业每天巡查电梯、水电、门禁：先只读查看，发现隐患按轻重分级记录。巡检脚本干的就是这件事；备份脚本则像把东西收进仓库：登记批号、约定保留期、出库前先验收。巡检脚本定时采集关键指标、按阈值分级、用退出码告诉监控有没有问题；备份脚本把源目录打包、校验、原子落地、按保留份数清理旧档，失败必须告警。巡检不做任何修改；本地备份不替代异地副本和恢复演练。

### 巡检的四类检查与阈值

巡检是只读采集磁盘、内存、服务、证书等指标并按阈值分级的脚本。阈值是判定正常、警告、故障的分界值，如磁盘 90%、证书剩余 14 天。四个检查各自独立，一条挂掉不影响其他；退出码非 0 表示有故障，可被监控直接消费。证书检查看剩余天数，服务检查用 systemctl is-active 判断是否 active。

### 退出码与分级日志

退出码是脚本成败的整数标记，监控靠它判断要不要告警。日志分 INFO、WARN、ERROR 三级：正常项记 INFO，超阈值项累加 WARN 计数并记 ERROR，结束时按 WARN 是否为 0 退出。某条检查记成 ERROR 而计数未累加，会出现退出码为 1 但日志全是 INFO 的不一致。

### 备份的打包与校验

校验是打包后列出压缩包内容，确认能解开，而不是只看文件大小。打包后不校验，只看生成了、大小不为零就当成功，包可能是坏的，恢复时才发现解不开。必须 tar -tzf 列出内容确认能解开，再落地。压缩包不完整可能由磁盘满、中断、源文件变动导致。

### 原子落地与临时文件

原子落地是先写临时文件，校验通过后 mv 到正式路径，避免留下半个备份。trap 在打包前注册，退出时清理临时文件；仍留下 .tmp_ 文件，先查 trap 是否在打包前注册。mv 是同文件系统内的原子改名，不会出现写到一半被当成正式备份的路径。

### 保留策略与旧档清理

保留策略是只保留最近 N 份备份，更早的自动删除，防止磁盘占满。固定 KEEP 份数，按时间排序删掉超出部分；文件名要匹配通配规则，否则保留策略不生效，旧文件越攒越多。

### 告警与备份可用性

告警是失败时主动发出通知即日志标记、消息、监控指标，而不是只写本地日志。失败只写本地日志，机器没人盯就被掩盖；失败路径必须带 ALERT 标记并接到告警通道，监控里要有上次备份时间这条指标。本地副本不防机器或机房整体丢失，从没恢复演练过的备份等于没验证过，必须定期恢复到临时目录验一遍并保留异地副本。

### inode 与空间边界

inode 是文件系统给文件分配的编号，inode 耗尽时空间看着还够也写不进文件。磁盘看着有空间却写不进，先 df -i 对比 inode 使用率，而不是只看 df -h 的剩余容量。巡检脚本里磁盘检查也应同时关注 inode 压力。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 巡检 | 只读采集指标并按阈值分级的脚本 |
| 阈值 | 判定正常警告故障的分界值 |
| 保留策略 | 只留最近 N 份，更早自动删除 |
| 校验 | 列出压缩包内容确认能解开 |
| 原子落地 | 先写临时文件，校验通过后 mv 正式路径 |
| 告警 | 失败主动通知，不只写本地日志 |
| 退出码 | 脚本成败整数标记，监控据此告警 |
| inode | 文件编号，耗尽时空余空间也写不进 |

合格运维脚本与事故源脚本的差别在只读边界、校验落地、保留清理、告警到位、备份可用：

- 合格：巡检全是只读命令分级输出退出码，备份先临时文件校验再 mv，KEEP 份外旧档自动删，失败带 ALERT 接通道，定期恢复演练加异地副本。
- 不合格：巡检混入写操作，打包不校验，无保留策略旧档堆积，失败只写本地日志，把本地备份当成有备份。

**底线：巡检只读不改系统，用退出码和分级日志交付；备份先写临时文件、tar -tzf 校验通过再 mv；固定 KEEP 份数按时间清理旧档；失败路径带 ALERT 接告警通道；本地备份要配异地副本并定期恢复演练；空间不够先区分磁盘满还是 inode 耗尽。**

## 二、动手：跑通巡检脚本和备份脚本

1. 确认依赖命令与练习目录：

```bash
mkdir -p ~/lab/ops && cd ~/lab/ops
command -v awk df openssl systemctl
# 预期：四个命令路径各打印一行；缺哪个先装哪个
```

2. 写只读巡检脚本：

```bash
cat > inspect.sh <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
WARN=0
log() { printf '%s [%s] %s\n' "$(date '+%F %T')" "${2:-INFO}" "$1" >&2; }
bad() { WARN=$((WARN+1)); log "$1" ERROR; }
check_disk() {
  while read -r pct mount; do
    (( pct >= 90 )) && bad "disk ${mount} ${pct}%" || log "disk ${mount} ${pct}%" INFO
  done < <(df -P | awk 'NR>1 {gsub("%","",$5); print $5, $6}')
}
check_mem() {
  local avail=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
  (( avail < 500 )) && bad "mem available ${avail}MB" || log "mem available ${avail}MB" INFO
}
check_service() { for s in "$@"; do systemctl is-active --quiet "$s" && log "svc $s active" INFO || bad "svc $s down"; done; }
check_cert() {
  local host=$1 days left
  days=$(echo | openssl s_client -servername "$host" -connect "$host:443" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)
  [[ -z "$days" ]] && { bad "cert $host unreachable"; return; }
  left=$(( ( $(date -d "$days" +%s) - $(date +%s) ) / 86400 ))
  (( left < 14 )) && bad "cert $host ${left}d left" || log "cert $host ${left}d left" INFO
}
check_disk; check_mem; check_service sshd; check_cert example.com
(( WARN == 0 )) && log "all checks passed" INFO || log "${WARN} issue(s)" WARN
exit $(( WARN > 0 ))
EOF
chmod +x inspect.sh
```

3. 跑一遍读分级输出与退出码：

```bash
./inspect.sh; echo "退出码=$?"
# 预期：每条一行 INFO/WARN/ERROR；有问题退出码=1，全过=0
```

4. 写备份脚本：

```bash
cat > backup.sh <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
SRC=${SRC:-$HOME/lab/ops/data}; DST=${DST:-$HOME/lab/ops/backup}; KEEP=${KEEP:-7}
log() { printf '%s %s\n' "$(date '+%F %T')" "$*" >&2; }
[[ -d "$SRC" ]] || { log "ALERT: src missing: $SRC"; exit 1; }
mkdir -p "$DST"
ts=$(date +%F_%H%M%S); tmp="$DST/.tmp_$ts.tgz"
trap 'rm -f "$tmp"' EXIT
tar -C "$(dirname "$SRC")" --exclude='*/cache' -czf "$tmp" "$(basename "$SRC")"
tar -tzf "$tmp" >/dev/null || { log "ALERT: verify failed: $tmp"; exit 1; }
mv "$tmp" "$DST/app_$ts.tgz"
ls -1t "$DST"/app_*.tgz | tail -n +$((KEEP+1)) | xargs -r rm -f
log "backup ok: app_$ts.tgz ($(du -h "$DST/app_$ts.tgz" | cut -f1))"
EOF
chmod +x backup.sh
mkdir -p ~/lab/ops/data && echo sample > ~/lab/ops/data/a.txt
./backup.sh; echo "退出码=$?"
```

5. 故意弄坏源目录验证失败路径：

```bash
SRC=/nonexistent/data ./backup.sh
# 预期：日志打印 ALERT: src missing，退出码非 0，DST 不产生半个压缩包
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 巡检退出码 1 但日志全是 INFO | 某条检查记成 ERROR，WARN 计数被累加 | 逐条对日志 ERROR 行，定位是哪一项 |
| 证书检查报 unreachable | 本机出网受限、DNS 不通或 443 被拦 | openssl s_client 手动连一次 443 |
| 备份校验失败退出 | 压缩包不完整，磁盘满、中断或源文件变动 | 看 tar -tzf 报错，查 DST 空间与源目录是否在写 |
| 备份目录旧文件越攒越多 | 保留策略没生效，文件名不匹配通配 | ls -1t 核对命名与 KEEP 值 |
| 巡检把系统改坏了 | 脚本混入 mkdir/rm/systemctl 写操作 | 通读脚本，巡检只允许读命令 |
| 备份成功但没人知道失败 | 失败只写本地日志，没接告警通道 | ALERT 行接消息或监控指标，核对上次备份时间 |
| 磁盘有空间却写不进 | inode 耗尽，小文件过多 | df -i 对比 inode 使用率 |

## 四、五个坑

1. **巡检脚本顺手改系统**
   现象：一次误触发就动到生产。
   原因：巡检定位只读采集，却加了清理、重启、改配置。
   怎么避免：检查命令全是只读的 df、awk、is-active，监控脚本不能变成事故源。

2. **打包后不校验**
   现象：包是坏的，恢复时才发现解不开。
   原因：只看压缩包生成、大小不为零就当成功。
   怎么避免：tar -tzf 列出内容确认能解开，再落地。

3. **没有保留策略**
   现象：磁盘先满，新备份失败，老备份也被挤出。
   原因：备份天天跑、旧档从不清理。
   怎么避免：固定 KEEP 份数，按时间排序删掉超出部分。

4. **备份失败只写本地日志**
   现象：机器没人盯本地日志，失败被掩盖。
   原因：失败路径未接告警通道。
   怎么避免：失败带 ALERT 标记接告警通道，监控保留上次备份时间指标。

5. **把本地备份当成有备份**
   现象：机器或机房整体丢失，副本一起没了。
   原因：本地副本不防整体丢失，且从没恢复演练。
   怎么避免：定期恢复到临时目录验一遍，并保留异地副本。

## 五、检查清单

```
[ ] 巡检脚本覆盖磁盘、内存、服务、证书四类检查，全程只读
[ ] 能用退出码判断巡检是否有故障，日志分 INFO/WARN/ERROR 三级
[ ] 备份脚本先写临时文件、校验通过后再 mv 落地
[ ] 能说出保留策略怎么实现，KEEP 份以外旧档被自动删除
[ ] 备份失败路径带 ALERT 标记，并接到告警通道
[ ] 在练习目录跑通过 inspect.sh 和 backup.sh 各一次
[ ] 知道备份还需要异地副本与定期恢复演练
[ ] 故意把 SRC 指向不存在目录，验证失败退出且不留半成品
[ ] 知道 inode 耗尽时空余空间也写不进，df -i 单独核对
[ ] 理解 trap 在打包前注册，退出时清理临时文件
```
