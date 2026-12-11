---
title: 第 4 章 · 函数与日志：让脚本能排障（手把手重写一版）
module: 入门篇
summary: 把重复逻辑收进函数、用 local 隔离变量、写带时间戳与级别的日志、打开 set -euo pipefail，最后用 trap 保证异常也留痕。
minutes: 70
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **Shell**：bash 4.0+（`bash --version`），Linux / macOS / WSL 均可
- **权限**：普通用户即可，涉及系统目录时才用 `sudo`
- **编辑器**：任意文本编辑器，注意保存为 LF 换行
- **前置章节**：[第 1 章](/wild-think/learn/shell/01-what-is-a-script/) 已跑通第一个脚本

> Windows 用户请用 WSL 或 Git Bash，PowerShell 语法不同，本章命令不适用。

## 一、先弄懂：为什么脚本需要函数与日志

脚本变长后会出现三个问题：

1. **同一段代码复制五六遍**，改一处漏三处；
2. **变量互相污染**，函数改坏了主流程的值；
3. **出问题查不到**，只看到一行 `command failed`。

函数解决前两个，日志解决第三个。

## 二、动手 A：先写一个"能跑但难维护"的版本

```bash
cat > backup-bad.sh <<'EOF'
#!/bin/bash
tar czf /backup/etc-$(date +%F).tar.gz /etc 2>/dev/null
echo "backup done"
ls -lh /backup/*.tar.gz | tail -1
if [ $? -ne 0 ]; then echo "list failed"; fi
EOF
chmod +x backup-bad.sh && ./backup-bad.sh
```

问题清单：

- 路径写死三处，换机器就废；
- `2>/dev/null` 把错误全吞了；
- `$?` 判断的是 `ls` 而不是 `tar`；
- 没有任何时间与级别信息。

## 三、动手 B：改成函数版

```bash
cat > backup-good.sh <<'EOF'
#!/bin/bash
set -euo pipefail

SRC="${1:-/etc}"
DST="${2:-/backup}"
STAMP="$(date +%Y%m%d-%H%M%S)"
FILE="$DST/$(basename "$SRC")-$STAMP.tar.gz"

log() {
  local level="$1"; shift
  printf '%s [%s] %s\n' "$(date '+%F %T')" "$level" "$*"
}

die() {
  log ERROR "$*"
  exit 1
}

check_env() {
  [ -d "$SRC" ] || die "源目录不存在: $SRC"
  mkdir -p "$DST" || die "无法创建目标目录: $DST"
  command -v tar >/dev/null || die "缺少 tar"
}

do_backup() {
  log INFO "开始备份 $SRC -> $FILE"
  tar czf "$FILE" -C "$(dirname "$SRC")" "$(basename "$SRC")" || die "打包失败"
  [ -s "$FILE" ] || die "产物为空: $FILE"
  log INFO "备份完成 $(du -h "$FILE" | cut -f1)"
  log INFO "校验: $(tar tzf "$FILE" | wc -l) 个条目"
}

check_env
do_backup
EOF
chmod +x backup-good.sh
./backup-good.sh /etc /tmp/bk
# 预期：三行带时间与级别的日志
```

四个关键点：

| 写法 | 作用 |
| --- | --- |
| `local level="$1"` | 变量只在函数内有效，不污染全局 |
| `"${1:-/etc}"` | 有参用参，无参用默认值 |
| `printf '%s [%s] %s\n'` | 时间 + 级别 + 内容，机器可解析 |
| `die()` 里 `exit 1` | 统一失败出口，语义清晰 |

**`local` 是必须的**：不写 `local`，函数里的 `i`、`tmp` 会覆盖主流程的同名变量，这类 bug 极难查。

## 四、动手 C：安全开关三件套

```bash
set -euo pipefail
```

| 开关 | 作用 | 不写的后果 |
| --- | --- | --- |
| `-e` | 任一命令失败即退出 | 中间失败继续跑，产出脏数据 |
| `-u` | 引用未定义变量即报错 | `rm -rf "$DIR/"` 中 DIR 为空 → 灾难 |
| `-o pipefail` | 管道任一段失败即算失败 | `tar | gzip` 中 tar 失败被忽略 |

**`-e` 的三个例外**（这些不会触发退出，要自己判断）：

```bash
cmd || true                      # 显式允许失败
if cmd; then ...; fi             # 在条件里
cmd | grep x || echo "no match"  # 管道最后一段
```

## 五、动手 D：trap 保证异常也留痕

```bash
cat > trap-demo.sh <<'EOF'
#!/bin/bash
set -euo pipefail
LOG=/tmp/trap-demo.log

log() { printf '%s [%s] %s\n' "$(date '+%F %T')" "$1" "${*:2}" | tee -a "$LOG"; }

on_exit() {
  local rc=$?
  if [ $rc -ne 0 ]; then
    log ERROR "脚本异常退出 rc=$rc，行号 $1"
  else
    log INFO "脚本正常结束"
  fi
}
trap 'on_exit $LINENO' EXIT

log INFO "步骤1：准备"
mkdir -p /tmp/trap-test
log INFO "步骤2：故意失败"
false
log INFO "这行不会执行"
EOF
chmod +x trap-demo.sh && ./trap-demo.sh; echo "退出码=$?"
# 预期：最后一行为 ERROR 脚本异常退出 rc=1，退出码=1
```

`trap ... EXIT` 无论正常结束还是中途退出都会执行 —— **这就是"出事有痕迹"的最小实现**。

## 六、动手 E：日志该写到哪

| 场景 | 写到哪 | 原因 |
| --- | --- | --- |
| 手动运行 | 终端 stdout/stderr | 立刻能看到 |
| systemd 托管 | stdout，交给 journald | `journalctl -u` 统一查 |
| cron 定时 | 文件 + logrotate | cron 的 stdout 会邮件/丢弃 |
| 生产批处理 | 文件 + 时间戳 + 轮转 | 可追溯、可归档 |

cron 里最常见的错误是"只在终端跑过"，正确写法：

```bash
# crontab -e
0 3 * * * /opt/scripts/backup-good.sh /etc /backup >> /var/log/backup.log 2>&1
```

## 七、判据表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 脚本中途失败但后面还执行 | 没 `set -e` | 加 `set -euo pipefail` |
| `unbound variable` 报错退出 | 开了 `-u` 且变量为空 | 给默认值 `${X:-}` |
| 函数改了全局变量 | 缺 `local` | 函数内所有临时变量加 `local` |
| 日志没有时间 | 用 `echo` | 改 `printf` 带 `date` |
| 定时任务无输出 | cron 无 TTY | 重定向到文件 |
| `$?` 判断错对象 | 中间插了别的命令 | 立刻判断，或 `if ! cmd` |

## 八、五个坑

1. **`set -e` 之后仍用 `cmd; echo $?`**
   现象：脚本提前退出，看不到 `$?`。
   怎么避免：用 `if ! cmd; then ...; fi`。

2. **`local` 写在函数外**
   现象：报错或行为异常。
   怎么避免：`local` 只能在函数体内。

3. **日志里打密码**
   现象：日志泄漏凭据。
   怎么避免：敏感值打码，`***`。

4. **`tee` 不带 `-a`**
   现象：日志被覆盖只剩最后一次。
   怎么避免：追加用 `tee -a`。

5. **trap 里再出错**
   现象：清理逻辑本身报错，掩盖原错误。
   怎么避免：trap 内命令加 `|| true`。

## 九、本章要点与练习

**要点**

- 函数解决重复与变量污染，`local` 是硬要求。
- 日志三要素：时间、级别、内容，用 `printf` 统一格式。
- `set -euo pipefail` 是脚本安全带，注意 `-e` 的例外。
- `trap ... EXIT` 保证异常也留痕。
- 日志去向要按运行方式选（终端/journal/文件）。

**练习**

1. 把本章的 `backup-bad.sh` 改造成 `backup-good.sh` 并跑通，列出改进点。
2. 给脚本加 `trap`，故意 `false`，确认日志里有 rc 与行号。
3. 写一个 `log`/`warn`/`die` 三件套函数库 `lib.sh`，被另一个脚本 `source` 使用。
4. 把脚本挂到 cron，验证日志落到文件且能被 logrotate 处理。
