---
title: 第 4 章 · 函数与日志：让脚本能排障（手把手重写一版）
module: 进阶篇
summary: 从"脚本跑挂了，看不出挂在哪一行"讲起，先给日志定格式（时间/级别/位置），再把重复代码抽成函数、用返回值与全局变量互相配合，加上 trap 捕获异常与临时文件清理，最后把一份 60 行的"能排障"脚本从零写完并故意造错验证。
minutes: 105
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky 用 `dnf`，Ubuntu/Debian 用 `apt`；**bash 版本差异大**：CentOS 7 是 bash 4.2（**没有 `${var,,}` 小写转换、没有 `wait -n`**），Rocky 9 是 5.1，Ubuntu 22.04 是 5.1。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 |
| --- | --- |
| bash | 4.2+（必须 bash，不是 sh） |
| 工具 | `date`、`mktemp`、`logger`（可选） |

```bash
bash --version | head -1
echo "$BASH_VERSION"
# 预期：4.2 或 5.x；如果是 3.2（macOS）请用容器里的 bash

mkdir -p ~/sh-lab/func && cd ~/sh-lab/func
```

## 一、先弄懂：能排障的脚本长什么样

### 日志四要素

```
[2026-12-12 10:01:02] [INFO ] [main:42] 开始同步 /data -> /backup
 │                      │        │       └─ 消息
 │                      │        └─ 代码位置（函数:行号）
 │                      └─ 级别
 └─ 时间
```

| 级别 | 用途 | 该不该有 |
| --- | --- | --- |
| DEBUG | 变量值、循环进度 | 默认关闭，`-v` 打开 |
| INFO | 关键步骤开始/结束 | 有 |
| WARN | 可继续但要注意 | 有 |
| ERROR | 当前动作失败 | 有 |

**没有行号的日志等于没有日志**：出问题时你要能一眼定位到哪一行。

### 函数两条铁律

| 铁律 | 说明 |
| --- | --- |
| 用 `local` 声明局部变量 | 否则污染全局，调试极痛苦 |
| 返回值用"退出码 + 全局变量" | `return` 只能返回 0–255 |

```bash
# 错误示范：想返回字符串
f(){ return "hello"; }   # 报错：numeric argument required

# 正确示范：全局变量承接结果
RESULT=""
f(){ RESULT="hello"; return 0; }
f && echo "$RESULT"
```

## 二、动手 A：先有日志函数

### 第 1 步：写最小日志器

```bash
cat > log1.sh <<'EOF'
#!/usr/bin/env bash
set -uo pipefail

log() {
  local level=$1; shift
  printf '[%s] [%-5s] %s\n' "$(date '+%F %T')" "$level" "$*"
}

log INFO  "脚本开始"
log WARN  "磁盘剩余 12%"
log ERROR "备份失败：/data 不可读"
EOF
chmod +x log1.sh && ./log1.sh
# 预期：
# [2026-12-12 10:01:02] [INFO ] 脚本开始
# [2026-12-12 10:01:02] [WARN ] 磁盘剩余 12%
# [2026-12-12 10:01:02] [ERROR] 备份失败：/data 不可读
```

### 第 2 步：加上行号与函数名（关键升级）

```bash
cat > log2.sh <<'EOF'
#!/usr/bin/env bash
set -uo pipefail

log() {
  local level=$1; shift
  local loc="${FUNCNAME[1]:-main}:${BASH_LINENO[0]}"
  printf '[%s] [%-5s] [%-18s] %s\n' \
    "$(date '+%F %T')" "$level" "$loc" "$*"
}
info(){ log INFO "$@"; }
warn(){ log WARN "$@"; }
err(){  log ERROR "$@" >&2; }

do_sync() {
  info "开始同步"
  warn "跳过 3 个文件"
  err  "无法读取 /data/locked"
}
do_sync
EOF
chmod +x log2.sh && ./log2.sh
# 预期：三行，方括号里分别是 do_sync:8 / do_sync:9 / do_sync:10
```

**`FUNCNAME[1]` 是调用者，`BASH_LINENO[0]` 是调用发生的行号**——这两行是"能排障"的核心。

### 第 3 步：加颜色与重定向开关

```bash
cat > log3.sh <<'EOF'
#!/usr/bin/env bash
set -uo pipefail

if [[ -t 1 ]]; then C_OK=$'\e[32m'; C_WARN=$'\e[33m'; C_ERR=$'\e[31m'; C_OFF=$'\e[0m'
else C_OK=; C_WARN=; C_ERR=; C_OFF=; fi

info(){ printf '%s[%s] [INFO ] %s%s\n' "$C_OK"   "$(date +%T)" "$*" "$C_OFF"; }
warn(){ printf '%s[%s] [WARN ] %s%s\n' "$C_WARN" "$(date +%T)" "$*" "$C_OFF"; }
err(){  printf '%s[%s] [ERROR] %s%s\n' "$C_ERR"  "$(date +%T)" "$*" "$C_OFF" >&2; }

info "彩色输出"
warn "只在终端上色"
err  "重定向到文件时无色"
EOF
chmod +x log3.sh
./log3.sh
./log3.sh > out.log 2>&1; grep -c $'\e' out.log
# 预期：终端有颜色；重定向后 out.log 里 ANSI 转义数为 0
```

**`[[ -t 1 ]]` 判断 stdout 是否终端**，这是"日志进文件不带乱码"的标准做法。

## 三、动手 B：把逻辑抽成函数

### 第 1 步：先写"没函数"的版本（感受痛点）

```bash
cat > flat.sh <<'EOF'
#!/usr/bin/env bash
set -uo pipefail
for dir in /data /backup /logs; do
  if [[ -d $dir ]]; then
    size=$(du -sm "$dir" 2>/dev/null | awk '{print $1}')
    echo "$dir 存在，大小 ${size}MB"
  else
    echo "$dir 不存在"
  fi
done
EOF
chmod +x flat.sh && ./flat.sh
# 预期：三行结果（目录是否存在视机器而定）
```

痛点：想改输出格式，要改 N 处；想加日志，到处插入。

### 第 2 步：抽成函数

```bash
cat > func.sh <<'EOF'
#!/usr/bin/env bash
set -uo pipefail

log() { local l=$1; shift; printf '[%s] [%-5s] %s\n' "$(date +%T)" "$l" "$*"; }
info(){ log INFO "$@"; }
err(){ log ERROR "$@" >&2; }

# 函数返回大小（MB），结果放全局变量
DIR_SIZE_MB=0
dir_size_mb() {
  local d=$1
  local out
  out=$(du -sm "$d" 2>/dev/null | awk '{print $1}')
  if [[ -z ${out:-} ]]; then
    DIR_SIZE_MB=-1
    return 1
  fi
  DIR_SIZE_MB=$out
  return 0
}

check_dir() {
  local d=$1
  if [[ ! -d $d ]]; then
    err "目录不存在: $d"
    return 2
  fi
  if ! dir_size_mb "$d"; then
    err "无法统计大小: $d"
    return 3
  fi
  info "$d 大小 ${DIR_SIZE_MB}MB"
  return 0
}

for d in /data /backup /logs; do
  check_dir "$d" || true
done
EOF
chmod +x func.sh && ./func.sh
# 预期：每个目录一行 INFO 或 ERROR，脚本不中断
```

**退出码约定**（团队里统一它）：

| 码 | 含义 |
| --- | --- |
| 0 | 成功 |
| 1 | 通用失败 |
| 2 | 参数/对象不存在 |
| 3 | 执行失败（权限、IO） |
| 4 | 依赖缺失 |

### 第 3 步：验证 `local` 到底有多重要

```bash
cat > localtest.sh <<'EOF'
#!/usr/bin/env bash
set -uo pipefail
x=global

bad()  { x=changed-by-bad; }
good() { local x=changed-by-good; }

bad;  echo "after bad : $x"
good; echo "after good: $x"
EOF
chmod +x localtest.sh && ./localtest.sh
# 预期：
# after bad : changed-by-bad
# after good: global
```

**不写 `local` 的 bug 极难查**：函数改了同名全局变量，别处行为就变了。

## 四、动手 C：trap 与一次完整脚本

### 第 1 步：trap 三种信号

```bash
cat > trap1.sh <<'EOF'
#!/usr/bin/env bash
set -uo pipefail
TMP=$(mktemp -d)
cleanup(){ rm -rf "$TMP"; echo "已清理 $TMP"; }
on_exit(){ echo "退出码=$? （无论成功失败都会执行）"; }
trap cleanup EXIT
trap 'echo "收到 INT，开始清理"; exit 130' INT
trap 'echo "收到 TERM，开始清理"; exit 143' TERM

echo "临时目录: $TMP"
touch "$TMP/a"
sleep 5
EOF
chmod +x trap1.sh && ./trap1.sh
# 预期：跑 5 秒后打印"已清理 ..."与退出码=0
```

```bash
./trap1.sh & sleep 1; kill -INT %1; wait
# 预期：打印"收到 INT，开始清理"与"已清理 ..."
```

**`trap ... EXIT` 是必写项**：保证临时文件、锁、挂载都被清掉。

### 第 2 步：写完整可排障脚本

```bash
cat > inspect.sh <<'EOF'
#!/usr/bin/env bash
# 主机巡检：只读操作，输出可排障日志
set -uo pipefail
IFS=$'\n\t'

readonly SCRIPT=${0##*/}
VERBOSE=${VERBOSE:-0}
LOG_LEVEL=${LOG_LEVEL:-INFO}

_level_num(){ case $1 in DEBUG) echo 0;; INFO) echo 1;; WARN) echo 2;; ERROR) echo 3;; *) echo 1;; esac; }

log(){
  local level=$1; shift
  (( $(_level_num "$level") < $(_level_num "$LOG_LEVEL") )) && return 0
  local loc="${FUNCNAME[1]:-main}:${BASH_LINENO[0]}"
  printf '[%s] [%-5s] [%-20s] %s\n' "$(date '+%F %T')" "$level" "$loc" "$*"
}
info(){ log INFO "$@"; }
warn(){ log WARN "$@"; }
err(){  log ERROR "$@" >&2; }
debug(){ VERBOSE=1 log DEBUG "$@"; }

FAILS=0
fail(){ err "$1"; FAILS=$((FAILS+1)); }

check_cpu(){
  local load cores
  load=$(awk '{print $1}' /proc/loadavg)
  cores=$(nproc)
  info "负载=$load 核数=$cores"
  awk -v l="$load" -v c="$cores" 'BEGIN{exit !(l > c*2)}' && warn "负载超过 2 倍核数"
  return 0
}

check_mem(){
  local avail pct
  avail=$(awk '/MemAvailable/{printf "%d", $2/1024}' /proc/meminfo)
  pct=$(awk '/MemTotal/{t=$2} /MemAvailable/{a=$2} END{printf "%d", 100*(t-a)/t}' /proc/meminfo)
  info "可用内存=${avail}MB 使用率=${pct}%"
  (( pct > 90 )) && warn "内存使用率过高"
  return 0
}

check_disk(){
  local line mnt use
  while read -r line; do
    use=$(awk '{print $5}' <<<"$line" | tr -d '%')
    mnt=$(awk '{print $6}' <<<"$line")
    [[ $use =~ ^[0-9]+$ ]] || continue
    if (( use >= 90 )); then fail "磁盘 $mnt 使用率 ${use}%"; else info "磁盘 $mnt ${use}% 正常"; fi
  done < <(df -hP | awk 'NR>1 && $1 !~ /^(tmpfs|devtmpfs|overlay)$/')
  return 0
}

check_service(){
  local s=$1
  if systemctl is-active --quiet "$s" 2>/dev/null; then info "服务 $s 运行中"
  else fail "服务 $s 未运行"; fi
  return 0
}

main(){
  info "开始巡检 $SCRIPT"
  check_cpu
  check_mem
  check_disk
  for s in sshd cron; do check_service "$s"; done
  if (( FAILS > 0 )); then err "巡检完成，发现 $FAILS 个问题"; return 1; fi
  info "巡检完成，全部正常"; return 0
}

trap 'err "第 $LINENO 行异常，退出码 $?"' ERR
main
exit $?
EOF
chmod +x inspect.sh
./inspect.sh; echo "退出码=$?"
# 预期：多行 INFO/WARN，最后"巡检完成..."，退出码 0 或 1
```

```bash
VERBOSE=1 LOG_LEVEL=DEBUG ./inspect.sh 2>&1 | head -5
# 预期：能看到 DEBUG 级别（若脚本里有 debug 调用）
```

### 第 3 步：故意造错，验证"能排障"

```bash
# ① 不存在的服务
bash -c 'source <(sed "s/for s in sshd cron/for s in sshd nosuchsvc/" inspect.sh)' 2>&1 | tail -3
# 预期：err 行给出 "服务 nosuchsvc 未运行"，行号指向 check_service

# ② 模拟磁盘满（用一个临时挂载点不好造，改用阈值）
sed 's/use >= 90/use >= 0/' inspect.sh > strict.sh && chmod +x strict.sh
./strict.sh 2>&1 | grep -c ERROR
# 预期：每个挂载点一条 ERROR（证明判据生效）
```

```bash
# ③ 用 shellcheck 静态检查（可选但强烈推荐）
command -v shellcheck >/dev/null && shellcheck inspect.sh | head -20 \
  || echo "未装 shellcheck：dnf install -y ShellCheck 或 apt install -y shellcheck"
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 日志没时间/没行号 | 用 `echo` 打印 | 换成统一 log 函数 |
| 函数改了外部变量 | 缺 `local` | 逐个加 `local` |
| `return` 拿不到字符串 | return 只能 0–255 | 用全局变量承接 |
| 临时文件残留 | 没 `trap EXIT` | 加 trap + mktemp |
| Ctrl+C 后锁没释放 | 没捕获 INT/TERM | trap INT TERM |
| 日志进文件有乱码 | 颜色未按 tty 判断 | `[[ -t 1 ]]` |
| `set -e` 下函数不退出 | 函数内命令失败但被 `||` 吞 | 显式 `return 1` |
| 脚本报 unbound variable | `set -u` + 未初始化 | 用 `${var:-}` |

## 六、五个坑

1. **用 `echo` 当日志**
   现象：出事不知道哪一行。
   怎么避免：统一 log 函数带时间/级别/位置。

2. **函数里不写 `local`**
   现象：全局变量被悄悄改。
   怎么避免：所有函数内变量加 `local`。

3. **`return` 返回字符串**
   现象：`numeric argument required`。
   怎么避免：退出码 + 全局变量。

4. **不写 `trap`**
   现象：临时目录越积越多、锁不释放。
   怎么避免：`trap cleanup EXIT`。

5. **颜色写死**
   现象：日志文件里全是 `\e[32m`。
   怎么避免：按 `-t 1` 判断。

## 七、本章要点与练习

**要点**

- 日志四要素：时间、级别、位置、消息；
- `FUNCNAME`/`BASH_LINENO` 是定位的关键；
- 函数内变量一律 `local`，结果用全局变量 + 退出码；
- `trap EXIT/INT/TERM` 保证清理；
- 颜色只在 tty 上输出。

**练习**

1. 把 `log1.sh` 升级到带行号版本，验证三行输出都指向正确行。
2. 写一个 `dir_size_mb` 函数，用退出码区分"不存在"与"无权限"。
3. 造一个"忘写 local"的 bug，再用 `local` 修好并对比输出。
4. 给脚本加 `trap`，用 Ctrl+C 中断后确认临时目录被清理。
5. 用 shellcheck 检查你的脚本，修掉它报的前三个问题。
