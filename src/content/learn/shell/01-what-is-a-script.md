---
title: 第 1 章 · 脚本是什么：写出第一个能跑的脚本（手把手）
module: 入门篇
summary: 从"为什么不能老手敲"讲到 shebang、执行权限、退出码与 bash -x；每步都有可复制的命令和预期输出。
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

## 一、先弄懂：脚本就是"把命令存成文件"

**一句话**：把你在终端里敲熟的一串命令，按顺序写进一个文本文件，以后跑这个文件就等于把那一串全敲一遍。

**为什么值得学**：

- 手敲会漏步、会写错路径、换个人就做不到一样。
- 脚本能进 Git，改了什么有记录，出问题能回退。
- 能挂到 cron 或 systemd，让机器自己干。

**四个必须先认识的词**：

| 词 | 一句话解释 | 常见误解 |
| --- | --- | --- |
| shebang | 文件第一行 `#!/usr/bin/env bash`，告诉系统用哪个解释器 | 以为随便写 `#!bash` 也行（不行，要路径） |
| 执行权限 | `chmod +x` 后才能 `./x.sh` 直接跑 | 以为有读权限就能执行 |
| 退出码 | 脚本最后一条命令的结果，0 成功，非 0 失败 | 以为打印了 "done" 就是成功 |
| 解释执行 | `bash x.sh` 不需要执行权限，`./x.sh` 需要 | 两种方式混用，报权限错 |

## 二、动手：从零到能跑，六步

### 第 1 步：建工作目录，写第一个脚本

```bash
mkdir -p ~/sh-lab && cd ~/sh-lab
cat > hello.sh <<'EOF'
#!/usr/bin/env bash
echo "hello, $(whoami)"
echo "今天是 $(date '+%F %T')"
EOF
cat hello.sh
# 预期：看到三行内容，第一行是 #!/usr/bin/env bash
```

`#!/usr/bin/env bash` 比 `#!/bin/bash` 更通用：它会去找 PATH 里的 bash，在 macOS 或容器里也能用。**这一行必须在第一行第一列**，前面有空格就失效。

### 第 2 步：用两种方式运行，观察差别

```bash
bash hello.sh
# 预期：hello, root（或你的用户名）+ 时间

./hello.sh
# 预期：bash: ./hello.sh: Permission denied
ls -l hello.sh
# 预期：-rw-r--r-- ... 没有 x
```

这一步把"解释器执行"和"直接执行"的区别看清楚了：`bash 文件` 只是把文件内容喂给 bash，不要求可执行位。

### 第 3 步：加执行权限再跑

```bash
chmod +x hello.sh
ls -l hello.sh
# 预期：-rwxr-xr-x
./hello.sh
# 预期：正常输出
```

`chmod +x` 给所有人类别加执行位；更严谨的写法是 `chmod 755`（自己可写、所有人可读可执行）。脚本里有密码就 `chmod 700`。

### 第 4 步：加安全开关和退出码

```bash
cat > hello2.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

NAME="${1:-world}"
echo "hello, ${NAME}"
exit 0
EOF
chmod +x hello2.sh
./hello2.sh
# 预期：hello, world
./hello2.sh 运维
# 预期：hello, 运维
echo "退出码=$?"
# 预期：退出码=0
```

`set -euo pipefail` 是专业脚本的起手式：

- `-e`：任何命令失败立刻退出，不会"带着错误往下跑"。
- `-u`：用了未定义变量就报错，防止 `rm -rf "$DIR/"` 里 DIR 为空。
- `pipefail`：管道中任一段失败都算失败（默认只看最后一段）。

### 第 5 步：故意制造失败，确认退出码

```bash
cat > fail.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
ls /no/such/dir
echo "这行不会执行"
EOF
chmod +x fail.sh
./fail.sh; echo "退出码=$?"
# 预期：打印 ls 的错误，且没有"这行不会执行"，退出码非 0（通常 2）
```

**退出码是脚本和自动化之间的契约**：cron、CI、监控都靠它判断成败。别用 `exit 0` 掩盖错误。

### 第 6 步：学会调试（bash -x 与 shellcheck）

```bash
bash -x hello2.sh 测试
# 预期：每行前面带 + 号，显示实际展开后的命令
```

```bash
dnf install -y ShellCheck 2>/dev/null || true
shellcheck hello2.sh
# 预期：没有输出说明没问题；有 SC2086 之类提示就按建议加引号
```

`bash -x` 解决"为什么跑了但结果不对"，`shellcheck` 解决"这么写以后会不会炸"。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `Permission denied` | 没执行权限 | `ls -l`，`chmod +x` |
| `bad interpreter: No such file` | shebang 路径错，或文件是 CRLF 换行 | `head -1`，`file 脚本`，`dos2unix` |
| 脚本跑了但没效果 | 命令失败被忽略 | 加 `set -e`，用 `bash -x` 看实际执行 |
| `command not found` | PATH 里没有该命令（cron 里最常见） | 写绝对路径，`command -v 名字` |
| 变量为空 | 拼写错或引号位置错 | `bash -x` 看展开结果 |
| 中文乱码/报错 | 文件不是 UTF-8 或 shell 不是 UTF-8 locale | `file 脚本`、`locale` |

## 四、五个坑

1. **shebang 前面有空格或用了 `#!bash`**
   现象：`bad interpreter`。
   怎么避免：第一行第一列写 `#!/usr/bin/env bash`。

2. **Windows 编辑后传到 Linux**
   现象：报 `\r: command not found`。
   怎么避免：`dos2unix`，或编辑器里设 LF。

3. **把 `set -e` 当成万能保险**
   现象：`cmd || true`、`if cmd` 这类写法下 `-e` 不生效，错误被吞。
   怎么避免：关键步骤自己判断返回值，别全靠 `-e`。

4. **脚本放在 `/tmp` 或家目录，别人也能改**
   现象：被替换成恶意内容。
   怎么避免：放 `/opt/scripts`，属主 root，权限 755。

5. **不留日志**
   现象：定时任务失败无从查起。
   怎么避免：输出重定向到日志，日志带时间戳。

## 五、本章要点与练习

**要点**

- 脚本 = 命令清单 + shebang + 执行权限。
- `bash x.sh` 不需执行位，`./x.sh` 需要。
- 起手就写 `set -euo pipefail`。
- 退出码决定自动化怎么判断成败。
- 调试两件套：`bash -x` 看执行，`shellcheck` 看隐患。

**练习**

1. 写一个脚本，接收一个目录参数，输出该目录下文件数量与总大小，缺参数时打印用法并返回非 0 退出码。
2. 用 `bash -x` 跑它，指出哪一行展开了哪个变量。
3. 故意把文件存成 CRLF 再执行，记录报错原文，用 `dos2unix` 修好。
