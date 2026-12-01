---
title: 第 4 章 · 函数与日志：脚本也要能排障
module: 入门篇
summary: 重复逻辑收进函数并用局部变量隔离，写出带时间戳和级别的日志，理解脚本安全开关。
minutes: 35
---

## 一、先弄懂它是什么

办公室里有专门负责复印的同事，不用每次都教他操作；**函数（function）就是脚本里这个专职同事**：一段起了名字的重复逻辑，需要时喊名字就行。日志是工单记录：谁、什么时间、做了什么、结果如何，三个月后回来排障全靠它。

函数不负责跨脚本复用，只在当前脚本内收拢重复代码；日志不负责美化界面，唯一目标是出错时留下可检索的证据。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 函数 | 一段命名的命令块，调用时写函数名即可执行 |
| 函数参数 | 调用函数时传入的值，内部用 `$1`、`$@` 取用 |
| 局部变量 | 用 `local` 声明，只在函数内有效，不污染外层 |
| 日志 | 带时间和级别记录的运行痕迹，用于事后排障 |
| 日志级别 | INFO 正常、WARN 警告、ERROR 错误，便于过滤 |
| 返回值 | 函数用 `return` 返回 0/1 表示成败，用 `echo` 回传数据 |
| 管道 | `cmd1 | cmd2`，把前一条输出交给后一条处理 |
| 作用域 | 变量生效范围；不写 `local` 的变量默认全局 |

## 二、动手：把重复逻辑收进函数，把输出写进日志

**Step 1｜写函数骨架，底座先放三开关**

`set -euo pipefail` 是安全底座；函数内临时变量必须 `local`，多参数传递用 `"$@"` 保住带空格的值。

```bash
mkdir -p ~/lab && cd ~/lab
cat > tool.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
ensure_dir() {
  local dir=$1
  [ -d "$dir" ] && { echo "目录已存在: $dir"; return 0; }
  mkdir -p "$dir" && echo "已创建: $dir"
}
ensure_dir ~/lab/app
EOF
bash tool.sh
# 预期：打印 已创建（或目录已存在）/home/.../lab/app
```

三开关各管一件事：`-e` 命令失败就退出，`-u` 用到未定义变量就报错，`-o pipefail` 管道任一环失败算整体失败。调用报 `command not found: ensure_dir`，多半是函数定义写在调用之后。

**Step 2｜写统一日志函数：时间戳 + 级别 + 落文件**

日志至少四要素：时间、级别、动作、结果；警告和错误走 stderr，同时追加到日志文件。

```bash
cat >> tool.sh <<'EOF'
LOG_FILE=~/lab/app.log
log() { local lvl=$1; shift; printf '%s [%s] %s\n' "$(date '+%F %T')" "$lvl" "$*" >> "$LOG_FILE"; }
info() { log INFO "$*"; }
warn() { log WARN "$*" >&2; }
info "任务开始"; warn "一条警告"
EOF
bash tool.sh && cat ~/lab/app.log
# 预期：每行带时间戳、级别和内容
```

日志写不进去先查目录是否存在、有没有写权限；没有时间戳，查 `date` 和 `printf` 格式串。

**Step 3｜逐个验证三个安全开关**

故意触发两种情况，看清每个开关拦住了什么。

```bash
bash -c 'set -u; echo "$NO_SUCH_VAR"'
# 预期：未定义变量报错退出
bash -c 'set -o pipefail; false | true; echo "退出码: $?"'
# 预期：退出码非 0；不开 pipefail 时这里会是 0
```

希望某条命令"失败也继续"，要显式写 `cmd || true` 或放进 `if`，否则 `set -e` 会把正常情况当异常退出。

**Step 4｜返回值边界：状态用 return，数据用 echo**

`return` 只能返回 0–255 的数字，回传字符串要用 `echo` 让调用方接。

```bash
cat > ret.sh <<'EOF'
#!/usr/bin/env bash
get_name() { echo "web01"; }
host=$(get_name); echo "解析到: $host"
EOF
bash ret.sh
# 预期：解析到: web01
```

把 `echo "web01"` 改成 `return "web01"` 会报 `return: 需要数值参数`，这就是两者的分界线。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `command not found: 函数名` | 函数定义在调用之后，或名字拼错 | 定义移到调用之前；核对函数名拼写 |
| `local: can only be used in a function` | `local` 写在了函数外面 | 把该变量声明移进函数体内部 |
| 日志文件无法写入 | 目录不存在或权限不足 | `ls -ld ~/lab` 查目录；`touch ~/lab/app.log` 试写 |
| `未定义变量` 报错退出 | 开了 `set -u`，引用未赋值变量 | 变量名是否拼错；用 `${var:-默认}` 兜底 |
| 管道前段失败脚本照常结束 | 没开 `pipefail` | 开头确认有 `set -o pipefail`，用 `$?` 看退出码 |
| `return: 需要数值参数` | 用 `return` 回传字符串 | 状态用 `return 0/1`，数据改用 `echo` 回传 |

## 四、五个坑

1. **函数变量不加 `local`**：Shell 变量默认全局，函数内改了同名变量，外层和后续调用都被影响。函数里的临时值先 `local` 声明，只把需要对外暴露的留在全局。
2. **多参数传递丢掉 `"$@"`**：函数收到带空格参数后，内部写 `$1`、`$@` 不包引号，值就被分词拆开。传参和取用两端都加引号，写法是 `"$@"`。
3. **想用 `return` 回传字符串**：`return` 只认 0–255 数字，传字符串直接报错。判断成败用 `return`，拿数据用 `echo`，调用方用 `host=$(函数名)` 接。
4. **日志只记结果、不记开始**：只在成功时打一行，真出问题看不出卡在哪一步。每个任务先记"开始"，再记"完成"或警告，耗时和目标对象一并写进日志。
5. **以为 `set -e` 能兜住所有失败**：`grep` 无匹配返回 1、可选命令失败，`set -e` 会把正常情况当异常退出。可能正常失败的命令要显式处理：`count=$(grep -c ERROR f || true)` 或放进 `if`。

## 五、检查清单

```text
[ ] 能定义函数，用 local 声明内部变量，调用时用 "$@" 传参
[ ] 知道 return 只返回 0/1 状态，回传数据用 echo 由调用方接
[ ] 能写出带时间戳和级别的日志函数，并追加到日志文件
[ ] 能分清 info 走 stdout、warn/error 走 stderr 的分离写法
[ ] 说得出 -e、-u、pipefail 三部分各管什么动机
[ ] 知道 grep 无匹配这类正常失败要显式 || true 或 if 处理
[ ] 脚本骨架是 日志函数 → 业务函数 → main → main "$@"
[ ] 有练习目录 ~/lab，敢把函数改错看报错
```
