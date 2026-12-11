---
title: 第 7 章 · 重定向与管道：让命令能组合起来
module: 熟练篇
summary: 认识文件描述符与重定向，分清管道与重定向，读懂退出码、pipefail 与 tee 用法。
minutes: 35
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **Shell**：bash 4.0+（`bash --version`），Linux / macOS / WSL 均可
- **权限**：普通用户即可，涉及系统目录时才用 `sudo`
- **编辑器**：任意文本编辑器，注意保存为 LF 换行
- **前置章节**：[第 1 章](/wild-think/learn/shell/01-what-is-a-script/) 已跑通第一个脚本

> Windows 用户请用 WSL 或 Git Bash，PowerShell 语法不同，本章命令不适用。

## 一、先弄懂它是什么

想象外卖店有三条通道：点单从后门进，递餐走前门，喊故障走报修通道。命令默认也盯着三条通道：输入从标准输入进来，正常结果从标准输出出去，报错从标准错误出去。重定向就是把某条通道改接到文件或设备；管道是把前一条命令的标准输出直接接到后一条的标准输入。这一章只讲流的方向与退出码；变量参数在变量那一章，函数日志在函数那一章，脚本性能在性能那一章，这里不展开。

### 文件描述符

```
0 标准输入 stdin：命令从这里读
1 标准输出 stdout：正常结果从这里出
2 标准错误 stderr：报错与诊断信息从这里出
```

### 重定向符号与顺序

```
> file：覆盖写入 stdout
>> file：追加写入 stdout
2> file：只接 stderr
&> file：stdout 与 stderr 一起写（bash 简写）
2>&1：把 stderr 接到当前 stdout 指向的地方
< file：把文件接到 stdin
```

顺序有语义：`2>&1` 接的是此刻 stdout 指向的地方，所以必须先定 stdout 去向，再写 `2>&1`。反过来写 `cmd 2>&1 > file`，错误先接到屏幕，之后 stdout 才去文件，结果错误留在屏幕、文件为空。

### 管道与 `|&`

```
cmd1 | cmd2：cmd1 的 stdout 接到 cmd2 的 stdin，两侧并行
cmd1 |& cmd2：stdout 与 stderr 一起接到 cmd2 的 stdin（bash 简写，等价 2>&1 |）
```

判据：管道只传 stdout；想把报错也交给后续命令处理，用 `|&`。

### here-doc 与 here-string

```
here-doc：<<'EOF' ... EOF，把多行文本交给命令 stdin；引号包住 EOF 不展开变量
here-string：<<< "文本"，把单行字符串作为 stdin 传入
```

判据：写多行脚本或配置用 here-doc；喂一小段字符串用 here-string，不必先建临时文件。

### tee 分流

`tee` 一边写文件、一边原样继续往下传：既看屏幕进度，又留档到文件。

```
cmd | tee run.log        # 覆盖写
cmd | tee -a run.log     # 追加写
cmd 2>&1 | tee -a run.log # 错误与正常输出一起留档
```

### 退出码与 pipefail

```
退出码：0 成功、非 0 失败，存在 $? 里
默认管道：退出码只取最后一段，中间段失败被吞掉
pipefail：管道退出码取最后一个失败段的非 0 值
```

判据：脚本里管道链路要 `set -o pipefail`，否则中间段报错脚本照常判定成功。管道右段在子 shell 里跑，里面改的变量回不到外层。

一套合格的重定向管道用法与一套不合格的，差别在流方向清楚、顺序正确、退出码不被吞：

- 合格：分清 0/1/2，重定向顺序先 stdout 后 `2>&1`，报错用 `|&` 或 `2>&1` 一起接，`tee` 留档，开 pipefail 取真实退出码。
- 不合格：管道当重定向用，`2>&1` 顺序写反，只接 stdout 丢 stderr，默认管道吞掉中间段失败，管道右段改外层变量。

**底线：0/1/2 分清；`>` 覆盖 `>>` 追加；先定 stdout 再 `2>&1`；报错一起走用 `|&`；多行用 here-doc、短串用 here-string；`tee` 分流留档；管道开 pipefail。**

## 二、动手：把输出接住，把命令接起来

1. 建练习目录，避免误写系统文件：

```bash
mkdir -p ~/lab/redirect && cd ~/lab/redirect
# 预期：静默返回，pwd 指向 ~/lab/redirect
```

2. 覆盖、追加与错误分流：

```bash
echo "first line" > a.txt
echo "second line" >> a.txt
cat a.txt
# 预期：两行 first line / second line
ls /nonexistent 2> err.txt
cat err.txt
# 预期：err.txt 是 No such file or directory 一类报错
```

err.txt 为空说明命令本身成功；正常输出也进了 err.txt，检查是不是把 stdout 也写进了 `2>`。

3. 合并流、简写与输入重定向：

```bash
ls /nonexistent > all.log 2>&1
# 预期：报错进 all.log，屏幕看不到
ls /nonexistent &> all2.log
grep "line" < a.txt
# 预期：从 a.txt 读入，筛出两行
```

顺序必须先 `> file` 再 `2>&1`；反过来错误仍打屏幕。

4. here-doc 与 here-string：

```bash
cat <<'EOF' > note.txt
line one
line two
EOF
grep line <<< "feed a single string"
# 预期：here-doc 写入两行；here-string 把单行交 grep
```

`'EOF'` 带引号时正文不展开变量；需要展开就去掉引号。

5. 管道、pipefail 与 tee：

```bash
set -o pipefail
ls /nonexistent | cat > /dev/null
echo "退出码=$?"
# 预期：退出码=2；没开 pipefail 时这里是 0

ls /nonexistent 2>&1 | tee -a run.log
# 预期：错误和正常输出一起进 run.log，屏幕也看得到进度
```

退出码是 0 但明明有命令失败，先查是否执行过 `set -o pipefail`。

6. 故意弄坏顺序再修：

```bash
ls /nonexistent 2>&1 > bad.log
# 预期：报错仍打屏幕，bad.log 为空
```

`2>&1` 接的是此刻 stdout 指向的地方，所以必须先把 stdout 指向文件。

**演练要求**：说得出 0/1/2；区分 `>` 与 `>>`；写出合并流正确顺序；用 `$?` 读退出码；开 pipefail；用 `|&`/`2>&1 | tee` 接报错留档；here-doc 与 here-string 分得清。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 重定向后报错仍打屏幕 | `2>&1` 写在 `>` 前面，错误接到原屏幕 | 改成 `cmd > file 2>&1` 再试 |
| 管道某段失败 `echo $?` 却是 0 | 没开 pipefail，只取最后一段退出码 | 先 `set -o pipefail` 再重跑管道 |
| `>>` 之后文件被清空 | 误用 `>` 覆盖而非 `>>` 追加 | 检查命令里是 `>` 还是 `>>` |
| 重定向到文件 Permission denied | 目标目录当前用户无写权限 | `ls -ld 目录`，换到 ~/lab 或 /tmp |
| 管道 while 累计变量最后是 0 | 右段在子 shell 改的变量带不回外层 | 改进程替换 `done < <(cmd)` |
| 日志报错在文件里找不到 | 程序把日志写到 stderr，只接了 stdout | 加 `2>&1` 一起接进去 |
| 后续命令收不到报错 | 管道只传 stdout，报错走了 stderr | 把 stderr 也接进管道再交给后续命令 |
| 重定向后长时间看不到内容 | 输出被块缓冲留在内存 | 用 tee 观察或给程序加行缓冲参数 |

## 四、五个坑

1. **把管道当重定向用**
   现象：文件里什么都没有。
   原因：管道是两段命令首尾相接，重定向是写进文件，机制不同。
   怎么避免：需要落盘用重定向，需要接力处理用管道。

2. **以为管道能保留左侧退出码**
   现象：链路里报错了但脚本判定成功。
   原因：默认管道退出码只取最后一段，中间段失败被吞。
   怎么避免：脚本头部 `set -o pipefail`，让失败段非 0 退出码传出。

3. **重定向顺序写反**
   现象：错误留在屏幕、文件里空。
   原因：`2>&1 > file` 里错误先接到屏幕，stdout 才去文件。
   怎么避免：先定 stdout 去向，再写 `2>&1`。

4. **在管道右段改外层变量**
   现象：`ls | while read` 计数归零。
   原因：管道每段是独立子进程，右段累加带不回外层。
   怎么避免：需要保留结果时改用进程替换。

5. **只接 stdout 丢掉 stderr**
   现象：事后文件里无线索，错误全程上了屏幕。
   原因：数据走 stdout、日志报错走 stderr，只 `> file` 漏掉错误。
   怎么避免：排障时 `2>&1 | tee` 一起留档。

## 五、检查清单

```
[ ] 能说出 0/1/2 分别对应 stdin、stdout、stderr
[ ] 能区分 > 覆盖与 >> 追加，写出 2> 只接错误流
[ ] 能写出合并流正确顺序 cmd > file 2>&1，知道 &> 是简写
[ ] 会用 |& 把 stdout 与 stderr 一起接给后续命令
[ ] 会用 here-doc 写多行、here-string 喂短串
[ ] 能用 $? 读出上一条退出码，知道 0 为成功
[ ] 能解释管道与重定向差别及管道默认吞中间段退出码
[ ] 脚本头部 set -o pipefail 并说明作用
[ ] 能用 2>&1 | tee -a run.log 既看屏幕又存文件
[ ] 知道管道右段是子 shell，改外层变量要用进程替换
```
