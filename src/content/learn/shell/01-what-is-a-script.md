---
title: 第 1 章 · 脚本是什么：shebang 与第一个能跑的脚本
module: 入门篇
summary: 把命令收进文件重复执行，看懂 shebang、执行权限与调试开关，写出第一个能跑通的脚本。
minutes: 30
---

## 一、先弄懂它是什么

每周五都要走同一套手工流程：清理临时文件、打包归档、记下结果。手敲命令的问题不是慢，而是不可重复——上周敲对了，这周漏一步结果就变。**脚本（script）就是一份写在文件里的命令清单**，交给 Shell 从上到下逐条执行，下次只要跑这一个文件。

它不负责图形界面和跨平台编译，边界是把终端里敲熟的命令按固定顺序固化下来。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| Shell | 读命令并执行的程序，这里用 bash |
| 解释器 | 真正执行脚本命令的程序，这里就是 bash |
| shebang | 第一行 `#!/usr/bin/env bash`，指定用哪个解释器跑文件 |
| 权限位 | 文件的可读/可写/可执行标记，执行位用 `x` 表示 |
| 子进程 | 脚本单独开出的独立进程，其内目录切换不带回当前终端 |
| 退出码 | 命令结束的返回数字，`0` 成功，非 `0` 失败 |
| 调试开关 | `set -x`，先打印每条要执行的命令，便于看出走到哪一步 |

## 二、动手：写出第一个能跑、能改、能重复跑的脚本

**Step 1｜确认 bash 在不在**

先确认前提，避免把"命令不存在"误判成脚本写错。

```bash
bash --version
# 预期：第一行打印 GNU bash 版本号，如 5.x
which bash
# 预期：打印 bash 绝对路径，如 /usr/bin/bash
```

报 `command not found` 说明 bash 没装或不在 PATH，先解决环境再往下写。

**Step 2｜建目录写脚本，先过语法检查**

heredoc 把命令清单写进文件，第一行必须是 shebang；`bash -n` 只查语法不执行。

```bash
mkdir -p ~/lab && cd ~/lab
cat > hello.sh <<'EOF'
#!/usr/bin/env bash
echo "hello from $(hostname)"
echo "time: $(date '+%F %T')"
EOF
bash -n hello.sh
# 预期：无输出，语法通过；有报错会指出行号
```

看到报错说明语法写错，按行号回去查；无输出才继续运行。

**Step 3｜加执行位直接跑**

能不能执行是权限位，不是扩展名；没有 `x` 位系统不认它可执行。

```bash
chmod +x hello.sh
ls -l hello.sh
# 预期：权限串里出现 x，如 -rwxr-xr-x
./hello.sh
# 预期：打印主机名一行、当前时间一行
```

报 `Permission denied` 先查 `ls -l` 里有没有 `x`；报 `env: 'bash': No such file or directory` 先 `which bash` 查解释器路径。

**Step 4｜开调试，再故意弄坏一次**

`set -x` 在每条命令执行前先打印；再把命令拼错，读懂 `command not found` 的格式。

```bash
cat > debug.sh <<'EOF'
#!/usr/bin/env bash
set -x
name="新手"
echo "你好，$name"
EOF
chmod +x debug.sh && ./debug.sh
# 预期：命令前带 + 号，再看到 你好，新手
bash -c 'echoo "不存在的命令"'
# 预期：line 1: echoo: command not found
```

看不到 `+` 前缀查 `set -x` 是否写在开头；报错格式是 `文件: 行号: 命令: 原因`，先按行号定位。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `Permission denied` | 文件没有执行位 | `ls -l hello.sh` 查 `x`，再 `chmod +x hello.sh` |
| `echoo: command not found` | 命令名拼错或程序没装 | 按行号核对命令名；`which echoo` 确认 |
| `env: 'bash': No such file or directory` | shebang 指向的解释器找不到 | `which bash` 查路径；先用 `bash hello.sh` 排除脚本问题 |
| 跑了但没有任何输出 | 文件为空，或命令在不执行的分支里 | `cat hello.sh` 看内容；`bash -n` 过语法 |
| `第 N 行: 未定义变量` | 开了 `set -u` 却引用未赋值变量 | 报错变量名是否拼错、是否提前赋值 |
| 看不到调试 `+` 前缀 | `set -x` 位置不对或被关掉 | 确认写在脚本开头，全文搜 `set +x` |

## 四、五个坑

1. **忘了加执行位**：`.sh` 扩展名不会让文件可执行，Linux 只认权限位。没 `chmod +x` 就 `./hello.sh` 会被拒绝；用 `bash hello.sh` 虽能绕过，定时任务和别人接手时照样卡。
2. **shebang 写成 `#!/bin/sh`**：第一行决定解释器，`sh` 不认 bash 的 `[[ ]]`、`function`。本机用 bash 跑能过，被交给 `sh` 跑就整段报错。
3. **分不清 `./脚本` 和 `source 脚本`**：`./脚本` 跑在子进程，里面的 `cd`、变量改动不带回终端；`source` 在当前终端执行。脚本里切了目录回终端还在原地，就是用了 `./`。
4. **改完没保存就运行**：编辑器里改了几行，实际文件还是旧内容，结果和预期对不上。先确认保存，再跑 `bash -n`。
5. **把 shebang 当普通注释**：其他行 `#` 是注释，第一行会被系统读走。写成空白或错路径等于让系统猜解释器，换机器就可能崩。

## 五、检查清单

```text
[ ] 能写出 #!/usr/bin/env bash 开头的脚本，并用 bash -n 通过语法检查
[ ] 能用 chmod +x 加执行位，ls -l 确认权限串里有 x
[ ] 能用 ./hello.sh 直接运行并看到预期输出
[ ] 知道 /usr/bin/env bash 比写死路径更稳
[ ] 会用 set -x 调试，能认出命令前的 + 号前缀
[ ] 能读懂 command not found 里的文件、行号和命令名
[ ] 知道 ./脚本 跑在子进程，目录切换不带回当前终端
[ ] 有练习目录 ~/lab，敢改敢删反复试
```
