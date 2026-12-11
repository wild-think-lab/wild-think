---
title: 第 8 章 · 错误处理：set -e 不是万能的（手把手）
module: 熟练篇
summary: 从"脚本明明出错却继续往下跑"讲起，逐个验证 set -e 的六个失效场景，再用 ERR trap、显式检查和退出码约定把脚本做成"出错必停、停了能查"。
minutes: 95
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；本章只用 bash 内建，各发行版一致（注意 CentOS 7 的 bash 为 4.2，`local -n` 等新特性不可用）。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

- bash 4.2+
- 工作目录：`mkdir -p ~/sh-lab/err && cd ~/sh-lab/err`

```bash
cd ~/sh-lab/err
bash --version | head -1
# 预期：GNU bash，version 5.x（Rocky）或 4.2+（CentOS 7）
```

## 一、先弄懂：脚本为什么会"带病运行"

默认情况下，shell **不关心**命令是否成功，它只会老老实实执行下一行。所以：

```bash
cd /nope      # 失败
rm -rf *      # 在错误的目录里删了东西 —— 灾难
```

`set -e` 的作用是"任何命令返回非 0 就退出"。但它有**六个公开的失效场景**，不知道这些就等于没防护。

### set -e 的六个失效场景

| 场景 | 为什么不退出 |
| --- | --- |
| 命令在 `if` / `while` / `until` 条件里 | 条件判断本来就允许失败 |
| 命令跟着 `&&` `\|\|` | 整个列表的退出码才算数 |
| 命令前有 `!` | 取反后退出码变了 |
| 管道的非最后一环 | 只看最后一环（除非 `pipefail`） |
| 函数被条件调用 | 函数内所有命令都变成"条件上下文" |
| `local x=$(cmd)` | `local` 本身的退出码覆盖了 `cmd` 的 |

### 三个层面的防护

| 层面 | 手段 | 作用 |
| --- | --- | --- |
| 全局 | `set -euo pipefail` | 出错即停、未定义变量报错、管道失败可见 |
| 局部 | `if ! cmd; then ... fi`、`cmd \|\| die` | 明确"允许失败"的地方 |
| 兜底 | `trap ... ERR`、`trap ... EXIT` | 出错时统一清理与上报 |

**没有 trap 的脚本，出事后现场（临时文件、锁、半成品数据）全留在机器上。**

## 二、动手 A：亲手验证五个失效场景

### 第 1 步：if 条件里不退出（正常）

```bash
cat > t1.sh <<'EOF'
#!/usr/bin/env bash
set -e
if grep -q nothing /etc/hostname; then echo found; fi
echo "继续执行"
EOF
chmod +x t1.sh && ./t1.sh
# 预期：继续执行（grep 失败但不退出，这是设计）
```

### 第 2 步：函数被 if 调用，内部失败全沉默

```bash
cat > t2.sh <<'EOF'
#!/usr/bin/env bash
set -e
risky() {
  echo "step1"
  ls /nope
  echo "step2"      # 你以为不会执行
}
if risky; then echo "ok"; else echo "failed"; fi
echo "脚本继续"
EOF
chmod +x t2.sh && ./t2.sh
# 预期：step1、错误、step2、failed、脚本继续
```

**`step2` 被打印了**——因为函数在 `if` 上下文里，`set -e` 整体失效。这是最隐蔽的坑。

### 第 3 步：`local` 吞掉退出码

```bash
cat > t3.sh <<'EOF'
#!/usr/bin/env bash
set -e
f() {
  local out=$(ls /nope)     # local 的退出码是 0
  echo "不会到这里之外的判断"
}
f
echo "仍然继续"
EOF
chmod +x t3.sh && ./t3.sh
# 预期：错误输出、"仍然继续"（退出码被 local 吃掉）
```

修正：

```bash
cat > t3fix.sh <<'EOF'
#!/usr/bin/env bash
set -e
f() {
  local out
  out=$(ls /nope)          # 单独赋值，退出码才生效
  echo "$out"
}
f
EOF
chmod +x t3fix.sh && ./t3fix.sh
# 预期：报错后立即退出（无额外输出）
```

### 第 4 步：管道只有最后一环算数

```bash
cat > t4.sh <<'EOF'
#!/usr/bin/env bash
set -e
false | echo "后段成功"
echo "继续"
EOF
chmod +x t4.sh && ./t4.sh
# 预期：后段成功、继续

sed -i 's/^set -e$/set -e -o pipefail/' t4.sh
./t4.sh
# 预期：后段成功后就退出（不再打印"继续"）
```

### 第 5 步：`&&` 列表掩盖失败

```bash
cat > t5.sh <<'EOF'
#!/usr/bin/env bash
set -e
true && ls /nope
echo "继续"
EOF
chmod +x t5.sh && ./t5.sh
# 预期：错误后退出？—— 实际会退出，因为 `ls /nope` 是列表最后一环且失败
# 但如果写成 `ls /nope && echo hi`，整个列表返回非 0，仍会退出
```

**规则**：`set -e` 看的是"整个命令列表"的退出码。`false && echo x` 整体非 0 → 退出；`false || echo x` 整体为 0 → 不退出。

## 三、动手 B：用 trap 建立统一出口

### 第 1 步：ERR trap 打印现场

```bash
cat > err.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

LOG=/tmp/err-demo.log
on_err() {
  local code=$? line=$1 cmd=$2
  printf '%s ERROR code=%s line=%s cmd=%s\n' \
    "$(date '+%F %T')" "$code" "$line" "$cmd" | tee -a "$LOG" >&2
}
trap 'on_err $LINENO "$BASH_COMMAND"' ERR

echo "开始"
ls /nope
echo "不会执行"
EOF
chmod +x err.sh && ./err.sh; echo "exit=$?"
# 预期：ERROR code=2 line=10 cmd=ls /nope 与 exit=1
```

**`$BASH_COMMAND` 是"当前正在执行的命令原文"**，比只打印行号有用得多。

### 第 2 步：EXIT trap 做清理（无论成败）

```bash
cat > cleanup.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

TMP=$(mktemp -d)
LOCK=/tmp/cleanup.lock
exec 9>"$LOCK"
flock -n 9 || { echo "已有实例"; exit 0; }

cleanup() {
  local code=$?
  rm -rf "$TMP"
  echo "清理完成 TMP=$TMP 退出码=$code"
}
trap cleanup EXIT

echo "工作目录 $TMP"
touch "$TMP/a"
false        # 模拟失败
echo "不会到这里"
EOF
chmod +x cleanup.sh && ./cleanup.sh; echo "exit=$?"
# 预期：工作目录 …、清理完成 …退出码=1、exit=1
```

**`trap ... EXIT` 是最重要的一个**：临时文件、锁、半成品都在这里清。

### 第 3 步：`die` 与 `retry` 两个小工具

```bash
cat > lib.sh <<'EOF'
#!/usr/bin/env bash
die() { echo "FATAL: $*" >&2; exit 1; }

retry() {
  local n=${1:-3}; shift
  local i
  for ((i=1; i<=n; i++)); do
    if "$@"; then return 0; fi
    echo "第 $i 次失败：$*" >&2
    sleep $((i*2))
  done
  return 1
}
EOF

source lib.sh
retry 3 curl -sS -o /dev/null --max-time 2 http://192.0.2.1 || die "网络不可用"
# 预期：三次失败提示（间隔 2s、4s）后打印 FATAL 并退出
```

**`retry` 只对幂等操作使用**（curl GET、读取类），不要在创建类命令上用。

### 第 4 步：退出码约定

| 码 | 含义 |
| --- | --- |
| 0 | 成功 |
| 1 | 一般错误 |
| 2 | 用法错误（参数不对） |
| 126 | 找到了但不可执行 |
| 127 | 命令不存在 |
| 128+n | 被信号 n 终止（如 130 = Ctrl+C） |

```bash
cat > exitcodes.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
[[ $# -ge 1 ]] || { echo "用法: $0 <文件>" >&2; exit 2; }
[[ -f $1 ]] || { echo "文件不存在: $1" >&2; exit 3; }
echo "处理 $1"
EOF
chmod +x exitcodes.sh
./exitcodes.sh; echo "rc=$?"
# 预期：用法提示 与 rc=2
./exitcodes.sh /nope; echo "rc=$?"
# 预期：文件不存在 与 rc=3
```

**自定义码让上层能区分失败原因**（定时任务里可以按码决定是否重试）。

## 四、动手 C：把三者合成一个生产级模板

```bash
cat > template.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export LANG=C.UTF-8
cd "$(dirname "$0")"

PROG=$(basename "$0")
LOG_DIR=/var/log/"$PROG"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/$(date +%F).log"
LOCK=/var/lock/"$PROG".lock

log()  { printf '%s [%s] %s\n' "$(date '+%F %T')" "$1" "$2" | tee -a "$LOG"; }
die()  { log ERROR "$*"; exit 1; }
on_err() { log ERROR "失败 code=$? line=$1 cmd=$2"; }
trap 'on_err $LINENO "$BASH_COMMAND"' ERR
trap 'rm -f "$TMPF"' EXIT
TMPF=$(mktemp)

exec 9>"$LOCK"
flock -n 9 || die "上一实例仍在运行"

main() {
  log INFO "开始"
  local url=${1:-https://example.com}
  curl -fsS --max-time 10 -o "$TMPF" "$url" || die "下载失败 $url"
  log INFO "下载字节数 $(wc -c < "$TMPF")"
}
main "$@"
log INFO "成功结束"
EOF

sudo chmod +x template.sh
sudo ./template.sh; echo "rc=$?"
# 预期：开始 / 下载字节数 / 成功结束，rc=0

sudo ./template.sh http://192.0.2.1; echo "rc=$?"
# 预期：ERROR 下载失败…、rc=1
```

**这个模板可以直接当生产脚本骨架**：环境、日志、锁、清理、错误上报全齐。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 出错后脚本继续跑 | 命令在 if/&&/函数条件里 | 检查上下文 |
| `local x=$(cmd)` 失败不退出 | local 覆盖退出码 | 先声明再赋值 |
| 管道前段失败没停 | 没开 pipefail | `set -o pipefail` |
| 临时文件残留 | 没有 EXIT trap | 加 `trap ... EXIT` |
| 不知道哪一行失败 | 只打印退出码 | `trap ... ERR` + `$LINENO`/`$BASH_COMMAND` |
| 定时任务反复失败没人知道 | 退出码没传递 | 显式 `exit 非0` + 日志 |
| Ctrl+C 后留下半成品 | 没处理 INT/TERM | 同一 cleanup 挂在 EXIT 上 |

## 六、五个坑

1. **只写 `set -e`**
   现象：管道、函数、local 三处全漏。
   怎么避免：`set -euo pipefail` + 显式 `if ! cmd`。

2. **在 if 里调关键函数**
   现象：函数内失败被完全吞掉。
   怎么避免：函数内自己 `|| return 1`，或不用 if 包裹。

3. **`local out=$(cmd)`**
   现象：失败不退出且 `out` 为空继续用。
   怎么避免：两行写。

4. **不留 trap**
   现象：中断后锁不释放、临时目录堆积。
   怎么避免：EXIT trap 统一清理。

5. **用 `exit` 在 trap 里再次抛错**
   现象：清理阶段失败掩盖原始错误。
   怎么避免：cleanup 内部加 `|| true`，保留 `$?`。

## 七、本章要点与练习

**要点**

- `set -e` 有六个失效场景，必须配合显式检查与 trap；
- `pipefail` 让管道失败可见，`-u` 让拼写错误暴露；
- `trap ERR` 打印行号与命令原文，`trap EXIT` 统一清理；
- `local x=$(cmd)` 要拆两行；
- 退出码是脚本与调度系统的契约，要显式约定。

**练习**

1. 复现"函数在 if 里失败不退出"，并改成"失败即返回 1"。
2. 写一个带 ERR trap 的脚本，让失败时输出行号、命令、退出码。
3. 用 EXIT trap 保证临时目录一定被删（包括 Ctrl+C 中断）。
4. 给 `retry` 加"只对特定退出码重试"的能力。
5. 用 `template.sh` 跑一次成功与一次失败，对比日志与退出码。
