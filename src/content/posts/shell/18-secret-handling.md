---
title: 脚本里的敏感数据：umask、600 权限与不落盘的传参
description: 命令行参数与环境变量在本机可见，讲清关闭回显读口令、umask 077、文件 600、退出清理与日志脱敏口径。
date: 2023-03-05
tags: [Shell,安全,权限]
---

### 起因：口令拼进命令行被 ps 看到

备份脚本把口令拼在 `mysqldump -p'密码'` 命令行上；同机普通用户 `ps aux` 就能看到整行命令，明文口令挂在进程列表里。环境变量也不是保险箱：`/proc/<pid>/environ` 同机进程同样可读。本篇只讲敏感数据的传递、读取与落盘权限边界。

### 两条泄露通道：命令行进 ps，环境变量进 environ

进程启动时，内核把命令行参数放在 `/proc/<pid>/cmdline`，把环境变量放在 `/proc/<pid>/environ`；本机其他进程按约定权限即可读取。两条通道的暴露窗口都是进程存活期间：

```bash
# 反面写法：口令出现在 ps 命令行
mysqldump -u root -p'Strong#Pass123' backup > backup.sql

# 反面写法：环境变量也不是保险箱
export DB_PASS='Strong#Pass123'
/app/run_backup.sh

# 读取查看（本机同权限用户可见）
ps -eo pid,args | grep mysqldump
cat /proc/"$(pgrep -f run_backup)"/environ | tr '\0' '\n' | grep DB_PASS
```

- 命令行参数对短进程也可能被快照到：ps、监控代理、`auditd` 日志都可能留存命令行。
- 环境变量比命令行略隐蔽，但仍是进程可见信息；子进程会继承父进程的环境变量，泄露面顺着调用链放大。
- 口令传进程序的稳妥口径：让程序从配置文件（权限受限）或受控的环境入口读，而不是拼在命令行；数据库客户端可走 `--defaults-extra-file`，配置文件本身按 600 存放。

### 读取口令：read -s、stty -echo，输入不回显

需要在脚本里交互式输入口令时，不能用普通 `read`：回显会把口令打在终端和历史里。`read -s` 关闭回显；底层是 `stty -echo`，用完恢复 `stty echo`：

```bash
#!/usr/bin/env bash
set -euo pipefail

if [ -t 0 ]; then
  read -rsp '请输入数据库口令：' db_pass
  echo
else
  echo "非交互终端：请从受控配置入口提供口令" >&2
  exit 1
fi

# 用程序自己的配置入口读取，不拼进命令行
mysql --defaults-extra-file=/etc/backup/my.cnf -e 'SELECT 1'
```

- `read -s` 只在 TTY 上有效；标准输入被重定向或 cron 拉起时，先 `[ -t 0 ]` 守卫，没有交互输入就走配置文件入口。
- `stty -echo` 关回显后，脚本异常退出要确保 `stty echo` 恢复；可以用 trap 挂一个恢复函数，避免终端永久不回显。
- 口令存在脚本变量里只在内存短暂停留，脚本退出随之释放；不要把变量再 `echo` 出来调试。
- 输入历史：交互式 shell 的命令历史会记录含口令的命令，含敏感信息的行不要落进历史文件。

### 落盘权限：umask 077、文件 600 与敏感文件清理

口令必须落盘时（配置文件、临时凭据），默认 umask 022 下新建文件是 644，同机其他用户可读；先收 umask，再把文件权限压到 600：

```bash
#!/usr/bin/env bash
set -euo pipefail

umask 077
umask_check="$(umask)"   # 0077

# 敏感配置文件：属主读写，其他用户无任何权限
install -m 600 /dev/stdin /etc/backup/my.cnf <<'EOF'
[client]
user=root
password=Strong#Pass123
EOF

cleanup() { rm -f /etc/backup/my.cnf.tmp; }
trap cleanup EXIT INT TERM
```

- umask 077 让新建文件默认 600、目录 700；在脚本开头设置，覆盖后续所有新建文件，不要靠事后 `chmod` 补救。
- `install -m 600` 直接以受限权限创建文件；`chmod 600` 用于既有文件，先建文件再改权限之间存在短暂窗口。
- 不要往 `/tmp` 明文写密码：`/tmp` 是同机共享目录，`/dev/shm` 内存盘同样同机可见，换个目录并不能隔离其他本地用户。
- 临时敏感文件用 trap 在退出时删除；进程被 `kill -9` 留下的残留，下次启动扫描过期凭据再清。文件命名、随机路径和并发隔离见临时文件与锁那篇，本篇只守权限这一面。

### 日志脱敏：token 不进 set -x，随机口令用 openssl 生成

调试开关和日志是另一类泄露面。`set -x` 打开后，PS4 会把每条命令展开打进日志；口令变量一旦出现在命令行展开里，就跟着进了调试日志。日志里只留脱敏后的标识，不打完整值：

```bash
# 反面：开 -x 后口令变量被展开进日志
set -x
curl -H "Authorization: Bearer $TOKEN" https://api.example.com/health

# 正向：日志只记掩码，完整值不写入日志
masked="$(printf '%s' "$TOKEN" | cut -c1-4)****"
echo "[$(date '+%F %T')] 使用令牌 $masked 调用接口"

# 生成随机口令：不靠 /dev/urandom 手工拼
openssl rand -hex 16
```

- 开 `set -x` 排查含口令的流程时，先确认日志去向；PS4 展开的是变量当前值，不是变量名。
- 日志脱敏按前缀掩码或哈希留痕，能追溯是哪份凭据，又不暴露明文；错误提示里也别带回口令片段。
- 随机口令用 `openssl rand -hex 16`（32 个十六进制字符）或 `openssl rand -base64 24`，不要用时间戳、主机名这类可预测值当口令。
- 轮转出去的日志要和主日志同一套权限；备份、采集代理带走的日志副本，同样按含敏感信息处理。

| 泄露面 | 可见范围 | 处理口径 |
| --- | --- | --- |
| 命令行参数 | 本机 ps、监控与审计日志可见 | 不拼口令；走程序配置文件或受控入口 |
| 环境变量 | `/proc/<pid>/environ`，子进程继承 | 不视为保密通道；按进程可见信息对待 |
| 终端回显 | 屏幕与 shell 历史 | `read -s` / `stty -echo`，先守卫 TTY |
| 落盘敏感文件 | 同机其他本地用户 | umask 077、文件 600，trap 清理残留 |
| 调试与业务日志 | 日志文件、采集副本 | token 掩码留痕，`set -x` 不展开口令 |

### 本章要点

- 命令行参数进 ps、环境变量进 environ，两条都是本机可见通道，口令不要拼在命令行上
- 交互读口令用 `read -s` 或 `stty -echo`，先 `[ -t 0 ]` 守卫，退出时恢复终端回显
- 落盘先 `umask 077`，敏感文件 600；`/tmp` 与 `/dev/shm` 都不隔离本地用户
- 临时敏感文件 trap 清理；命名与并发隔离属于临时文件那篇的范围，本篇只守权限
- 日志里 token 只留掩码，`set -x` 会展开变量值；随机口令用 `openssl rand` 生成
