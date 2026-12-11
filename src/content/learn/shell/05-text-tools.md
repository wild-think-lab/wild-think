---
title: 第 5 章 · 文本三件套：grep、awk、sed 够用版（手把手）
module: 熟练篇
summary: 从一份真实日志出发，用 grep 找行、sed 改行、awk 取列做统计，每步都给命令、预期输出与常见错法，最后拼成一条"谁在刷接口"的排查流水线。
minutes: 100
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`。这三件套通常已随系统安装，缺了用包管理器补。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

- 一台 Linux（Rocky 9 / Ubuntu 22.04 均可），能用 `sudo`
- 已装 `grep`、`sed`、`awk`（基本都在，`which grep sed awk` 验证）
- 工作目录：`mkdir -p ~/sh-lab && cd ~/sh-lab`

```bash
cd ~/sh-lab
grep --version | head -1; sed --version | head -1; awk --version 2>/dev/null | head -1
# 预期：三条版本信息，grep 为 GNU grep
```

**Ubuntu 与 Rocky 的 awk**：Ubuntu 默认是 `mawk`，Rocky 是 `gawk`。本章只用 POSIX 通用语法，两边都能跑。

## 一、先弄懂：三个工具各管一件事

| 工具 | 管什么 | 一句话 |
| --- | --- | --- |
| `grep` | **按条件找行** | "哪些行符合" |
| `sed` | **按规则改行** | "把这行改成那样" |
| `awk` | **按列算数** | "第 9 列求和/分组" |

**它们的数据模型都是"逐行流式处理"**：读一行、处理一行、输出一行，不用把整个文件读进内存——这就是为什么几 GB 日志也能秒出结果。

### 三个容易搞混的点

1. `grep` 不改文件，只筛选；要改得靠 `sed -i` 或重定向。
2. `sed` 的 `s///` 默认只替换**每行第一次**，要全部替换得加 `g`。
3. `awk` 的 `$1` 是**字段**（列），`$0` 是整行；默认按空格/Tab 切分。

### 先造一份日志

```bash
cat > access.log <<'EOF'
10.0.0.11 - - [12/Dec/2026:09:00:01 +0800] "GET /api/orders HTTP/1.1" 200 1234 0.021
10.0.0.12 - - [12/Dec/2026:09:00:02 +0800] "GET /api/orders HTTP/1.1" 500 12 0.834
10.0.0.11 - - [12/Dec/2026:09:00:03 +0800] "POST /api/login HTTP/1.1" 401 8 0.012
10.0.0.13 - - [12/Dec/2026:09:00:04 +0800] "GET /health HTTP/1.1" 200 3 0.001
10.0.0.11 - - [12/Dec/2026:09:00:05 +0800] "GET /api/orders HTTP/1.1" 502 0 3.210
10.0.0.12 - - [12/Dec/2026:09:00:06 +0800] "GET /api/orders/9 HTTP/1.1" 200 88 1.502
EOF

wc -l access.log
# 预期：6 access.log
```

## 二、动手 A：grep —— 找行

### 第 1 步：三个最常用参数

```bash
grep "500" access.log
# 预期：第 2 行（含 500）

grep -c "200" access.log
# 预期：3

grep -n "401" access.log
# 预期：3:10.0.0.11 ... 401 ...
```

| 参数 | 作用 |
| --- | --- |
| `-c` | 只输出匹配行数 |
| `-n` | 带行号 |
| `-i` | 忽略大小写 |
| `-v` | 反向（不匹配的行） |
| `-r` | 递归目录 |
| `-E` | 扩展正则（用 `|` `+` `()` 必须加） |
| `-o` | 只输出匹配到的部分 |

### 第 2 步：多个条件怎么写

```bash
grep -E "500|502" access.log | wc -l
# 预期：2

grep -E '"(POST|PUT) ' access.log
# 预期：只出现那个 POST 行
```

**常见错法**：`grep "500|502"` 不加 `-E` 会被当字面量，结果 0 行。

### 第 3 步：反向，排除健康检查

```bash
grep -v "/health" access.log | wc -l
# 预期：5（总数 6 减掉 1 条 health）
```

### 第 4 步：`-o` 只掏出想要的那段

```bash
grep -oE 'GET [^ ]+' access.log | sort | uniq -c | sort -rn
# 预期：
#   4 GET /api/orders
#   1 GET /api/orders/9
#   1 GET /health
```

**这是最实用的组合**：抽取字段 → 排序 → 计数 → 按数量倒序。

### 第 5 步：递归搜索目录（别套 ls）

```bash
mkdir -p logs && cp access.log logs/a.log
grep -rn "502" logs/
# 预期：logs/a.log:5:...502...
```

**遍历目录时套 `ls` 的三个危害**：

1. 文件名带空格会断词，`my file.log` 被拆成两个参数；
2. 文件名带 `*` `?` 会被再次展开；
3. 文件名以 `-` 开头会被当成选项。

正确写法：`for f in logs/*; do ...` 或直接 `grep -r`。

## 三、动手 B：sed —— 改行

### 第 1 步：默认只打印，不改文件

```bash
sed 's/10.0.0.11/10.0.0.99/' access.log | head -2
# 预期：前两行，第一行 IP 变成 10.0.0.99，第二行不变

grep -c "10.0.0.99" access.log
# 预期：0（原文件没变）
```

**`sed` 不改原文件**是安全默认。要改必须 `-i`（最好带备份：`-i.bak`）。

### 第 2 步：`g` 标志与只改某几行

```bash
sed 's/GET/→GET/' access.log | head -1
# 预期：第一行里第一个 GET 被替换（只替首次）

sed -n '2,4p' access.log | sed 's#HTTP/1.1#HTTP/2#'
# 预期：第 2–4 行的协议版本被改
```

**`/` 要转义，换个分隔符 `#` 更清爽**。

### 第 3 步：按行号/模式删除与打印

```bash
sed -n '1p;6p' access.log
# 预期：只打印第 1 行和第 6 行

sed '/health/d' access.log | wc -l
# 预期：5（删掉含 health 的行）
```

**`-n` 是"别自动打印"**，配合 `p` 才是"只打印我指定的"。不加 `-n` 时 `p` 会导致重复输出。

### 第 4 步：真正改文件（先备份）

```bash
cp access.log access.log.orig
sed -i.bak 's/10.0.0.12/10.0.0.120/g' access.log
grep -c "10.0.0.120" access.log
# 预期：2
ls access.log*
# 预期：access.log 与 access.log.bak

# 恢复
cp access.log.bak access.log
```

**生产上改配置文件**：先 `sed -n` 预览，再 `-i.bak` 落地，最后 `diff` 核对。

## 四、动手 C：awk —— 取列算数

### 第 1 步：认字段

```bash
awk '{print $1}' access.log | head -3
# 预期：三行 IP

awk '{print $9}' access.log | head -3
# 预期：200 / 500 / 401（第 9 字段是状态码）
```

```bash
awk -F'"' '{print $1}' access.log | head -1
# 预期：切在双引号上，$1 是引号前的部分
```

**字段号取决于切分方式**：这份日志按空格切时状态码正好是 `$9`；换成 Nginx 默认格式或字段对数不同时，先用 `awk '{print NF}'` 数一下再取。

### 第 2 步：统计状态码分布

```bash
awk '{print $9}' access.log | sort | uniq -c | sort -rn
# 预期：
#   3 200
#   1 500
#   1 502
#   1 401
```

用 awk 自己算更省一步：

```bash
awk '{c[$9]++} END{for (k in c) printf "%s %d\n", k, c[k]}' access.log | sort -k2 -rn
# 预期：同上（顺序由 sort 决定）
```

**`c[$9]++` 是 awk 的关联数组**：用状态码当键自增。`END{}` 在处理完所有行后执行。

### 第 3 步：按条件过滤再统计

```bash
# 只看 5xx，统计每个 IP 多少次
awk '$9 ~ /^5/ {c[$1]++} END{for (i in c) print i, c[i]}' access.log
# 预期：10.0.0.11 1 与 10.0.0.12 1

# 只看慢请求（最后一段耗时 > 1 秒）
awk '{t=$NF+0; if (t>1) print $1, t}' access.log
# 预期：两行，含 3.210 和 1.502
```

**`$NF` 是最后一个字段**，`+0` 强制转数字；不做这一步字符串比较会出错（`"10" < "9"` 成立）。

### 第 4 步：求和、平均、最大

```bash
awk '{s+=$9; n++} END{printf "行数 %d，状态码合计 %d\n", n, s}' access.log
# 预期：行数 6，状态码合计 1803

awk '{t=$NF+0; if (t>max) {max=t; line=$0}} END{printf "最慢 %.3fs\n%s\n", max, line}' access.log
# 预期：最慢 3.210s 与对应整行
```

### 第 5 步：格式化输出与内置变量

```bash
awk '{printf "%-12s %s\n", $1, $9}' access.log
# 预期：IP 左对齐 12 宽，后面接状态码

awk 'NR==1{print "首行"} NR>1{print NR": "$1}' access.log | head -3
# 预期：首行 / 2: 10.0.0.12 / 3: 10.0.0.11
```

| 变量 | 含义 |
| --- | --- |
| `NR` | 当前行号（跨文件累计） |
| `FNR` | 当前文件内的行号 |
| `NF` | 当前行字段数 |
| `$0` | 整行 |

## 五、动手 D：串成一条排查流水线

### 第 1 步：谁在刷接口

```bash
awk '$9 ~ /^5/ {print $1}' access.log | sort | uniq -c | sort -rn
# 预期：10.0.0.11 1 / 10.0.0.12 1
```

### 第 2 步：哪些路径最慢（TOP 3）

```bash
awk -F'"' '{split($2, r, " "); t=$NF+0; printf "%s %.3f\n", r[2], t}' access.log \
  | sort -k2 -rn | head -3
# 预期：/api/orders 3.210 排第一
```

### 第 3 步：统计 5xx 的路径

```bash
awk -F'"' '$9 ~ /^5/ {split($2, r, " "); print r[2]}' access.log | sort | uniq -c
# 预期：2 /api/orders（两次失败）
```

### 第 4 步：封装成可复用脚本

```bash
cat > logstat.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

LOG=${1:?用法: $0 <日志文件>}

echo "== 总行数 =="
wc -l < "$LOG"

echo "== 状态码分布 =="
awk '{c[$9]++} END{for (k in c) printf "%6s %d\n", k, c[k]}' "$LOG" | sort

echo "== 5xx 来源 IP =="
awk '$9 ~ /^5/ {print $1}' "$LOG" | sort | uniq -c | sort -rn

echo "== 最慢 3 条 =="
awk '{printf "%.3f %s %s\n", $NF, $1, $9}' "$LOG" | sort -rn | head -3
EOF

chmod +x logstat.sh
./logstat.sh access.log
# 预期：四段输出，最慢 3 条里 3.210 在最前
```

## 六、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `grep -E "a|b"` 无输出 | 没加 `-E` 或引号被 shell 吃掉 | 加单引号 + `-E` |
| `sed` 改完文件没变化 | 少了 `-i` 或匹配没命中 | 先不加 `-i` 预览 |
| `sed` 报 `unknown option to s` | 内容里含 `/` | 换分隔符 `s#a#b#` |
| awk 求和得到 0 | 字段是字符串 | 加 `+0` 转数字 |
| awk 取不到列 | 分隔符不是空格 | `-F` 指定或 `-F'"'` |
| 遍历目录报"文件不存在" | `for f in $(ls)` 断词 | 用 `for f in dir/*` |
| `-o` 无输出但确实有匹配 | 用了 BRE 不支持的分组 | 改 `-oE` |
| 中文乱码 | locale 不是 UTF-8 | `export LANG=C.UTF-8` |

## 七、五个坑

1. **`for f in $(ls)`**
   现象：文件名带空格就崩。
   怎么避免：`for f in dir/*` 或 `grep -r`。

2. **`sed -i` 不备份**
   现象：改错了回不去。
   怎么避免：`sed -i.bak`，重要文件先 `cp`。

3. **`sort | uniq -c` 忘了先 sort**
   现象：计数被拆成多段，结果错。
   怎么避免：`uniq` 只合并相邻重复，必须先排序。

4. **awk 里用字符串比较数字**
   现象：`"10" < "9"` 判定为真，阈值过滤全错。
   怎么避免：`$NF+0` 强制数值。

5. **grep 正则不加 `-E`**
   现象：`|` `+` `()` 全被当字面量。
   怎么避免：默认用 `grep -E`。

## 八、本章要点与练习

**要点**

- grep 找行、sed 改行、awk 算列，三者都流式处理；
- `grep -o` + `sort | uniq -c | sort -rn` 是最高频组合；
- `sed -i.bak` 才安全，`s///g` 才全替换；
- awk 的 `$1/$NF/NR` 与关联数组 `c[$9]++` 是核心；
- 遍历文件永远别套 `ls`。

**练习**

1. 统计 `access.log` 中 4xx 与 5xx 各多少条。
2. 用 `sed` 把日志里的 `12/Dec/2026` 全部改成 `2026-12-12`，并保留备份。
3. 用 awk 求平均响应时间，保留三位小数。
4. 找出耗时 > 1 秒且状态码 200 的请求，输出 IP 与路径。
5. 把 `logstat.sh` 改成支持多个日志文件并输出合计。
