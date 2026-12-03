---
title: 第 4 章 · 函数与日志：脚本也要能排障
module: 入门篇
summary: 重复逻辑收进函数并用局部变量隔离，写出带时间戳和级别的日志，理解脚本安全开关。
minutes: 35
---

## 一、先弄懂它是什么

办公室里有专门负责复印的同事，不用每次都教他操作；**函数（function）就是脚本里这个专职同事**：一段起了名字的重复逻辑，需要时喊名字就行。日志是工单记录：谁、什么时间、做了什么、结果如何，三个月后回来排障全靠它。这一章讲函数定义、局部变量、返回值边界、库文件组织与分级日志；变量参数在变量那一章，重定向管道在重定向那一章，脚本性能在性能那一章，这里不展开。

### 函数定义与调用

```bash
函数名() {
  # 函数体
}
```

调用时写函数名即可；函数必须定义在调用之前，否则报 `command not found: 函数名`。函数参数内部用 `$1`、`$@` 取用，多参数传递用 `"$@"` 保住带空格的值。

### local 与作用域

Shell 变量默认全局：函数内改了同名变量，外层和后续调用都被影响。函数里的临时值先 `local` 声明，只在函数内有效。

```bash
ensure_dir() {
  local dir=$1
  [ -d "$dir" ] && { echo "目录已存在: $dir"; return 0; }
  mkdir -p "$dir" && echo "已创建: $dir"
}
```

判据：`local: can only be used in a function` 说明 `local` 写在了函数外面；函数内出现与外层同名变量，先查是否漏了 `local`。

### return 只返回状态码

```
return 0/1：只返回 0–255 的退出状态码，表示成败
echo：回传字符串或数据，由调用方用 $(函数名) 接
```

判据：`return "web01"` 会报 `return: 需要数值参数`——状态用 return，数据用 echo，这是两者分界线。

### 库文件 source 的组织

重复函数不只在单脚本内复用时，收进独立库文件，需要时 `source` 引入。

```bash
# lib/common.sh
log() { ... }
ensure_dir() { ... }

# 主脚本
source "$(dirname "$0")/lib/common.sh"
```

判据：库文件只放函数与常量，不在顶层直接执行业务命令；被 source 时变量与函数进入当前脚本作用域。

### 分级日志函数

日志至少四要素：时间、级别、动作、结果。INFO 走 stdout，WARN/ERROR 走 stderr，同时追加到日志文件。

```
info ：正常流程节点
warn ：可自愈的异常、降级触发
error：请求失败、依赖报错，需要关注
```

### 安全开关底座

```
set -e：命令失败就退出
set -u：用到未定义变量就报错
set -o pipefail：管道任一环失败算整体失败
```

希望某条命令"失败也继续"，要显式 `cmd || true` 或放进 `if`，否则 `set -e` 把正常情况当异常退出。

一套合格的函数日志脚本与一套不合格的，差别在局部隔离、返回边界清楚、日志可检索、底座开关明确：

- 合格：函数用 local 隔离临时变量，状态用 return、数据用 echo，复用函数进库文件 source 引入，分级日志带时间戳落文件，三开关配齐。
- 不合格：函数变量污染外层，return 回传字符串，重复逻辑散落各脚本，日志只记结果不记开始，grep 无匹配被 set -e 带崩。

**底线：函数定义先于调用；临时变量 local 隔离；return 只回状态码、数据用 echo；复用函数进库文件 source；日志带时间戳级别并分流 stderr；三开关配齐并显式处理正常失败。**

## 二、动手：把重复逻辑收进函数，把输出写进日志

1. 写函数骨架，底座先放三开关：

```bash
mkdir -p ~/lab/func && cd ~/lab/func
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

调用报 `command not found: ensure_dir`，多半是函数定义写在调用之后。

2. 写统一日志函数：时间戳 + 级别 + 落文件：

```bash
cat >> tool.sh <<'EOF'
LOG_FILE=~/lab/app.log
log() { local lvl=$1; shift; printf '%s [%s] %s\n' "$(date '+%F %T')" "$lvl" "$*" >> "$LOG_FILE"; }
info() { log INFO "$*"; }
warn() { log WARN "$*" >&2; }
error() { log ERROR "$*" >&2; }
info "任务开始"; warn "一条警告"; error "一处失败"
EOF
bash tool.sh && cat ~/lab/app.log
# 预期：每行带时间戳、级别和内容，warn/error 同时上 stderr
```

日志写不进去先查目录是否存在、有没有写权限；没有时间戳，查 `date` 与 `printf` 格式串。

3. 抽出库文件并在主脚本 source：

```bash
mkdir -p ~/lab/lib
cat > ~/lab/lib/common.sh <<'EOF'
log() { local lvl=$1; shift; printf '%s [%s] %s\n' "$(date '+%F %T')" "$lvl" "$*"; }
info() { log INFO "$*"; }
warn() { log WARN "$*" >&2; }
EOF
cat > ~/lab/main.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"
info "主脚本启动"
EOF
bash ~/lab/main.sh
# 预期：输出带时间戳的 INFO 行
```

4. 逐个验证安全开关：

```bash
bash -c 'set -u; echo "$NO_SUCH_VAR"'
# 预期：未定义变量报错退出
bash -c 'set -o pipefail; false | true; echo "退出码: $?"'
# 预期：退出码非 0；不开 pipefail 时这里是 0
```

5. 返回值边界：状态用 return，数据用 echo：

```bash
cat > ret.sh <<'EOF'
#!/usr/bin/env bash
get_name() { echo "web01"; }
host=$(get_name); echo "解析到: $host"
EOF
bash ret.sh
# 预期：解析到: web01
```

把 `echo "web01"` 改成 `return "web01"` 会报 `return: 需要数值参数`。

**演练要求**：能定义函数并用 local 声明内部变量；知道 return 只回 0/1 状态、数据用 echo；复用函数进库文件 source；写出带时间戳级别的日志函数；info 走 stdout、warn/error 走 stderr；说得出三开关各管什么。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| command not found: 函数名 | 函数定义在调用之后或名字拼错 | 定义移到调用前；核对函数名拼写 |
| local: can only be used in a function | local 写在函数外面 | 把变量声明移进函数体内部 |
| 日志文件无法写入 | 目录不存在或权限不足 | ls -ld 目录，touch 试写 |
| 未定义变量报错退出 | 开 set -u 引用未赋值变量 | 变量名拼写，用 `${var:-默认}` 兜底 |
| 管道前段失败脚本照常结束 | 没开 pipefail | 开头确认 set -o pipefail，用 $? 看退出码 |
| return: 需要数值参数 | 用 return 回传字符串 | 状态用 return 0/1，数据改 echo 回传 |
| source 后函数仍找不到 | 库文件路径写错或未引入 | 库文件相对路径与 source 语句 |
| 外层变量被函数改乱 | 函数内临时变量漏写 local | 函数体临时值是否都 local 声明 |

## 四、五个坑

1. **函数变量不加 local**
   现象：函数内改了同名变量，外层和后续调用都被影响。
   原因：Shell 变量默认全局。
   怎么避免：函数里临时值先 local 声明，只把需要对外暴露的留在全局。

2. **多参数传递丢掉 `"$@"`**
   现象：带空格参数被分词拆开。
   原因：内部写 `$1`、`$@` 不包引号。
   怎么避免：传参和取用两端都加引号，写法 `"$@"`。

3. **想用 return 回传字符串**
   现象：报 `return: 需要数值参数`。
   原因：return 只认 0–255 数字。
   怎么避免：判断成败用 return，拿数据用 echo，调用方 `host=$(函数名)` 接。

4. **日志只记结果、不记开始**
   现象：真出问题看不出卡在哪一步。
   原因：只在成功时打一行。
   怎么避免：每个任务先记开始，再记完成或警告，耗时与目标对象一并写进日志。

5. **以为 set -e 能兜住所有失败**
   现象：grep 无匹配返回 1，脚本被当异常退出。
   原因：可选命令的正常失败被 set -e 当作错误。
   怎么避免：可能正常失败的命令显式 `|| true` 或放进 if 处理。

## 五、检查清单

```
[ ] 能定义函数，定义在调用之前，调用用函数名
[ ] 函数内临时变量用 local 声明，不污染外层
[ ] 多参数传递与取用两端都用 "$@"
[ ] 知道 return 只返回 0/1 状态，回传数据用 echo
[ ] 复用函数收进库文件，主脚本 source 引入
[ ] 能写出带时间戳和级别的日志函数并追加到文件
[ ] 分清 info 走 stdout、warn/error 走 stderr
[ ] 说得出 -e、-u、pipefail 三部分各管什么
[ ] grep 无匹配这类正常失败显式 || true 或 if 处理
[ ] 脚本骨架：日志函数 → 业务函数 → main → main "$@"
```
