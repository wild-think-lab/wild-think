---
title: 第 2 章 · 变量与参数：脚本怎么接收外部输入（手把手）
module: 入门篇
summary: 从一个写死路径的坏脚本开始，逐步改成带变量、带参数、带选项、带默认值的脚本；每步都能在终端里验证。
minutes: 45
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **Shell**：bash 4.0+（`bash --version`），Linux / macOS / WSL 均可
- **权限**：普通用户即可，涉及系统目录时才用 `sudo`
- **编辑器**：任意文本编辑器，注意保存为 LF 换行
- **前置章节**：[第 1 章](/wild-think/learn/shell/01-what-is-a-script/) 已跑通第一个脚本

> Windows 用户请用 WSL 或 Git Bash，PowerShell 语法不同，本章命令不适用。

## 一、先弄懂：变量是在解决"每次都要改脚本"

看一个真实的小白脚本：

```bash
#!/usr/bin/env bash
tar -czf /data/backup/web01-2026-12-10.tar.gz /var/www/web01
scp /data/backup/web01-2026-12-10.tar.gz root@10.0.0.20:/data/
```

问题很明显：换一台机器要改 5 处，换一天要改 2 处，改漏一处就传错文件。**变量就是把这些格子留空**，运行时填。

**三条铁规则（先背下来，能避开 80% 的语法错）**：

1. 赋值时等号两边**不能有空格**：`name=web01` 对，`name = web01` 会被当成命令。
2. 赋值时左边**不加 `$`**：`name=web01`；取值时才写 `$name`。
3. 取变量养成加花括号的习惯：`${name}`，否则 `$name_suffix` 会被当成一个叫 `name_suffix` 的变量。

**为什么需要引号**：bash 在展开变量之后还会"分词"（按空格切开）。变量里带空格时，不加引号就会被切成多个参数——这是脚本"莫名其妙参数错位"的头号原因。

## 二、动手：从写死到带参，一步一步改

### 第 1 步：先跑一个写死的版本

```bash
mkdir -p ~/sh-lab && cd ~/sh-lab
cat > backup-v1.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
tar -czf /tmp/web01.tar.gz /etc/nginx
echo "done"
EOF
chmod +x backup-v1.sh
./backup-v1.sh
# 预期：done，且 /tmp/web01.tar.gz 存在
```

`set -euo pipefail` 三件事：出错就退出（`-e`）、用未定义变量就报错（`-u`）、管道中任一环失败也算失败（`pipefail`）。**新脚本第一行就加上**，别等出事再补。

### 第 2 步：把写死的路径换成变量

```bash
cat > backup-v2.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
SRC="/etc/nginx"
DST="/tmp"
NAME="nginx-$(date +%F).tar.gz"
tar -czf "${DST}/${NAME}" "${SRC}"
echo "打包完成: ${DST}/${NAME}"
EOF
chmod +x backup-v2.sh && ./backup-v2.sh
# 预期：打包完成: /tmp/nginx-2026-12-10.tar.gz
```

注意 `${DST}/${NAME}` 里的花括号：写成 `$DST/$NAME` 在这种情况下也能跑，但只要后面紧跟字母就必须加，养成习惯最省事。

### 第 3 步：改成接收位置参数

```bash
cat > backup-v3.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
SRC="${1:?用法: $0 <源目录> [目标目录]}"
DST="${2:-/tmp}"
NAME="$(basename "$SRC")-$(date +%F).tar.gz"
tar -czf "${DST}/${NAME}" "${SRC}"
echo "打包完成: ${DST}/${NAME}"
EOF
chmod +x backup-v3.sh
./backup-v3.sh
# 预期：报错 "用法: ./backup-v3.sh <源目录> [目标目录]" 并退出（这就是 :? 的作用）
./backup-v3.sh /etc/nginx
# 预期：打包完成: /tmp/nginx-2026-12-10.tar.gz
./backup-v3.sh /etc/nginx /var/tmp
# 预期：打包到 /var/tmp
```

这段里的三个写法必须掌握：

- `${1:?提示}`：第一个参数为空就打印提示并退出——比后面 tar 报"找不到文件"友好得多。
- `${2:-/tmp}`：第二个参数为空就用默认值 `/tmp`。
- `"$SRC"`：加引号，路径里有空格也不会被拆开。

### 第 4 步：验证引号的差异（亲手做一遍）

```bash
printf '%s\n' $'a b'        # 不加引号：被拆成两行 a 和 b
printf '%s\n' "$(echo a b)" # 加引号：一行 a b
```

再做一个更贴近实际的对比：

```bash
cat > quote-test.sh <<'EOF'
#!/usr/bin/env bash
echo "参数个数: $#"
for x in $@;  do echo "无引号: [$x]"; done
for x in "$@"; do echo "有引号: [$x]"; done
EOF
chmod +x quote-test.sh
./quote-test.sh "hello world" second
# 预期：无引号那组被切成 hello / world / second 三项；有引号那组是 [hello world] 与 [second]
```

结论一句话：**遍历参数永远写 `"$@"`**，`$@` 和 `$*` 都会在参数含空格时出错。

### 第 5 步：加选项（-s / -d），别只靠位置

```bash
cat > backup-v4.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
SRC=""; DST="/tmp"; KEEP=7

usage() { echo "用法: $0 -s <源目录> [-d 目标目录] [-k 保留天数]"; exit 1; }

while getopts "s:d:k:h" opt; do
  case "$opt" in
    s) SRC="$OPTARG" ;;
    d) DST="$OPTARG" ;;
    k) KEEP="$OPTARG" ;;
    h|*) usage ;;
  esac
done

[ -n "$SRC" ] || usage
[ -d "$SRC" ] || { echo "源目录不存在: $SRC" >&2; exit 2; }

NAME="$(basename "$SRC")-$(date +%F).tar.gz"
tar -czf "${DST}/${NAME}" "$SRC"
find "$DST" -name "$(basename "$SRC")-*.tar.gz" -mtime +"$KEEP" -delete
echo "完成: ${DST}/${NAME}，已清理 ${KEEP} 天前的包"
EOF
chmod +x backup-v4.sh
./backup-v4.sh -s /etc/nginx -d /var/tmp -k 3
# 预期：完成: /var/tmp/nginx-2026-12-10.tar.gz，已清理 3 天前的包
./backup-v4.sh -s /not/exist
# 预期：源目录不存在: /not/exist，退出码 2
```

`getopts` 的好处：参数顺序随意、缺参能提示、以后加选项不用改调用方。`$OPTARG` 是当前选项的值。

### 第 6 步：搞清"脚本内变量"和"环境变量"

```bash
cat > env-test.sh <<'EOF'
#!/usr/bin/env bash
LOCAL="只在脚本里"
export SHARED="传给子进程"
bash -c 'echo "子进程看到 LOCAL=[${LOCAL:-空}] SHARED=[$SHARED]"'
EOF
chmod +x env-test.sh && ./env-test.sh
# 预期：LOCAL=[空] SHARED=[传给子进程]
```

规律：普通变量只在本进程；`export` 后子进程才看得到。所以 `crontab` 里跑脚本常因"变量没带过去"失败——要么在脚本里显式写全路径，要么在 crontab 里先 `export`。

### 第 7 步：加日志与退出码（让别人能查）

```bash
sed -i 's|echo "完成: |echo "$(date "+%F %T") 完成: |' backup-v4.sh
./backup-v4.sh -s /etc/nginx; echo "退出码=$?"
# 预期：带时间戳的输出，退出码=0
```

脚本给自动化调用时，**退出码就是契约**：0 成功、非 0 失败。别用 `exit 0` 掩盖错误。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `command not found: name = value` | 赋值时等号两边有空格 | 改成 `name=value` |
| `unbound variable` | 开了 `set -u` 却用了未定义变量 | `${VAR:-默认值}` 或先赋值 |
| 参数被拆成好几段 | 变量没加引号 | 全部改成 `"$VAR"`、`"$@"` |
| 路径含空格时 tar 报错 | 同上，分词 | 加引号，或用 `--` 与数组 |
| 脚本在终端能跑、cron 里失败 | 环境变量/PATH 不同 | 脚本里写绝对路径，必要时 `export PATH` |
| 改了变量却"没生效" | 改的是另一个副本，或子 shell 里赋值 | `bash -x` 跟踪，确认改的文件被执行 |
| `getopts` 不识别选项 | 选项串没写该字母，或用了长选项 | `getopts "s:d:k:"` 与 `--long` 需 `getopt` |

## 四、五个坑

1. **`VAR = value` 带空格**
   现象：报"找不到命令"。
   原因：bash 把 `VAR` 当命令名。
   怎么避免：赋值永远紧凑写。

2. **用 `$*` 或 `$@` 遍历参数**
   现象：传 `"hello world"` 时被当成两个参数。
   怎么避免：固定写 `for x in "$@"`。

3. **不检查参数就开干**
   现象：`rm -rf "$DIR/"` 里 `$DIR` 为空，删到根目录。
   怎么避免：`${1:?}` 强制要求，删除类操作前再 `[ -n "$DIR" ]` 校验。

4. **在脚本里 `cd` 后不判断**
   现象：cd 失败但脚本继续，后续全在错误目录执行。
   怎么避免：`cd "$DIR" || exit 1`，或 `set -e`。

5. **把密码写进脚本变量**
   现象：脚本进了 Git，密码泄露。
   怎么避免：从环境文件读（权限 600），日志里不打印敏感值。

## 五、本章要点与练习

**要点**

- 赋值不加空格不加 `$`，取值加 `${}`。
- 引号决定分词：要展开又怕拆开，就加双引号。
- 位置参数用 `${1:?}` 强制、`${2:-默认}` 兜底。
- 遍历参数只用 `"$@"`；多选项用 `getopts`。
- 普通变量不出进程，`export` 才传给子进程。

**练习**

1. 把 `backup-v4.sh` 改成支持 `-c` 压缩级别，默认 6，并用 `bash -x` 跑一遍确认参数解析顺序。
2. 写一个脚本，接收任意多个目录，逐个打包，任一目录不存在就打印警告但继续处理其余目录（提示：`for d in "$@"` + `[ -d ]`）。
3. 故意把 `"$@"` 改成 `$*`，用带空格的参数运行，记录输出差异并写出原因。
