---
title: 第 9 章 · 巡检与备份脚本：两份能直接跑的运维脚本
module: 进阶篇
summary: 写磁盘、内存、服务、证书巡检脚本，再写带保留策略、校验与告警的备份脚本。
minutes: 50
---

## 一、先弄懂它是什么

想象物业每天巡查电梯、水电、门禁：先只读查看，发现隐患按轻重分级记录。巡检脚本干的就是这件事；备份脚本则像把东西收进仓库：登记批号、约定保留期、出库前先验收。

一句话定义：巡检脚本定时采集关键指标、按阈值分级、用退出码告诉监控有没有问题；备份脚本把源目录打包、校验、原子落地、按保留份数清理旧档，失败必须告警。边界：巡检不做任何修改；本地备份不替代异地副本和恢复演练。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 巡检 | 只读采集磁盘、内存、服务、证书等指标并按阈值分级的脚本 |
| 阈值 | 判定正常/警告/故障的分界值，如磁盘 90%、证书剩余 14 天 |
| 保留策略 | 只保留最近 N 份备份，更早的自动删除，防止磁盘占满 |
| 校验 | 打包后列出压缩包内容，确认能解开，而不是只看文件大小 |
| 原子落地 | 先写临时文件，校验通过后 mv 到正式路径，避免留下半个备份 |
| 告警 | 失败时主动发出通知（日志标记/消息/监控指标），而不是只写本地日志 |
| 退出码 | 脚本成败的整数标记，监控靠它判断要不要告警 |
| inode | 文件系统给文件分配的编号，inode 耗尽时空间看着还够也写不进文件 |

## 二、动手：跑通巡检脚本和备份脚本

**Step 1｜确认依赖命令与练习目录**

巡检脚本依赖 `awk`、`df`、`openssl`、`systemctl`，先确认它们在不在。

```bash
mkdir -p ~/lab/ops && cd ~/lab/ops
command -v awk df openssl systemctl
# 预期：四个命令路径各打印一行；缺哪个先装哪个
```

某行报 command not found，先补对应工具，再往下走。

**Step 2｜写巡检脚本（只读，不改系统）**

四个检查各自独立，一条挂掉不影响其他；退出码非 0 表示有故障，可被监控直接消费。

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

**Step 3｜跑一遍，读分级输出与退出码**

```bash
./inspect.sh; echo "退出码=$?"
# 预期：每条检查一行 INFO/WARN/ERROR；有问题退出码=1，全过=0
```

某条一直 unreachable，先查本机出网与 DNS；无 systemd 的容器里服务检查会全部报 down，属环境限制。

**Step 4｜写备份脚本（保留策略 + 校验 + 告警位）**

先写临时文件、校验能解开再 mv；旧档按 KEEP 份清理；失败处用 ALERT 前缀，便于监控或消息通道抓出。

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
# 预期：backup 目录出现 app_时间戳.tgz，日志打印大小；退出码=0
```

**Step 5｜故意弄坏：源目录不存在**

```bash
SRC=/nonexistent/data ./backup.sh
# 预期：日志打印 ALERT: src missing，退出码非 0，DST 里不产生半个压缩包
```

仍留下 `.tmp_` 文件，先查 trap 是否在打包前注册。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 巡检退出码为 1，但日志全是 INFO | 某条检查记成了 ERROR，WARN 计数被累加 | 逐条对日志里的 ERROR 行，定位是哪一项 |
| 证书检查报 unreachable | 本机出网受限、DNS 不通或 443 被拦 | `openssl s_client -connect example.com:443` 手动连一次 |
| 备份校验失败退出 | 压缩包不完整（磁盘满、中断、源文件变动） | 看 `tar -tzf` 报错；检查 DST 空间与源目录是否正在被写入 |
| 备份目录旧文件越攒越多 | 保留策略没生效，文件名不匹配 `app_*.tgz` | `ls -1t "$DST"/app_*.tgz` 核对命名与 KEEP 值 |
| 巡检把系统改坏了 | 脚本里混入了 mkdir/rm/systemctl 写操作 | 通读脚本，巡检只允许读命令（df/awk/is-active 等） |
| 备份成功但没人知道失败 | 失败只写本地日志，没接告警通道 | 把 ALERT 行接到消息/监控指标，核对上次备份时间 |
| 磁盘看着有空间却写不进 | inode 耗尽（小文件过多） | `df -i` 对比 inode 使用率 |

## 四、五个坑

1. **巡检脚本顺手改系统**：巡检定位是只读采集，一旦在里面加清理、重启、改配置，一次误触发就可能动到生产。检查命令应全是只读的，监控脚本不能变成事故源。
2. **打包后不校验**：只看压缩包生成了、大小不为零就当作成功，包可能是坏的，恢复时才发现解不开。必须 `tar -tzf` 列出内容确认能解开，再落地。
3. **没有保留策略**：备份天天跑、旧档从不清理，磁盘先满，新备份失败，老备份也被挤出。固定 KEEP 份数，按时间排序删掉超出部分。
4. **备份失败只写本地日志**：机器没人盯本地日志，失败就被掩盖。失败路径必须带 ALERT 标记并接到告警通道，监控里要有"上次备份时间"这条指标。
5. **把本地备份当成有备份**：本地副本不防机器或机房整体丢失，从没恢复演练过的备份等于没验证过。必须定期恢复到临时目录验一遍，并保留异地副本。

## 五、检查清单

```text
[ ] 巡检脚本覆盖磁盘、内存、服务、证书四类检查，全程只读
[ ] 我能用退出码判断巡检是否有故障，日志分 INFO/WARN/ERROR 三级
[ ] 备份脚本先写临时文件、校验通过后再 mv 落地
[ ] 我能说出保留策略怎么实现，KEEP 份以外的旧档被自动删除
[ ] 备份失败路径带 ALERT 标记，并接到告警通道
[ ] 我在 ~/lab/ops 里跑通过 inspect.sh 和 backup.sh 各一次
[ ] 我知道备份还需要异地副本与定期恢复演练
[ ] 我故意把 SRC 指向不存在目录，验证了失败退出且不留半成品
```
