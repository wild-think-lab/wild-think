---
title: 第 11 章 · 三剑客进阶：grep / sed / awk 与日志统计（手把手）
module: 进阶篇
summary: 从"几万行日志里找答案"讲起，先分清三件工具各自负责什么，再用六个真实问题练手：筛行、按时间过滤、字段提取、分组计数、Top N 排序、批量改名，每步给预期输出与判据。
minutes: 100
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum` 装 `gawk`/`grep`，CentOS 8+/Rocky 用 `dnf`，Ubuntu/Debian 用 `apt`；**默认 `awk` 实现不同**：Ubuntu 默认 `mawk`（功能少），要装 `gawk` 才有 `--csv`、`gensub`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 |
| --- | --- |
| 系统 | Rocky 9 / Ubuntu 22.04 / CentOS 7 |
| 工具 | `grep` `sed` `awk` `sort` `uniq` `cut` `tr`（系统自带） |
| 样例数据 | 本章自造一份访问日志 |

```bash
awk --version 2>&1 | head -1
# 预期：GNU Awk 5.x（Ubuntu 若显示 mawk，执行 sudo apt install -y gawk 后重试）

mkdir -p ~/sh-lab/text && cd ~/sh-lab/text
```

### 造一份样例日志

```bash
cat > access.log <<'EOF'
10.0.0.11 - - [12/Dec/2026:09:01:12 +0800] "GET /index.html HTTP/1.1" 200 5123 0.021
10.0.0.12 - - [12/Dec/2026:09:01:15 +0800] "GET /api/user HTTP/1.1" 200 812 0.108
10.0.0.11 - - [12/Dec/2026:09:02:01 +0800] "POST /api/login HTTP/1.1" 401 96 0.034
10.0.0.13 - - [12/Dec/2026:09:02:44 +0800] "GET /static/app.js HTTP/1.1" 200 15220 0.012
10.0.0.12 - - [12/Dec/2026:09:03:10 +0800] "GET /api/order HTTP/1.1" 500 210 1.402
10.0.0.11 - - [12/Dec/2026:09:04:02 +0800] "GET /index.html HTTP/1.1" 304 0 0.008
10.0.0.14 - - [12/Dec/2026:10:11:03 +0800] "GET /admin HTTP/1.1" 403 88 0.011
10.0.0.13 - - [12/Dec/2026:10:12:30 +0800] "GET /api/order HTTP/1.1" 200 1024 0.951
10.0.0.12 - - [12/Dec/2026:10:15:44 +0800] "DELETE /api/order/9 HTTP/1.1" 500 210 2.310
10.0.0.15 - - [12/Dec/2026:10:20:09 +0800] "GET /index.html HTTP/1.1" 200 5123 0.019
EOF

wc -l access.log
# 预期：10 access.log
```

## 一、先弄懂：三件工具的分工

| 工具 | 一句话职责 | 典型问题 |
| --- | --- | --- |
| `grep` | **选行**：按模式挑出符合的行 | 有哪些 500？ |
| `sed` | **改行**：对行做替换/删除/插入 | 去掉时间戳里的时区 |
| `awk` | **按列算**：字段提取、条件、汇总 | 每个 IP 访问几次？ |

**判断口诀**：整行留下用 grep，整行改写用 sed，按列计算用 awk。

### 三种工具都离不开的东西

| 概念 | 说明 |
| --- | --- |
| 记录（record） | 默认一行 |
| 字段（field） | awk 的 `$1..$NF`，默认按空格/Tab 切 |
| 分隔符 | `-F` 指定，日志里常是空格或 `\|` |
| 模式（pattern） | 正则，`grep -E`、`sed 's///g'`、awk `/re/` |

### awk 的三个代码块（必须记住）

```awk
BEGIN { 开始前执行一次 }
      { 每一行执行 }
END   { 结束后执行一次 }
```

## 二、动手 A：grep 精准筛行

### 第 1 步：基础筛与计数

```bash
grep -c ' 500 ' access.log
# 预期：2

grep -E ' (401|403|500) ' access.log
# 预期：4 行（1 个 401、1 个 403、2 个 500）
```

### 第 2 步：排除与上下文

```bash
grep -v ' 200 ' access.log | wc -l
# 预期：5（非 200 的行）

grep -B1 -A1 ' 500 ' access.log
# 预期：每个 500 行前后各一行上下文
```

### 第 3 步：只输出匹配片段

```bash
grep -oE '/api/[a-z]+' access.log | sort | uniq -c | sort -rn
# 预期：/api/order 3、/api/user 1、/api/login 1（顺序按次数降序）
```

`-o` 只打印命中部分，是"从日志里抽字段"最省事的办法。

## 三、动手 B：sed 改写与批量处理

### 第 1 步：替换但不改原文件

```bash
sed 's/ +0800//' access.log | head -2
# 预期：时间戳里 +0800 消失，文件本身未变

sed -i.bak 's/ +0800//' access.log && ls access.log*
# 预期：生成 access.log.bak，原文件被修改
```

**`-i.bak` 先备份再改**，生产上永远带后缀。

### 第 2 步：按行号操作

```bash
sed -n '3,5p' access.log     # 只打印 3~5 行
sed '1d' access.log | head -1 # 删除第 1 行
sed '2a\# 这是插入的注释' access.log | head -3
# 预期：第 2 行后出现注释行
```

### 第 3 步：只对匹配行动手

```bash
sed -E '/\/admin/ s/403/401/' access.log | grep admin
# 预期：admin 那行状态码变 401，其它行不变
```

`sed '/模式/ s/旧/新/'`：先限定行，再做替换。

### 第 4 步：批量改名（练习常考）

```bash
mkdir -p rename-lab && cd rename-lab
touch a_demo.txt b_demo.txt
for f in *_demo.txt; do mv -- "$f" "${f/_demo/}"; done
ls
# 预期：a.txt b.txt
```

**不要用 `for f in $(ls)`**：文件名含空格会断词，用通配符。

## 四、动手 C：awk 按列计算（本章重点）

### 第 1 步：看清字段编号

```bash
awk 'NR<=2 {for(i=1;i<=NF;i++) printf "%d=[%s] ", i, $i; print ""}' access.log
# 预期：1=[10.0.0.11] 2=[-] ... 7=["GET] 8=[/index.html] ...
```

**awk 默认按空格切**，日志里 `"GET /x HTTP/1.1"` 被切成三段，所以状态码在 `$9`、字节在 `$10`、耗时在 `$11`。

### 第 2 步：按列筛选

```bash
awk '$9==500 {print $1, $7, $11}' access.log
# 预期：两行，形如 10.0.0.12 "GET 1.402
```

```bash
awk '$9>=400 {print $1}' access.log | sort -u
# 预期：10.0.0.11 / .12 / .13 / .14
```

### 第 3 步：分组计数（最常用）

```bash
awk '{c[$1]++} END {for (ip in c) print c[ip], ip}' access.log | sort -rn
# 预期：3 10.0.0.11 / 3 10.0.0.12 / 2 10.0.0.13 / 1 10.0.0.14 / 1 10.0.0.15
```

**`c[$1]++` 就是"以第一列为键计数"**，这是 awk 最值钱的一句。

### 第 4 步：求和、平均、最大值

```bash
awk '{s+=$10; n++} END {printf "总字节=%d 平均=%.1f\n", s, s/n}' access.log
# 预期：总字节=28396 平均=2839.6

awk '$9==200 && $11>max {max=$11; url=$7} END {print "最慢:", url, max}' access.log
# 预期：最慢: "GET 0.951 附近值（视数据而定）
```

### 第 5 步：组合统计报表（一次出结果）

```bash
awk '
  $9 ~ /^[45]/ {err++}
  $11 > 1     {slow++}
  {total++; bytes+=$10}
  END {
    printf "请求=%d 错误=%d(%.0f%%) 慢请求=%d 流量=%.1fKB\n",
      total, err, total?err*100/total:0, slow, bytes/1024
  }' access.log
# 预期：请求=10 错误=4(40%) 慢请求=3 流量=27.7KB
```

### 第 6 步：自定义分隔符与 CSV

```bash
awk -F: '{print $1}' /etc/passwd | head -3
# 预期：root / bin / daemon

printf 'ip,code\n10.0.0.1,200\n10.0.0.2,500\n' > s.csv
awk -F, 'NR>1 && $2==500 {print $1}' s.csv
# 预期：10.0.0.2
```

**`NR>1` 跳过表头**，是处理 CSV 的第一件事。

## 五、判据表

| 需求 | 用哪个 | 命令骨架 |
| --- | --- | --- |
| 挑出含某词的行 | grep | `grep -n 'word' f` |
| 排除含某词的行 | grep | `grep -v 'word' f` |
| 只抽匹配片段 | grep | `grep -oE 're' f` |
| 批量替换文本 | sed | `sed -i.bak 's/a/b/g' f` |
| 删除/插入某行 | sed | `sed '3d'`、`sed '3a\x'` |
| 某列等于某值 | awk | `awk '$9==500'` |
| 分组计数 | awk | `awk '{c[$1]++} END{...}'` |
| 求和/平均 | awk | `awk '{s+=$2} END{print s/NR}'` |
| 排序取 TopN | sort+head | `... \| sort -rn \| head -5` |

## 六、五个坑

1. **grep 直接搜 `500` 把字节数也匹配进来**
   现象：结果比预期多。
   怎么避免：加边界，如 `grep -E ' 500 '` 或 awk 精确比 `$9==500`。

2. **`sed -i` 不带备份**
   现象：改错无法回滚。
   怎么避免：`-i.bak`。

3. **正则里 `+`/`(` 不生效**
   现象：`grep 'a+b'` 没匹配。
   怎么避免：用 `-E`（或 `egrep`）。

4. **awk 默认分隔符当万能**
   现象：CSV/日志格式一换就全错。
   怎么避免：`-F` 显式指定，先 `print NF` 看列数。

5. **`for f in $(ls)`**
   现象：文件名含空格断词。
   怎么避免：`for f in *.txt`。

## 七、本章要点与练习

**要点**

- grep 选行、sed 改行、awk 按列算；
- `grep -o` 抽片段，`sed -i.bak` 保命，`awk '{c[$1]++}'` 计数；
- awk 的 BEGIN/主块/END 三段结构；
- 状态码常在 `$9`（默认空格切分时）；
- 所有改动先备份，所有统计先 `NR`/`NF` 自检。

**练习**

1. 用 awk 统计每个 URL 的平均耗时（提示：`sum[$7]+=$11`）。
2. 打印耗时 >1s 且状态 500 的行，只保留 IP 与 URL。
3. 用 sed 把日志里 `HTTP/1.1` 全部改成 `HTTP/2`，保留 `.bak`。
4. 用 grep -oE 抽出所有 `/api/xxx`，按次数降序取前 2。
5. 写一条命令输出：总请求数、错误率、Top1 IP。
