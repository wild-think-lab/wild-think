---
title: 第 3 章 · 条件与循环：让脚本自己判断（手把手）
module: 入门篇
summary: 从"脚本只会顺序跑"开始，一步一步加 if 判断、加 for/while 循环、按行读文件、用 case 分派；每步都能当场验证。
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

## 一、先弄懂：脚本要会"看情况办事"

**一句话**：条件是"如果……就……"，循环是"对每一个……都做一遍"。没有它们，脚本只能从头跑到尾，一遇到"文件不存在""参数没给"就直接崩。

**四种结构，先认脸**：

```bash
if [ 条件 ]; then 命令; fi          # 条件为真才执行
for x in 列表; do 命令; done        # 对列表每项跑一遍
while [ 条件 ]; do 命令; done       # 条件为真就一直跑
case "$1" in a) ... ;; esac         # 按值分派，比多层 if 清爽
```

**必须分清的两类括号**：

| 写法 | 说明 | 建议 |
| --- | --- | --- |
| `[ ... ]` | POSIX test，任何 sh 都有 | 要求可移植时用；注意 `<` `>` 要写成 `-lt` `-gt` |
| `[[ ... ]]` | bash 扩展，支持 `&&`、`\|\|`、`=~` 正则 | bash 脚本优先用它，更安全（不会意外分词） |

## 二、动手：一步一步把判断与循环加进去

### 第 1 步：先看没有判断会怎样

```bash
cat > bad.sh <<'EOF'
#!/usr/bin/env bash
ls "$1"
echo "处理完成"
EOF
chmod +x bad.sh
./bad.sh
# 预期：ls: cannot access '': No such file or directory，但"处理完成"照样打印
```

参数都没给还说"处理完成"——这就是"没有判断"的代价。

### 第 2 步：加参数判断

```bash
cat > check-arg.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [ $# -eq 0 ]; then
  echo "用法: $0 <目录>" >&2
  exit 1
fi
if [[ ! -d "$1" ]]; then
  echo "不是目录: $1" >&2
  exit 2
fi
echo "目录存在: $1"
EOF
chmod +x check-arg.sh
./check-arg.sh
# 预期：用法提示，退出码 1
./check-arg.sh /etc
# 预期：目录存在: /etc
./check-arg.sh /no/such
# 预期：不是目录: /no/such，退出码 2
```

三个要点：`>&2` 把错误送 stderr；退出码区分"用法错"和"路径错"；`[[ ! -d ]]` 里 `!` 取反。

常用判断一次记全：

```bash
[[ -f f ]]   # 是普通文件
[[ -d d ]]   # 是目录
[[ -e p ]]   # 存在（不管类型）
[[ -s f ]]   # 存在且非空
[[ -r f ]]   # 可读        [[ -w f ]] 可写
[[ "$a" == "$b" ]]    # 字符串相等
[[ "$n" =~ ^[0-9]+$ ]] # 正则匹配（仅 [[ ]]）
[ "$n" -gt 10 ]       # 数字比较：-eq -ne -gt -ge -lt -le
```

### 第 3 步：加 for 循环，批量处理

```bash
cat > batch.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
for d in /etc/nginx /etc/ssh /etc/systemd; do
  if [[ -d "$d" ]]; then
    echo "OK   $d ($(find "$d" -maxdepth 1 -type f | wc -l) 个文件)"
  else
    echo "MISS $d"
  fi
done
EOF
chmod +x batch.sh && ./batch.sh
# 预期：三行 OK/MISS 结果
```

for 的列表可以是字面值、通配符、命令输出，`for f in *.log` 这种写法遇到文件名带空格会出问题，稳妥写法是：

```bash
while IFS= read -r f; do echo "处理: $f"; done < <(find /var/log -maxdepth 1 -name '*.log')
```

### 第 4 步：按行读文件（最容易被写错的一段）

```bash
printf 'a b\nc d\n' > /tmp/lines.txt
cat > readfile.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
while IFS= read -r line; do
  echo "行内容: [$line]"
done < /tmp/lines.txt
EOF
chmod +x readfile.sh && ./readfile.sh
# 预期：两行分别完整输出，空格保留
```

对比错误写法 `for line in $(cat file)`：它按空格切分，`a b` 会变成两行。**读文件只用 `while read`**。

### 第 5 步：while 做"重试直到成功"

```bash
cat > retry.sh <<'EOF'
#!/usr/bin/env bash
set -uo pipefail
n=0
until curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/ | grep -q '^200$'; do
  n=$((n+1))
  if (( n >= 5 )); then echo "5 次都失败，放弃" >&2; exit 1; fi
  echo "第 $n 次未就绪，等 2 秒"
  sleep 2
done
echo "服务就绪"
EOF
chmod +x retry.sh
./retry.sh
# 预期：服务没起时重试 5 次后退出 1；起了则打印"服务就绪"
```

这段注意 `set -uo pipefail` 没加 `-e`：`-e` 会让 `until` 里的失败命令直接终止脚本，反而没法重试。

### 第 6 步：用 case 做分派（替代长串 if）

```bash
cat > ctl.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
case "${1:-}" in
  start)   echo "启动服务" ;;
  stop)    echo "停止服务" ;;
  status)  echo "查看状态" ;;
  *)       echo "用法: $0 {start|stop|status}" >&2; exit 1 ;;
esac
EOF
chmod +x ctl.sh
./ctl.sh start
# 预期：启动服务
./ctl.sh foo
# 预期：用法提示，退出码 1
```

`case` 的 `;;` 不能省，`*)` 分支必须兜底，否则用户输入错值脚本会静默什么都不做。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `[: too many arguments` | 变量没加引号或为空 | 改成 `[ "$x" = "y" ]`，或换 `[[ ]]` |
| `unary operator expected` | 变量为空导致条件不完整 | 用 `[[ ]]` + 引号 |
| 循环只跑了一次 | `read` 在管道/子 shell 里，计数丢失 | 用 `< <(...)` 或改成 `for` |
| 文件名带空格被拆开 | 用 `for f in $(ls)` | 改 `while read` + `find -print0` |
| 数字比较结果不对 | 用了 `>` 而不是 `-gt`，被当重定向 | `[ "$a" -gt "$b" ]` |
| `set -e` 下重试循环直接退出 | 循环条件里的失败命令触发 `-e` | 临时 `set +e` 或用 `if ! cmd` |
| case 分支不生效 | 少了 `;;` 或模式写错 | `bash -x` 看实际匹配值 |

## 四、五个坑

1. **`[ $var = x ]` 不加引号**
   现象：变量为空时报 `unary operator expected`。
   怎么避免：`[[ "$var" == x ]]`。

2. **用 `for f in $(ls)` 遍历文件**
   现象：文件名带空格就被拆碎。
   怎么避免：`find ... -print0 | while IFS= read -r -d '' f`。

3. **在管道里给变量赋值**
   现象：循环里 `count=$((count+1))` 出了循环还是 0。
   原因：管道每一段在子 shell 里。
   怎么避免：用 `< <(...)` 进程替换。

4. **`while read` 不加 `-r`**
   现象：内容里的反斜杠被吞。
   怎么避免：固定写 `while IFS= read -r line`。

5. **case 忘了兜底 `*)`**
   现象：输错参数脚本静默成功，自动化里查不出来。
   怎么避免：`*)` 打印用法并 `exit 1`。

## 五、本章要点与练习

**要点**

- `[[ ]]` 优先，`[ ]` 用于可移植；字符串必加引号。
- 数字比较用 `-eq/-gt/-lt`，不要用 `>`。
- 读文件固定 `while IFS= read -r`。
- 重试循环别让 `set -e` 掐死。
- `case` 必须有兜底分支并返回非 0。

**练习**

1. 写一个脚本，接收多个目录，逐个统计文件数，不存在的目录打印警告但继续处理其余目录。
2. 用 `while read` 读一个含空格路径的清单文件，逐个 `test -d` 并输出结果。
3. 把 `ctl.sh` 扩展成支持 `restart`，并用 `[[ "$1" =~ ^(start|stop|restart|status)$ ]]` 先做一次整体校验。
