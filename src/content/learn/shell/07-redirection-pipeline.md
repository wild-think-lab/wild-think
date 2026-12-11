---
title: 第 7 章 · 重定向与管道：让命令能组合起来（手把手）
module: 熟练篇
summary: 从"日志没写进文件""管道后面的命令读不到数据"讲起，把三个文件描述符、重定向顺序、管道与进程替换逐个跑一遍，最后拼出日志归档与实时监控两条真实流水线。
minutes: 95
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`。本章只用 shell 内建与常见工具（`tee`、`stdbuf`、`mkfifo`），各发行版行为一致。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

- Linux（Rocky 9 / Ubuntu 22.04），bash 4.4+
- 工作目录：`mkdir -p ~/sh-lab/io && cd ~/sh-lab/io`

```bash
cd ~/sh-lab/io
bash --version | head -1
# 预期：GNU bash，version 5.x 或 4.4+
```

## 一、先弄懂：三个文件描述符

| fd | 名称 | 默认指向 |
| --- | --- | --- |
| 0 | stdin 标准输入 | 键盘/终端 |
| 1 | stdout 标准输出 | 终端 |
| 2 | stderr 标准错误 | 终端 |

**绝大多数"日志丢了"的问题，都是只重定向了 1，没管 2。**

### 重定向符号一览

| 写法 | 含义 |
| --- | --- |
| `> f` | stdout 覆盖写 f |
| `>> f` | stdout 追加 f |
| `2> f` | stderr 写 f |
| `&> f` / `> f 2>&1` | 两者都写 f |
| `< f` | 从 f 读 stdin |
| `2>&1` | 把 stderr 指到"当前 stdout 所在处" |
| `\|` | 前一个的 stdout → 后一个的 stdin |
| `\|&` | stdout 和 stderr 都给管道 |

### 顺序为什么重要

```bash
cmd > f 2>&1      # 正确：先把 stdout 指向 f，再把 stderr 指到"stdout 现在的位置"=f
cmd 2>&1 > f      # 错误：先把 stderr 指到"当前 stdout"=终端，然后 stdout 才改到 f
```

**`2>&1` 复制的是"此刻"的指向**，所以顺序决定结果。这是重定向最容易错的一条。

### 管道的本质

```
cmd1 | cmd2
      └─ 内核创建管道，cmd1 的 stdout 接写端，cmd2 的 stdin 接读端
```

两个命令**并行**运行，不是先跑完一个再跑下一个。所以：

- `cmd1` 输出很快、`cmd2` 很慢时，管道缓冲区会写满，`cmd1` 被阻塞（这是正常背压）；
- `cmd1` 报错崩溃时，`cmd2` 可能读到空输入而"静默成功"——**这是最坑的**，必须配 `set -o pipefail`。

## 二、动手 A：把输出正确地落到文件

### 第 1 步：区分 1 和 2

```bash
ls /etc/hostname > out.txt
# 预期：无输出

ls /etc/hostname /nope > out2.txt
# 预期：终端打印 ls: cannot access '/nope'...

cat out2.txt
# 预期：只有 /etc/hostname 那一行 —— 错误信息没进文件
```

### 第 2 步：两种正确写法

```bash
ls /etc/hostname /nope > all.txt 2>&1
cat all.txt
# 预期：两行都在（一行正常、一行错误）

ls /etc/hostname /nope &> all2.txt
cat all2.txt
# 预期：同上，&> 是 bash 简写
```

### 第 3 步：验证顺序错误的后果

```bash
ls /etc/hostname /nope 2>&1 > wrong.txt
# 预期：错误信息打在终端，wrong.txt 里只有正常行
```

**这就是写脚本时"日志里没有报错"的根因**：写成了 `2>&1 > log`。

### 第 4 步：同时看屏幕又存文件

```bash
ls /etc/hostname /nope 2>&1 | tee -a run.log
# 预期：屏幕两行，run.log 也两行

wc -l run.log
# 预期：2 run.log
```

**`tee -a` 是"既输出又追加"**，运维脚本记录执行过程的标准做法。

### 第 5 步：丢弃与静音

```bash
cmd_not_exist 2>/dev/null; echo "退出码 $?"
# 预期：退出码 127（命令不存在），但没有报错刷屏

echo "只保留错误" > /dev/null
```

| 目的 | 写法 |
| --- | --- |
| 全丢弃 | `> /dev/null 2>&1` |
| 只丢错误 | `2>/dev/null` |
| 只丢正常输出 | `> /dev/null` |

## 三、动手 B：管道与常见陷阱

### 第 1 步：管道是并行的

```bash
time (printf 'a\nb\nc\n' | while read -r line; do echo "$line"; sleep 1; done)
# 预期：real ≈ 3s（while 是串行处理，但读端在流式消费）
```

### 第 2 步：管道里变量的"丢失"

```bash
echo "a" | while read -r x; do cnt=$((cnt+1)); done
echo "cnt=$cnt"
# 预期：cnt=（空）—— 因为 while 在子 shell 里跑
```

三种修正：

```bash
# 1. 进程替换（推荐）
while read -r x; do cnt=$((cnt+1)); done < <(echo "a")
echo "cnt=$cnt"
# 预期：cnt=1

# 2. here-string
while read -r x; do cnt2=$((cnt2+1)); done <<< "a"
echo "cnt2=$cnt2"
# 预期：cnt2=1

# 3. shopt -s lastpipe（bash 4.2+，需关闭 job control）
```

**这是 shell 脚本第二大坑**（第一是空格），务必记住 `< <(...)` 写法。

### 第 3 步：pipefail 让失败不静默

```bash
set +o pipefail
false | echo "ok"; echo "code=$?"
# 预期：ok 与 code=0 —— 前面的失败被吞了

set -o pipefail
false | echo "ok"; echo "code=$?"
# 预期：ok 与 code=1 —— 失败被传播
```

**脚本开头永远写 `set -euo pipefail`**，三者缺一不可：`-e` 出错即停、`-u` 未定义变量报错、`pipefail` 管道任一环失败即失败。

### 第 4 步：`stdbuf` 解决"日志不实时"

```bash
# 现象：程序输出被全缓冲，日志文件迟迟不更新
python3 -c 'import time,sys
for i in range(3): print(i); sys.stdout.flush() if False else None; time.sleep(1)' | cat
# 预期：3 秒后才一次性出现

stdbuf -oL python3 -c 'import time
for i in range(3): print(i); time.sleep(1)' | cat
# 预期：每秒一行（行缓冲）
```

**`grep` 写日志文件不实时**同样道理，加 `--line-buffered`。

### 第 5 步：进程替换当"临时文件"用

```bash
diff <(printf '1\n2\n') <(printf '1\n3\n')
# 预期：显示 2c2 与 3

# 比较两台机器同一文件
diff <(ssh host1 cat /etc/hosts) <(ssh host2 cat /etc/hosts) 2>/dev/null || echo "（需两台机器）"
```

## 四、动手 C：两条真实流水线

### 第 1 步：日志归档（压缩 + 保留）

```bash
cat > rotate.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

LOG=/var/log/app.log
[[ -f $LOG ]] || { echo "无日志文件 $LOG"; exit 0; }

STAMP=$(date +%F-%H%M)
cp "$LOG" "/var/log/app-$STAMP.log"
: > "$LOG"                       # 清空但不删 inode，进程继续写

gzip -f "/var/log/app-$STAMP.log"
find /var/log -name 'app-*.log.gz' -mtime +7 -delete

echo "归档完成 app-$STAMP.log.gz"
EOF

chmod +x rotate.sh
echo "test" | sudo tee -a /var/log/app.log >/dev/null 2>&1 || true
sudo ./rotate.sh
# 预期：归档完成 app-日期.log.gz
```

**`: > file` 而不是 `rm`**：正在被进程打开的文件删了会继续占空间，清空才安全。

### 第 2 步：实时监控 + 落盘 + 告警关键词

```bash
cat > watch_err.sh <<'EOF'
#!/usr/bin/env bash
set -uo pipefail

SRC=${1:-/var/log/app.log}

tail -F "$SRC" 2>/dev/null \
  | grep --line-buffered -E 'ERROR|FATAL|panic' \
  | tee -a /var/log/app-errors.log \
  | while IFS= read -r line; do
      printf '%s %s\n' "$(date '+%F %T')" "$line"
    done
EOF

chmod +x watch_err.sh
# 测试（另开终端往里写）
# echo "ERROR db timeout" >> /var/log/app.log
```

**`tail -F` 而不是 `-f`**：`-F` 在日志轮转后能重新打开文件，`-f` 会一直读旧 inode。

### 第 3 步：命名管道做多路复用

```bash
mkfifo /tmp/pipe1 2>/dev/null || true
# 两个消费者同时读同一个流
cat /tmp/pipe1 | grep ERROR > /tmp/err.txt &
cat /tmp/pipe1 | wc -l > /tmp/cnt.txt &
echo -e "ERROR x\nINFO y" > /tmp/pipe1
sleep 1
cat /tmp/err.txt /tmp/cnt.txt
# 预期：ERROR x 与 2
```

**注意**：同一 fifo 的多个读者是**竞争**关系（每条数据只被一个读者拿到），要广播得用 `tee` 分流。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 日志里没有报错 | `2>&1` 顺序写反 | 改成 `cmd > f 2>&1` |
| 管道后面的命令拿不到数据 | 前面命令失败但被吞 | `set -o pipefail` |
| while 里赋值的变量外面没了 | 子 shell | `< <(...)` |
| 日志不实时 | 全缓冲 | `stdbuf -oL` 或 `--line-buffered` |
| 磁盘被日志打满 | 直接 `rm` 了正在写的文件 | 用 `: > file` |
| `tee` 后管道断开 | 下游先退出触发 SIGPIPE | 下游 `head` 之类要注意 |
| 轮转后 `tail -f` 不跟新文件 | 用了 `-f` | 改 `-F` |

## 六、五个坑

1. **`2>&1 > log` 顺序颠倒**
   怎么避免：记住先 `> log` 再 `2>&1`。

2. **用 `rm` 清日志**
   现象：空间没释放。
   怎么避免：`: > file`。

3. **管道里做统计**
   现象：变量、数组在管道后面全是空。
   怎么避免：`while read ... done < <(cmd)`。

4. **忘了 pipefail**
   现象：前段失败、后段"成功"，监控看不出问题。
   怎么避免：`set -euo pipefail` 写死在模板里。

5. **`tail -f` 配 cut/grep 后日志不动**
   现象：轮转后跟丢。
   怎么避免：`tail -F` + `grep --line-buffered`。

## 七、本章要点与练习

**要点**

- 三个 fd，`2>&1` 复制"此刻"的指向，顺序决定结果；
- 管道并行、背压真实存在，`pipefail` 才能让失败可见；
- 管道会开子 shell，用进程替换保住变量；
- 缓冲会让日志"迟到"，`stdbuf`/`--line-buffered` 解决；
- 清日志用 `: >`，跟日志用 `tail -F`。

**练习**

1. 分别写出"只丢错误""只丢正常输出""全丢"三种重定向。
2. 复现 `cnt` 丢失问题，用三种方法各修一次。
3. 用 `stdbuf -oL` 让一个 Python 脚本的输出实时进管道。
4. 把 `rotate.sh` 改成按大小轮转（超过 100M 就切）。
5. 用 `tee` 把一路日志同时送到文件、grep 过滤器和 wc 统计。
