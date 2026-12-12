---
title: 第 4 章 · 第一批命令：看、找、改（手把手练十个）
module: 基础篇
summary: 从"刚登录黑屏不知道敲什么"讲起，先学会看（我是谁、我在哪、有什么），再学找（文件在哪、内容在哪），最后学改（复制、移动、编辑），十条命令每一条都给完整实操与预期输出，末尾附一张命令速查表与七个新手常犯错误。
minutes: 110
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7/8、Rocky、Ubuntu、Debian 的**文件位置与默认编辑器不同**（CentOS 系默认 `vi`，Ubuntu 常预装 `vim-tiny`，`nano` 需 `apt install nano`）；`tree`、`htop` 在最小安装里都没有，要装。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| 一台 Linux | 能登录 shell | 本地虚拟机或云主机 |
| 普通账号 | 不建议全程 root | 练权限更真实 |
| 可选工具 | `tree`、`nano` | 装一下更好用 |

```bash
# Rocky / CentOS
sudo dnf install -y tree nano 2>/dev/null
# Ubuntu / Debian
sudo apt update && sudo apt install -y tree nano

tree --version | head -1; nano --version | head -1
# 预期：两个版本号
```

## 一、先弄懂：命令、参数、路径三件事

### 命令的基本形状

```
命令  选项  参数
ls    -lh   /var/log
 │      │      └─ 对谁做
 │      └─ 怎么做（-l 长格式 -h 人类可读）
 └─ 做什么
```

| 概念 | 说明 | 例子 |
| --- | --- | --- |
| 短选项 | `-l`，可合并 `-lh` | `ls -lh` |
| 长选项 | `--help` | `ls --human-readable` |
| 绝对路径 | 从 `/` 开始 | `/etc/hosts` |
| 相对路径 | 从当前位置开始 | `./a.txt`、`../b` |
| 家目录 | `~` = `/home/用户名` | `cd ~` |

### 十条命令的分组（先记分组，再记细节）

| 组 | 命令 | 一句话 |
| --- | --- | --- |
| 看 | `whoami` `pwd` `ls` `cat`/`less` | 我是谁、在哪、有什么、内容是什么 |
| 找 | `find` `grep` `which` | 文件在哪、内容在哪、命令在哪 |
| 改 | `cp` `mv` `rm` `mkdir` `touch` | 复制、移动、删除、建目录、建空文件 |
| 编辑 | `vi`/`nano` | 改文件内容 |

## 二、动手 A：看（我是谁，我在哪，这里有什么）

### 第 1 步：确认身份与位置

```bash
whoami
# 预期：你的用户名（不是 root 就对了）

id
# 预期：uid=1000(你的名) gid=1000(...) groups=...

pwd
# 预期：/home/你的名
```

**`pwd` 是"我现在在哪"的唯一可信答案**，别凭提示符猜。

### 第 2 步：看目录内容（四种常用形态）

```bash
cd /etc
ls
# 预期：一屏目录名（hostname、hosts、passwd...）

ls -l | head -5
# 预期：每行以 -rw-r--r-- 或 drwxr-xr-x 开头

ls -lh /var/log | head -5
# 预期：大小带 K/M 单位

ls -lt /var/log | head -3
# 预期：按修改时间从新到旧
```

| 选项 | 作用 |
| --- | --- |
| `-l` | 长格式（权限、属主、大小、时间） |
| `-h` | 人类可读大小 |
| `-a` | 显示隐藏文件（`.` 开头） |
| `-t` | 按时间排序 |
| `-R` | 递归 |

```bash
ls -la ~ 
# 预期：能看到 .bashrc、.bash_history 等隐藏文件
```

### 第 3 步：读文件内容（小文件 cat，大文件 less）

```bash
cat /etc/hostname
# 预期：一行主机名

wc -l /etc/passwd
# 预期：行数（几十行）

less /etc/services
# 预期：进入分页浏览；按 q 退出
```

**`less` 里的按键**：空格下一页、`b` 上一页、`/关键词` 搜索、`n` 下一个、`q` 退出。

```bash
head -3 /etc/passwd; tail -3 /etc/passwd
# 预期：前 3 行与后 3 行

tail -f /var/log/messages 2>/dev/null || sudo tail -f /var/log/syslog
# 预期：实时滚动；Ctrl+C 退出（CentOS 看 messages，Ubuntu 看 syslog）
```

**`tail -f` 是看日志的日常动作**，CentOS 7 与 Ubuntu 日志文件位置不同。

### 第 4 步：看清"树下有什么"

```bash
tree -L 2 /etc/nginx 2>/dev/null || ls -R /etc | head -20
# 预期：树形两层；没有 tree 时用 ls -R
```

## 三、动手 B：找（文件、内容、命令）

### 第 1 步：按名字找文件

```bash
find /etc -maxdepth 1 -name "host*" -type f
# 预期：/etc/host.conf /etc/hostname /etc/hosts

find /var/log -name "*.log" -mtime -1 2>/dev/null | head -5
# 预期：最近一天修改过的 log 文件

find ~ -type d -name ".ssh"
# 预期：/home/你的名/.ssh（若存在）
```

| 选项 | 含义 |
| --- | --- |
| `-name` | 按名字（支持通配符） |
| `-type f/d` | 文件/目录 |
| `-mtime -1` | 1 天内修改 |
| `-size +10M` | 大于 10M |
| `-maxdepth` | 限制递归深度 |

**`find /` 从根开始搜会卡很久**，先限定目录。

### 第 2 步：在文件里找内容

```bash
grep -n "root" /etc/passwd | head -3
# 预期：1:root:x:0:0:root:/root:/bin/bash（带行号）

grep -r "nameserver" /etc/ 2>/dev/null | head -3
# 预期：/etc/resolv.conf:nameserver ...

grep -c "bash" /etc/passwd
# 预期：统计出现行数
```

**`-r` 递归目录时要防权限报错**，加 `2>/dev/null` 或 `-s`。

### 第 3 步：查命令在哪、属于哪个包

```bash
which ls; type -a ls
# 预期：/usr/bin/ls，且提示 ls is aliased（若有别名）

command -v vim
# 预期：/usr/bin/vim（若未装则无输出）

# 包归属（三种发行版的命令不同）
rpm -qf /usr/bin/ls 2>/dev/null || dpkg -S /usr/bin/ls 2>/dev/null
# 预期：coreutils-... 或 coreutils: /usr/bin/ls
```

| 发行版 | 查包归属 |
| --- | --- |
| CentOS/Rocky | `rpm -qf <文件>` |
| Ubuntu/Debian | `dpkg -S <文件>` |

## 四、动手 C：改（建、拷、移、删、编辑）

### 第 1 步：建目录与空文件

```bash
mkdir -p ~/lab/linux/day4/sub
cd ~/lab/linux/day4
touch a.txt b.txt
ls -l
# 预期：a.txt b.txt 大小为 0
```

**`mkdir -p` 会一次建多层**，已存在也不报错。

### 第 2 步：复制（注意 -r 与 -a）

```bash
cp a.txt a.bak
cp -r sub sub2
ls
# 预期：a.txt a.bak b.txt sub sub2

cp -a /etc/skel ./skel-copy
ls -ld skel-copy /etc/skel
# 预期：权限与时间被保留（-a = 归档模式）
```

**拷目录必须 `-r`**，否则报 `omitting directory`。

### 第 3 步：移动与改名

```bash
mv b.txt c.txt
mv c.txt sub/
ls sub/
# 预期：c.txt
```

**`mv` 在同一分区是改名（瞬间），跨分区是复制+删除（慢）**。

### 第 4 步：删除（最危险的一步）

```bash
mkdir -p /tmp/rmtest && touch /tmp/rmtest/{1,2,3}.txt
rm -i /tmp/rmtest/1.txt
# 预期：提示 remove regular file? 输 y 才删

rm -r /tmp/rmtest
ls /tmp/rmtest 2>&1 | tail -1
# 预期：No such file or directory
```

**永远别执行 `rm -rf /` 或 `rm -rf $VAR/`（变量为空时等于删根）**。写 `rm -rf "${VAR:?}/"` 让空值直接报错。

### 第 5 步：用 nano 编辑一个文件

```bash
nano hello.txt
# 输入：Hello Linux
# Ctrl+O 保存 → Enter 确认 → Ctrl+X 退出
cat hello.txt
# 预期：Hello Linux
```

### 第 6 步：用 vi 做同样的事（必须会，因为很多机器只有 vi）

```bash
vi hello2.txt
# 按 i 进入插入模式，输入 Hello vi
# 按 Esc，输入 :wq 回车
cat hello2.txt
# 预期：Hello vi
```

| 操作 | vi 命令 |
| --- | --- |
| 进入插入 | `i` |
| 退出插入 | `Esc` |
| 保存退出 | `:wq` |
| 不保存退出 | `:q!` |
| 删除一行 | `dd`（普通模式） |

**卡在 vi 里出不来**：按 `Esc`，再输 `:q!` 回车。

### 第 7 步：把十个命令串成一次小任务

```bash
cd ~
mkdir -p lab/report && cd lab/report
printf 'alice 90\nbob 85\ncarol 95\n' > scores.txt
cat scores.txt
grep -c . scores.txt
# 预期：3

sort -k2 -nr scores.txt > sorted.txt
cat sorted.txt
# 预期：carol 95 / alice 90 / bob 85

cp sorted.txt backup-$(date +%F).txt
ls -lh
# 预期：多一个 backup-2026-12-12.txt
```

## 五、命令速查表

| 目的 | 命令 | 关键选项 |
| --- | --- | --- |
| 我是谁 | `whoami`、`id` | — |
| 我在哪 | `pwd` | — |
| 有什么 | `ls` | `-l -a -h -t` |
| 看内容 | `cat`、`less`、`head`、`tail` | `-n`、`-f` |
| 找文件 | `find` | `-name -type -mtime -maxdepth` |
| 找内容 | `grep` | `-n -r -c -i` |
| 命令在哪 | `which`、`type`、`command -v` | — |
| 建目录 | `mkdir` | `-p` |
| 建文件 | `touch` | — |
| 复制 | `cp` | `-r -a -i` |
| 移动/改名 | `mv` | `-i` |
| 删除 | `rm` | `-r -i`（慎用 `-f`） |
| 编辑 | `nano`、`vi` | `Ctrl+O/X`、`:wq` |

## 六、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `command not found` | 没装/不在 PATH | `echo $PATH`、`command -v` |
| `Permission denied` | 无权限/无执行位 | `ls -l`、`id` |
| `No such file or directory` | 路径错/相对路径基准错 | `pwd`、`ls` |
| `Is a directory` | 拷目录没加 `-r` | 加 `-r` |
| vi 出不来 | 还在插入模式 | `Esc` 再 `:q!` |
| `find` 卡住 | 从 `/` 全盘搜 | 加 `-maxdepth` |
| `grep -r` 一堆报错 | 权限不足 | `2>/dev/null` |
| 删完发现删错 | 无回收站 | 先 `ls` 确认，重要数据先备份 |

## 七、五个坑

1. **`rm -rf` 带变量**
   现象：变量为空时删根。
   怎么避免：`${VAR:?}` 保护，或先 echo 再执行。

2. **相对路径当绝对路径**
   现象：`cd` 换目录后命令全错。
   怎么避免：脚本里一律绝对路径。

3. **`cp -r` 覆盖已有目录**
   现象：目标里多一层嵌套。
   怎么避免：先 `ls` 目标再定目标写法（`sub/` 与 `sub` 差别很大）。

4. **只看 `ls` 不看 `ls -la`**
   现象：隐藏文件被忽略（如 `.env`）。
   怎么避免：习惯 `-la`。

5. **用 `cat` 看大文件**
   现象：刷屏、终端卡。
   怎么避免：`less` 或 `head`。

## 八、本章要点与练习

**要点**

- 命令三要素：命令 + 选项 + 参数；
- 看：`whoami`/`pwd`/`ls`/`cat`/`less`；
- 找：`find`（文件）、`grep`（内容）、`command -v`（命令）；
- 改：`cp -r`、`mv`、`rm -i`、`nano`/`vi`；
- 危险命令先 echo 再执行，变量加 `:?`。

**练习**

1. 用 `ls -lh` 列出 `/var/log` 中最大的三个文件。
2. 用 `find` 找出家目录下 7 天内修改过的 `.txt` 文件。
3. 用 `grep -rn` 在全站找 `nameserver` 出现的文件。
4. 建 `~/lab/day4`，拷一份 `/etc/skel`，比较 `cp -r` 与 `cp -a` 的权限差异。
5. 用 vi 建一个文件写三行，再用 `sort` 排序保存成新文件。
