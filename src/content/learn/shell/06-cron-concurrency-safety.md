---
title: 第 6 章 · 定时、并发与安全边界：脚本上生产前的最后一关（手把手）
module: 熟练篇
summary: 从"脚本手动跑得好，一进定时任务就出事"讲起，写好 cron/systemd timer、加文件锁防重入、危险操作先彩排、给日志与退出码，最后做成可交付的运维脚本。
minutes: 105
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；**定时服务名也不同**：CentOS/Rocky 是 `crond`，Debian/Ubuntu 是 `cron`。防火墙端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

- Linux（Rocky 9 / Ubuntu 22.04），能 `sudo`
- `cron` 或 `systemd` 可用
- 已掌握第 1–5 章（脚本、变量、条件循环、函数、文本工具）
- 工作目录：`mkdir -p ~/sh-lab/sched && cd ~/sh-lab/sched`

```bash
cd ~/sh-lab/sched
systemctl is-active crond 2>/dev/null || systemctl is-active cron 2>/dev/null
# 预期：active

which flock logger
# 预期：/usr/bin/flock 与 /usr/bin/logger
```

```bash
# 没装就补
sudo dnf install -y cronie util-linux 2>/dev/null || sudo apt install -y cron util-linux
sudo systemctl enable --now crond 2>/dev/null || sudo systemctl enable --now cron
```

## 一、先弄懂：为什么"手动能跑，定时就废"

cron 执行脚本时环境和你登录的 shell **完全不一样**：

| 差异 | 后果 |
| --- | --- |
| `PATH` 只有 `/usr/bin:/bin` | `python3`、`docker` 找不到 |
| 没有 `LANG` | 中文乱码、排序错 |
| 工作目录是 `$HOME` | 相对路径全错 |
| 没有 tty | 交互式命令直接卡死/退出 |
| 无 `~/.bashrc` | 别名、函数、环境变量都没有 |

**这五条就是绝大多数"手动成功、定时失败"的根因**，不是脚本写错。

### 两种定时器怎么选

| 对比 | cron | systemd timer |
| --- | --- | --- |
| 精度 | 分钟级 | 秒级 |
| 错过后补跑 | 不补 | `Persistent=true` 可补 |
| 依赖关系 | 无 | 可 `After=`/`Requires=` |
| 日志 | 自己重定向 | `journalctl -u` 统一查 |
| 环境 | 极简 | 可 `Environment=` 精确控制 |
| 适合 | 简单周期任务 | 生产、需要可观测与依赖 |

**结论**：临时/简单用 cron，要上生产的用 timer。

### 并发失控长什么样

```
02:00 备份任务开始（跑 50 分钟）
03:00 下一轮又启动 → 两个进程同时写同一个文件 → 备份损坏
```

这就是为什么必须加锁：**定时任务的默认行为是"到点就起"，不管你上一轮跑完没有**。

## 二、动手 A：先写一个"能在 cron 里跑"的脚本

### 第 1 步：脚本骨架（固定三件套）

```bash
cat > backup_demo.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export LANG=C.UTF-8
cd "$(dirname "$0")"

LOG_DIR=/var/log/backup-demo
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/run-$(date +%F).log"

log() { printf '%s [%s] %s\n' "$(date '+%F %T')" "$1" "$2" | tee -a "$LOG"; }

main() {
  log INFO "任务开始 pid=$$"
  local src=/etc
  local dst="/tmp/backup-demo-$(date +%F-%H%M).tar.gz"
  tar czf "$dst" "$src" 2>>"$LOG"
  log INFO "打包完成 $dst $(du -h "$dst" | cut -f1)"
}

trap 'log ERROR "第 $LINENO 行失败，退出码 $?"' ERR
main "$@"
log INFO "任务结束"
EOF

chmod +x backup_demo.sh
./backup_demo.sh
# 预期：两行 INFO 日志，/tmp 下出现 backup-demo-*.tar.gz
```

**四行环境设置是必须的**：`PATH`、`LANG`、`cd` 到脚本目录、`set -euo pipefail`。

### 第 2 步：模拟 cron 的空环境验证

```bash
env -i /bin/bash -c "$PWD/backup_demo.sh"
# 预期：同样成功（因为脚本自己设了 PATH 和 cd）

# 反例：故意不设 PATH 的脚本
cat > bad.sh <<'EOF'
#!/usr/bin/env bash
docker ps > /tmp/x.txt
EOF
chmod +x bad.sh
env -i /bin/bash -c "$PWD/bad.sh"
# 预期：docker: command not found —— 这就是 cron 里最常见的报错
```

### 第 3 步：写进 cron

```bash
crontab -l 2>/dev/null | grep -v backup_demo > /tmp/ct
cat >> /tmp/ct <<EOF
# 每天 02:10 备份，输出进日志
10 2 * * * $PWD/backup_demo.sh >> /var/log/backup-demo/cron.log 2>&1
EOF
crontab /tmp/ct
crontab -l
# 预期：能看到那行任务
```

**用 `crontab 文件` 覆盖**比 `crontab -e` 更适合自动化，但注意 `-l | grep -v` 先剔除旧行，避免重复叠加。

### 第 4 步：五段含义与三个易错写法

```
10 2 * * *  命令
│  │ │ │ │
│  │ │ │ └── 星期（0-7，0 和 7 都是周日）
│  │ │ └──── 月（1-12）
│  │ └────── 日（1-31）
│  └──────── 时（0-23）
└─────────── 分（0-59）
```

| 错法 | 问题 | 正确 |
| --- | --- | --- |
| `* * * * *` 跑重活 | 每分钟一次，必重叠 | 明确到分/时 |
| `0 2 * * * cd /opt && ./a.sh` | `%` 与 `&&` 在 cron 里语义特殊 | 写成脚本调用 |
| `10 2 * * * /path/a.sh` 无重定向 | 输出丢失，报错无处查 | `>> log 2>&1` |

**`%` 在 crontab 里是换行符**，命令里出现 `date +%F` 会被截断，必须写成 `\%`，或者干脆放进脚本里。

## 三、动手 B：加锁防重入

### 第 1 步：用 flock 包住任务

```bash
cat > locked_task.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

LOCK=/var/lock/locked_task.lock
exec 9>"$LOCK"
if ! flock -n 9; then
  echo "$(date '+%F %T') 上一轮还在跑，跳过本次" | tee -a /var/log/locked_task.log
  exit 0
fi

echo "$(date '+%F %T') 开始 pid=$$" | tee -a /var/log/locked_task.log
sleep 20
echo "$(date '+%F %T') 结束 pid=$$" | tee -a /var/log/locked_task.log
EOF

sudo mkdir -p /var/lock && chmod +x locked_task.sh
```

**`exec 9>file` 打开文件描述符 9**，`flock -n 9` 非阻塞加锁：拿不到锁立刻返回非 0。

### 第 2 步：并发验证

```bash
( ./locked_task.sh & ./locked_task.sh & wait )
cat /var/log/locked_task.log
# 预期：一个"开始…结束"，另一个"上一轮还在跑，跳过本次"
```

**这才是正确的并发保护**：第二个进不来自动退出，而不是两个一起跑坏数据。

### 第 3 步：`-w` 与阻塞式的区别

```bash
flock -w 30 9    # 最多等 30 秒，等到就继续
flock -n 9       # 不等，拿不到立刻退出
```

| 场景 | 用哪种 |
| --- | --- |
| 定时任务防重叠 | `-n`（跳过本次更安全） |
| 多个进程抢一个资源 | `-w N`（等一会儿） |

### 第 4 步：进程级锁（不依赖文件）

```bash
cat > pidlock.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
PIDFILE=/var/run/pidlock.pid

if [[ -f $PIDFILE ]] && kill -0 "$(cat $PIDFILE)" 2>/dev/null; then
  echo "已有实例在跑 pid=$(cat $PIDFILE)，退出"
  exit 0
fi
echo $$ > "$PIDFILE"
trap 'rm -f "$PIDFILE"' EXIT

echo "running $$"
sleep 10
EOF

chmod +x pidlock.sh
( sudo ./pidlock.sh & sudo ./pidlock.sh & wait )
# 预期：一个 running，另一个提示已有实例
```

**flock 优于 pidfile**：进程被 `kill -9` 时 pidfile 残留会误判，flock 随文件描述符关闭自动释放。

## 四、动手 C：危险操作先彩排

### 第 1 步：给脚本加 `--dry-run`

```bash
cat > cleanup.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

DAYS=${DAYS:-7}
DIR=${DIR:-/tmp/demo-files}
DRY=0
[[ ${1:-} == --dry-run ]] && DRY=1

echo "目标：$DIR，$DAYS 天前的文件，dry-run=$DRY"

mapfile -t victims < <(find "$DIR" -type f -mtime +"$DAYS" 2>/dev/null || true)
echo "待删除 $((${#victims[@]})) 个文件"
printf '  %s\n' "${victims[@]:0:5}"

if (( DRY )); then
  echo "[dry-run] 不实际删除"
  exit 0
fi

for f in "${victims[@]}"; do
  rm -f -- "$f"
done
echo "已删除 ${#victims[@]} 个"
EOF

chmod +x cleanup.sh
mkdir -p /tmp/demo-files
touch -d '10 days ago' /tmp/demo-files/old1.log /tmp/demo-files/old2.log
touch /tmp/demo-files/new.log

./cleanup.sh --dry-run
# 预期：待删除 2 个文件，列表含 old1/old2，最后 [dry-run] 不实际删除
ls /tmp/demo-files
# 预期：三个文件都还在
```

### 第 2 步：确认无误再真跑

```bash
./cleanup.sh
# 预期：已删除 2 个
ls /tmp/demo-files
# 预期：只剩 new.log
```

**彩排三原则**：

1. 先打印"将要做什么"（受影响对象数量 + 前几条样例）；
2. `--dry-run` 是默认推荐路径，真删要显式加参数；
3. `rm` 永远带 `--` 和绝对路径。

### 第 3 步：`set -u` 救你一次

```bash
cat > dangerous.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
rm -rf "${TARGET_DIR:?TARGET_DIR 必须设置}"/*
EOF
chmod +x dangerous.sh
./dangerous.sh
# 预期：TARGET_DIR 必须设置，脚本退出，什么都没删
```

**`${VAR:?msg}` 是最便宜的保险**：变量为空就直接退出，避免 `rm -rf /*` 那种事故。

## 五、动手 D：改成 systemd timer（生产推荐）

### 第 1 步：service 单元

```bash
sudo tee /etc/systemd/system/backup-demo.service >/dev/null <<'EOF'
[Unit]
Description=Demo backup task
After=network-online.target

[Service]
Type=oneshot
User=root
WorkingDirectory=/root/sh-lab/sched
Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
Environment=LANG=C.UTF-8
ExecStart=/root/sh-lab/sched/locked_task.sh
Nice=10
IOSchedulingClass=best-effort
IOSchedulingPriority=7
EOF
```

**`WorkingDirectory` 与 `Environment`** 显式声明后，就绕开了所有 cron 环境坑。

### 第 2 步：timer 单元

```bash
sudo tee /etc/systemd/system/backup-demo.timer >/dev/null <<'EOF'
[Unit]
Description=Run backup-demo daily

[Timer]
OnCalendar=*-*-* 02:10:00
Persistent=true
RandomizedDelaySec=120

[Install]
WantedBy=timers.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now backup-demo.timer
```

```bash
systemctl list-timers backup-demo.timer
# 预期：NEXT 时间显示明天 02:10，LAST 为当前

systemctl start backup-demo.service
systemctl status backup-demo.service --no-pager | head -5
# 预期：Active: inactive (dead) 且 Result=success（oneshot 跑完即退）
```

**`Persistent=true`** 让机器关机错过的时间点在开机后补跑一次，这是 cron 做不到的。

### 第 3 步：日志与排错

```bash
journalctl -u backup-demo.service -n 20 --no-pager
# 预期：能看到脚本输出与退出状态

systemctl cat backup-demo.timer
# 预期：打印 timer 配置，确认 OnCalendar 正确
```

```bash
# 验证 OnCalendar 语法
systemd-analyze calendar '*-*-* 02:10:00'
# 预期：Next elapse: ... 与 UTC 时间
```

### 第 4 步：一个任务只能有一个实例

```bash
# 在 [Service] 里加一行
# 加在 ExecStart 之后
#（改完 daemon-reload）
```

```ini
StartLimitIntervalSec=0
```
```ini
[Service]
ExecStart=/root/sh-lab/sched/locked_task.sh
Restart=no
```
```ini
# 若要求"同一时刻最多一个"，systemd 的 oneshot + 上一个未结束会排队执行
```

**要点**：systemd 的 oneshot 服务在上一轮未结束时，默认会**排队等**而不是并发；再加脚本内的 flock 就是双保险。

## 六、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| cron 里 `command not found` | PATH 太短 | 脚本内 `export PATH=...` |
| 定时任务中文乱码 | 无 `LANG` | `export LANG=C.UTF-8` |
| 相对路径找不到文件 | 工作目录是 `$HOME` | 脚本内 `cd "$(dirname "$0")"` |
| 输出为空、无从排查 | 没重定向 | `>> log 2>&1` |
| 一天跑了多次 | `%` 被当换行截断命令 | 写成脚本或转义 `\%` |
| 两轮任务重叠 | 没加锁 | `flock -n` |
| 锁文件残留导致永远跳过 | 用了 pidfile | 改用 flock |
| `systemctl status` 显示 failed | ExecStart 路径/权限 | `journalctl -u` 看详细 |
| timer 不触发 | 未 `enable` 或 OnCalendar 错 | `list-timers`、`systemd-analyze calendar` |

## 七、五个坑

1. **在 crontab 里写 `cd /opt && ./x.sh`**
   现象：命令没执行，日志里也没有。
   原因：cron 用 `/bin/sh` 解析，`%` 和部分语法行为不同。
   怎么避免：全部逻辑放进脚本，crontab 只写"脚本路径 + 重定向"。

2. **不加锁就跑重活**
   现象：数据损坏、磁盘打满。
   怎么避免：`flock -n` 包住主流程。

3. **用 `kill -9` 杀任务**
   现象：pidfile 残留，后续永远跳过。
   怎么避免：用 flock；必须用 pidfile 时加 `trap ... EXIT` 清理。

4. **危险脚本没有 dry-run**
   现象：一次误删，无法挽回。
   怎么避免：默认 dry-run，`--yes` 才真执行；`${VAR:?}` 兜底。

5. **只靠 cron 的邮件看结果**
   现象：邮件系统不通，出事没人知道。
   怎么避免：输出写日志 + 关键失败 `logger` 上报，或接监控告警。

## 八、本章要点与练习

**要点**

- cron 环境极简：PATH、LANG、工作目录、无 tty 是四大坑；
- 脚本骨架：`set -euo pipefail` + `export PATH/LANG` + `cd "$(dirname "$0")"` + 日志重定向；
- 防重入用 `flock -n`，优于 pidfile；
- 危险操作先 `--dry-run` 彩排，变量用 `${VAR:?}`；
- 生产定时优先 systemd timer（`Persistent`、`journalctl`、依赖控制）。

**练习**

1. 写一个脚本，在 `env -i` 环境下也能正确运行。
2. 用 `flock -n` 保护一个 sleep 20 的任务，同时启动两次验证只有一个执行。
3. 给 `cleanup.sh` 加 `--yes` 参数，只有显式传入才真删。
4. 把 cron 任务迁到 systemd timer，用 `journalctl` 查到执行记录。
5. 故意把 `OnCalendar` 写错，用 `systemd-analyze calendar` 定位并修正。
