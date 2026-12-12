---
title: 第 9 章 · 巡检与备份脚本：两份能直接跑的运维脚本（手把手）
module: 进阶篇
summary: 从"每天手工敲十条命令看机器状态"讲起，先把巡检脚本从单条命令做成结构化报告（含阈值与退出码），再把备份脚本做成增量+校验+保留+异地，最后接进定时任务并验证一次失败告警。
minutes: 110
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；巡检取数命令（`df`/`free`/`ss`/`systemctl`）各发行版一致，但日志路径不同（`/var/log/messages` vs `/var/log/syslog`）。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| 系统 | Rocky 9 / Ubuntu 22.04 | 能 sudo |
| 已有 | 第 6–8 章（定时、重定向、错误处理） | 本章要用 |
| 工具 | `tar`、`rsync`、`gzip`、`systemctl` | 系统自带 |
| 目录 | `mkdir -p ~/sh-lab/ops && cd ~/sh-lab/ops` | |

```bash
mkdir -p ~/sh-lab/ops && cd ~/sh-lab/ops
which tar rsync gzip awk
# 预期：四个路径都在（rsync 没有就装：dnf/apt install rsync）
```

## 一、先弄懂：运维脚本的三个标准

| 标准 | 含义 | 不达标的后果 |
| --- | --- | --- |
| **可判定** | 每项检查有阈值与结论（OK/WARN/CRIT） | 报告一堆数字，看不出好坏 |
| **可退出** | 有异常时退出码非 0 | 定时任务永远"成功"，告警不响 |
| **可追溯** | 输出写日志、带时间戳 | 出问题查不到当时状态 |

**"打印一堆命令输出"不是巡检脚本**，那是命令备忘录。真正的巡检脚本给结论。

### 阈值从哪来

| 指标 | WARN | CRIT | 依据 |
| --- | --- | --- | --- |
| 磁盘使用率 | 80% | 90% | 留出日志增长与临时文件空间 |
| 内存可用 | < 20% | < 10% | 避免 OOM |
| 负载（1 分钟） | > 核数 | > 2×核数 | 排队明显 |
| 服务状态 | degraded | failed | 直接影响业务 |
| 证书剩余天数 | < 30 天 | < 7 天 | 留出变更窗口 |

### 备份的五个要素

```
1. 备什么（范围）  2. 备到哪（本地+异地）  3. 怎么备（全量/增量）
4. 保留多久（轮转）  5. 怎么证明能恢复（校验 + 演练）
```

**第 5 条最常被忽略**：没有恢复验证的备份等于没有备份。

## 二、动手 A：巡检脚本

### 第 1 步：骨架与阈值

```bash
cat > inspect.sh <<'EOF'
#!/usr/bin/env bash
set -uo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export LANG=C.UTF-8

DISK_WARN=80; DISK_CRIT=90
MEM_WARN=20;  MEM_CRIT=10
LOAD_FACTOR_WARN=1; LOAD_FACTOR_CRIT=2

CRIT=0; WARN=0
declare -a REPORT

add() {  # add 级别 描述
  REPORT+=("$1|$2")
  case $1 in
    CRIT) CRIT=$((CRIT+1));;
    WARN) WARN=$((WARN+1));;
  esac
}
EOF

cat >> inspect.sh <<'EOF'
check_disk() {
  while read -r pct mnt; do
    pct=${pct%\%}
    if   (( pct >= DISK_CRIT )); then add CRIT "磁盘 $mnt 使用 ${pct}%"
    elif (( pct >= DISK_WARN )); then add WARN "磁盘 $mnt 使用 ${pct}%"
    else add OK "磁盘 $mnt 使用 ${pct}%"; fi
  done < <(df -P -x tmpfs -x devtmpfs | awk 'NR>1{print $5, $6}')
}

check_mem() {
  local avail total pct
  read -r total avail < <(free -m | awk '/^Mem:/{print $2, $7}')
  pct=$(( avail * 100 / total ))
  if   (( pct <= MEM_CRIT )); then add CRIT "内存可用 ${pct}% (${avail}M/${total}M)"
  elif (( pct <= MEM_WARN )); then add WARN "内存可用 ${pct}% (${avail}M/${total}M)"
  else add OK "内存可用 ${pct}% (${avail}M/${total}M)"; fi
}

check_load() {
  local nproc l1
  nproc=$(nproc)
  l1=$(awk '{print $1}' /proc/loadavg)
  awk -v l="$l1" -v n="$nproc" -v w="$LOAD_FACTOR_WARN" -v c="$LOAD_FACTOR_CRIT" '
    BEGIN{
      if (l > n*c) exit 2; else if (l > n*w) exit 1; else exit 0
    }'
  case $? in
    2) add CRIT "负载 $l1 超过 ${nproc}×${LOAD_FACTOR_CRIT}";;
    1) add WARN "负载 $l1 超过 ${nproc}×${LOAD_FACTOR_WARN}";;
    *) add OK   "负载 $l1（${nproc} 核）";;
  esac
}

check_service() {
  local svc=$1
  if ! systemctl list-unit-files "$svc.service" >/dev/null 2>&1; then
    add WARN "服务 $svc 不存在"; return
  fi
  if systemctl is-active --quiet "$svc"; then
    add OK "服务 $svc active"
  else
    add CRIT "服务 $svc 未运行（$(systemctl is-active "$svc")）"
  fi
}

print_report() {
  local line
  echo "==== 巡检报告 $(date '+%F %T') $(hostname) ===="
  for line in "${REPORT[@]}"; do
    printf '%-5s %s\n' "${line%%|*}" "${line#*|}"
  done
  echo "==== 汇总：CRIT=$CRIT WARN=$WARN OK=$(( ${#REPORT[@]} - CRIT - WARN )) ===="
}

main() {
  check_disk
  check_mem
  check_load
  check_service sshd
  check_service crond
  print_report
  (( CRIT > 0 )) && exit 2
  (( WARN > 0 )) && exit 1
  exit 0
}
main "$@"
EOF

chmod +x inspect.sh
./inspect.sh; echo "rc=$?"
# 预期：分级别输出 OK/WARN/CRIT 与汇总，rc=0 或 1
```

**`(( CRIT > 0 )) && exit 2`**：CRIT 用 2、WARN 用 1，上层可以按码决定是否叫醒人。

### 第 2 步：验证阈值真的会触发

```bash
# 造一个高使用率的挂载点（用 tmpfs 立刻占满）
sudo mkdir -p /mnt/fill
sudo mount -t tmpfs -o size=10M tmpfs /mnt/fill
sudo dd if=/dev/zero of=/mnt/fill/blob bs=1M count=9 status=none

./inspect.sh | grep -E "CRIT|WARN"
# 预期：出现 "磁盘 /mnt/fill 使用 9x%"

sudo rm -f /mnt/fill/blob && sudo umount /mnt/fill
```

### 第 3 步：输出成可读文本 + 落盘

```bash
sudo mkdir -p /var/log/inspect
./inspect.sh | tee -a /var/log/inspect/$(date +%F).log; echo "rc=$?"
# 预期：屏幕与文件内容一致
```

### 第 4 步：接进定时任务

```bash
( crontab -l 2>/dev/null | grep -v inspect.sh; \
  echo "0 */4 * * * /root/sh-lab/ops/inspect.sh >> /var/log/inspect/cron.log 2>&1" ) | crontab -
crontab -l
# 预期：能看到每 4 小时一次的任务
```

**告警怎么出去**：最简做法是 cron 里判断退出码，非 0 时 `logger` 或调用 webhook；进阶接 Prometheus textfile（第 19 章）。

## 三、动手 B：备份脚本（增量 + 校验 + 保留）

### 第 1 步：全量 + 增量设计

```text
/backup/app/
├── full/2026-12-12/           每周日全量
├── incr/2026-12-12-01/        每天增量（基于最近全量）
└── latest -> incr/2026-12-12-01
```

**增量用 rsync 的硬链接方式**（类似 rsnapshot）：每个增量目录看起来完整，实际只存变化部分。

### 第 2 步：脚本

```bash
cat > backup.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export LANG=C.UTF-8

SRC=${SRC:-/etc}
DEST=${DEST:-/backup/app}
KEEP_DAYS=${KEEP_DAYS:-7}
STAMP=$(date +%F)
DOW=$(date +%u)          # 7 = 周日
LOG=/var/log/backup-app.log

log() { printf '%s %s\n' "$(date '+%F %T')" "$*" | tee -a "$LOG"; }
trap 'log "ERROR line=$LINENO cmd=$BASH_COMMAND"' ERR

mkdir -p "$DEST"

if [[ $DOW -eq 7 || ! -d $DEST/latest ]]; then
  TARGET="$DEST/full/$STAMP"
  log "全量备份 $SRC -> $TARGET"
  mkdir -p "$TARGET"
  rsync -aHAX --delete "$SRC"/ "$TARGET"/
else
  TARGET="$DEST/incr/$STAMP-$(date +%H%M)"
  log "增量备份 $SRC -> $TARGET（硬链接基准 latest）"
  mkdir -p "$TARGET"
  rsync -aHAX --delete --link-dest="$DEST/latest" "$SRC"/ "$TARGET"/
fi

# 校验：文件数量必须大于 0，且能列出内容
CNT=$(find "$TARGET" -type f | wc -l)
(( CNT > 0 )) || { log "校验失败：备份为空"; exit 1; }
log "文件数 $CNT"

# 生成校验清单（便于后续比对）
( cd "$TARGET" && find . -type f -print0 | xargs -0 sha1sum ) > "$TARGET.sha1" 2>/dev/null || true

ln -sfn "$TARGET" "$DEST/latest"

# 清理过期
find "$DEST/incr" -maxdepth 1 -type d -mtime +"$KEEP_DAYS" -exec rm -rf {} + 2>/dev/null || true
log "保留策略：增量保留 ${KEEP_DAYS} 天"
log "完成 $TARGET"
EOF

sudo chmod +x backup.sh
sudo SRC=/etc DEST=/backup/app ./backup.sh
# 预期：全量备份…文件数 N…完成
```

**`--link-dest` 是关键**：未变化的文件用硬链接指向上一份，磁盘只增长变化量。

### 第 3 步：第二次跑（增量）并看磁盘占用

```bash
echo "test" | sudo tee /etc/backup-test.conf >/dev/null
sudo SRC=/etc DEST=/backup/app ./backup.sh
# 预期：增量备份…（因为今天不是周日）

sudo du -sh /backup/app/full/* /backup/app/incr/* 2>/dev/null
# 预期：增量目录的大小远小于全量（硬链接共享）
```

### 第 4 步：恢复演练（必须做）

```bash
mkdir -p /tmp/restore-test
sudo rsync -aHAX /backup/app/latest/ /tmp/restore-test/
sudo diff -r /etc /tmp/restore-test | head -5
# 预期：无输出或仅差异文件（如实时变动的日志）

ls /tmp/restore-test | head -5
# 预期：能列出文件，说明备份可读可恢复
```

**"能恢复"是备份唯一的验收标准**，第 8 章 MySQL 恢复演练同理。

## 四、动手 C：组进 systemd 并验证失败告警

### 第 1 步：service + timer

```bash
sudo tee /etc/systemd/system/app-backup.service >/dev/null <<'EOF'
[Unit]
Description=Application backup
After=network-online.target

[Service]
Type=oneshot
Environment=SRC=/etc
Environment=DEST=/backup/app
Environment=KEEP_DAYS=7
ExecStart=/root/sh-lab/ops/backup.sh
Nice=10
IOSchedulingClass=best-effort
IOSchedulingPriority=7
EOF

sudo tee /etc/systemd/system/app-backup.timer >/dev/null <<'EOF'
[Unit]
Description=Daily application backup

[Timer]
OnCalendar=*-*-* 02:30:00
Persistent=true
RandomizedDelaySec=300

[Install]
WantedBy=timers.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now app-backup.timer
systemctl list-timers app-backup.timer
# 预期：NEXT 显示明天 02:30
```

### 第 2 步：手工触发并看日志

```bash
sudo systemctl start app-backup.service
journalctl -u app-backup.service -n 15 --no-pager
# 预期：能看到"全量备份/增量备份"与"完成"
systemctl show app-backup.service -p Result
# 预期：Result=success
```

### 第 3 步：造一次失败，确认能被发现

```bash
# 让目标目录不可写
sudo chattr +i /backup/app 2>/dev/null || sudo chmod 500 /backup/app
sudo systemctl start app-backup.service || true
systemctl show app-backup.service -p Result -p ExecMainStatus
# 预期：Result=exit-code，ExecMainStatus 非 0

sudo chattr -i /backup/app 2>/dev/null || sudo chmod 755 /backup/app
```

**失败必须"可见"**：`systemctl --failed` 能看到，或监控系统采 `node_systemd_unit_state`。

```bash
systemctl --failed --no-pager
# 预期：失败后能在这里看到 app-backup.service
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 巡检报告全是数字没结论 | 只打印原命令输出 | 改成阈值 + OK/WARN/CRIT |
| 定时任务永远"成功" | 没按级别设退出码 | `exit 1/2` |
| 磁盘告警不触发 | `df` 过滤掉了目标文件系统 | 去掉 `-x tmpfs` 或改挂载点 |
| 备份体积暴涨 | 没用 `--link-dest` | 改增量硬链接 |
| 备份成功但恢复失败 | 只做了 `rsync` 没演练 | 定期 `diff -r` 验证 |
| `chattr +i` 后仍能写 | 文件系统不支持 | 用 `chmod` 造失败 |
| timer 不跑 | 未 enable 或 OnCalendar 错 | `list-timers` |

## 六、五个坑

1. **巡检只打印不断言**
   现象：人还得自己看数字判断。
   怎么避免：每项都给级别 + 汇总 + 退出码。

2. **备份只留最近一份**
   现象：数据坏了才发现备份也是坏的。
   怎么避免：多版本 + 保留策略 + 校验清单。

3. **增量备份用 `tar` 的 `--newer`**
   现象：删除的文件永远留在增量里。
   怎么避免：用 `rsync --link-dest` 快照式增量。

4. **恢复演练跳过**
   现象：真出事发现权限、ACL、硬链接全丢。
   怎么避免：`rsync -aHAX` 保留属性并定期 `diff -r`。

5. **失败没有出口**
   现象：备份连续失败一周没人知道。
   怎么避免：退出码 + `systemctl --failed` + 监控采集。

## 七、本章要点与练习

**要点**

- 巡检脚本要"可判定、可退出、可追溯"；
- 阈值来自业务：磁盘 80/90、内存 20/10、负载 1×/2× 核数；
- 备份五要素：范围、位置、方式、保留、可恢复；
- `rsync --link-dest` 做快照式增量，磁盘只增长变化量；
- 交付给 systemd，用 `journalctl` 与 `systemctl --failed` 可观测。

**练习**

1. 给 `inspect.sh` 增加"证书剩余天数"检查（用 `openssl x509 -enddate`）。
2. 让 `inspect.sh` 在 CRIT 时调用 `logger -p local0.err` 写入系统日志。
3. 跑两次 `backup.sh`，用 `du -sh` 证明增量几乎不占空间。
4. 完整做一次恢复演练，并用 `diff -r` 报告差异文件数。
5. 故意让备份失败，从 `systemctl --failed` 定位并修复。
