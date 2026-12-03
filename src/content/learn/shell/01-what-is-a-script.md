---
title: 第 1 章 · 脚本是什么：shebang 与第一个能跑的脚本
module: 入门篇
summary: 把命令收进文件重复执行，看懂 shebang、执行权限与调试开关，写出第一个能跑通的脚本。
minutes: 30
---

## 一、先弄懂它是什么

每周都要走同一套手工流程：清理临时文件、打包归档、记下结果。手敲命令的问题不是慢，而是不可重复——上周敲对了，这周漏一步结果就变。**脚本就是一份写在文件里的命令清单**，交给 Shell 从上到下逐条执行，下次只要跑这一个文件。它不负责图形界面和跨平台编译，边界是把终端里敲熟的命令按固定顺序固化下来。

| 词 | 一句话解释 |
| --- | --- |
| Shell | 读命令并执行的程序，这里用 bash |
| 解释器 | 真正执行脚本命令的程序，这里就是 bash |
| shebang | 第一行 `#!/usr/bin/env bash`，指定用哪个解释器跑文件 |
| 权限位 | 文件可读/可写/可执行标记，执行位用 `x` 表示 |
| 子进程 | 脚本单独开出的独立进程，其内目录切换不带回当前终端 |
| 退出码 | 命令结束的返回数字，0 成功，非 0 失败 |
| 调试开关 | `set -x`，先打印每条要执行的命令，便于看出走到哪一步 |

### shebang 与执行权限

第一行 shebang 决定用哪个解释器；`#!/usr/bin/env bash` 比写死 `/bin/bash` 更稳，能按 PATH 找到 bash。能不能执行是权限位，不是扩展名；没有 `x` 位系统不认它可执行。

### set -euo pipefail 三个开关各挡什么

```
set -e        任一命令非零退出即中止脚本，不让错误继续往下跑
set -u        引用未定义变量时报错，挡住拼错的变量名
set -o pipefail  管道中任一环失败，整条管道返回非零，不被最后一环掩盖
```

判据：脚本开头三行一起写；`-e` 不覆盖显式判断失败的分支，需要容错的命令单独 `|| true`。

### getopts 解析参数

```
getopts 解析短选项（如 -n 3 -f file），循环里用 case 分支取值
位置参数 $1/$2 与选项分开，脚本调用方式固定下来
```

### 退出码与子进程

`./脚本` 跑在子进程，里面的 `cd`、变量改动不带回当前终端；`source` 在当前终端执行。退出码 0 为成功，非 0 为失败；脚本末尾退出码取最后一条命令，需要时显式 `exit`。

一套合格的脚本入门与一套不合格的，差别在解释器明确、开关配齐、参数可解析：

- 合格：shebang 用 env bash，开头 `-euo pipefail`，参数用 getopts，先 `bash -n` 过语法。
- 不合格：写死 `/bin/sh`，不开容错开关，变量拼错不报错，参数靠记位置。

**底线：shebang 用 env bash；开头配齐 -euo pipefail；选项用 getopts；先语法检查再运行；子进程改动不带回终端。**

## 二、动手：写出第一个能跑、能改、能重复跑的脚本

1. 确认 bash 存在：

```
$ bash --version | head -1
GNU bash, version 5.1.16(1)-release
$ which bash
/usr/bin/bash
```

预期：打印版本号与绝对路径；报 `command not found` 先解决环境，再往下写。

2. 写脚本并过语法检查：

```bash
mkdir -p ~/lab && cd ~/lab
cat > hello.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
name="${1:-world}"
echo "hello $name from $(hostname)"
EOF
bash -n hello.sh
```

预期：`bash -n` 无输出即语法通过；有报错指出行号，按行号回去改。

3. 加执行位并直接运行：

```
$ chmod +x hello.sh
$ ls -l hello.sh
-rwxr-xr-x 1 user user 86 Dec  3 10:50 hello.sh
$ ./hello.sh 老王
hello 老王 from web-01
```

预期：权限串里出现 `x`；带参数运行打印对应名字；`Permission denied` 先查 `ls -l` 有没有执行位。

4. 用 getopts 解析选项：

```bash
cat > backup.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
dir="."
count=3
while getopts "d:n:" opt; do
  case "$opt" in
    d) dir="$OPTARG" ;;
    n) count="$OPTARG" ;;
    *) echo "usage: backup.sh [-d dir] [-n count]"; exit 1 ;;
  esac
done
echo "dir=$dir count=$count"
EOF
bash -n backup.sh && chmod +x backup.sh
./backup.sh -d /data -n 7
dir=/data count=7
```

预期：`-d` 与 `-n` 取值正确；未知选项走 usage 分支退出非零。

5. 用 shellcheck 查常见问题：

```
$ shellcheck hello.sh
In hello.sh line 4:
name="${1:-world}"
^-- SC2154: name is referenced but not assigned
```

预期：按提示定位未赋值或引号问题；shellcheck 告警逐条处理后再跑，不忽略默认建议。

**演练要求**：shebang 用 env bash；开头配齐 `-euo pipefail`；`bash -n` 过语法；执行位确认有 x；选项用 getopts；shellcheck 告警处理过。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Permission denied | 文件没有执行位 | ls -l 查 x 位，再 chmod +x |
| command not found | 命令名拼错或程序没装 | 按行号核对命令名、which 确认 |
| env: bash: No such file | shebang 解释器找不到 | which bash 查路径，先用 bash 脚本名排除 |
| 引用未定义变量报错 | 开 set -u 却没赋值 | 变量名拼写与提前赋值 |
| 管道失败被最后一环掩盖 | 未开 pipefail | 是否 set -o pipefail |
| 错误后脚本仍继续跑 | 未开 set -e | 脚本开头容错开关 |
| 跑了没有任何输出 | 文件为空或进了不执行分支 | cat 看内容、bash -n 过语法 |
| 脚本里 cd 回终端仍在原地 | 跑在子进程 | 是否应 source 而非 ./ 运行 |

## 四、五个坑

1. **忘了加执行位**
   现象：`.sh` 扩展名不会让文件可执行，`./脚本` 被拒绝。
   原因：Linux 只认权限位，不认后缀。
   怎么避免：写完 `chmod +x`，`ls -l` 确认有 x；定时任务与交接不依赖 `bash 脚本名` 绕过。

2. **shebang 写成 #!/bin/sh**
   现象：本机 bash 跑能过，交给 sh 跑整段报错。
   原因：sh 不认 bash 的 `[[ ]]`、`function` 等语法。
   怎么避免：shebang 用 `#!/usr/bin/env bash`，脚本只写 bash 兼容语法。

3. **不开 pipefail 导致失败被掩盖**
   现象：管道前半段失败，最后一环成功，脚本退出码仍是 0。
   原因：管道默认只取最后一环退出码。
   怎么避免：开头 `set -o pipefail`，任一环失败整条管道非零。

4. **混淆 ./脚本 与 source**
   现象：脚本里切了目录，回终端还在原地。
   原因：`./` 跑在子进程，改动不带回终端。
   怎么避免：需要在当前终端生效用 source；脚本内不依赖外部目录状态。

5. **参数靠记位置不用 getopts**
   现象：调用顺序变了就取错值，用法说不清。
   原因：选项与位置参数混在一起。
   怎么避免：短选项用 getopts 解析，脚本头部写清 usage 与参数含义。

## 五、检查清单

```
[ ] shebang 为 #!/usr/bin/env bash
[ ] 开头配齐 set -euo pipefail
[ ] bash -n 通过语法检查
[ ] chmod +x 后 ls -l 确认有执行位
[ ] 能用 ./脚本 直接运行并看到预期输出
[ ] 选项用 getopts 解析并带 usage
[ ] 未定义变量有保护，不引用空值
[ ] 管道失败能被 pipefail 捕获
[ ] 知道 ./脚本 跑在子进程
[ ] shellcheck 告警逐条处理后再运行
```
