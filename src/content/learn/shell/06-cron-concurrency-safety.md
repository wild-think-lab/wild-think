---
title: 第 6 章 · 定时、并发与安全边界：脚本上生产前的最后一关
module: 熟练篇
summary: 对比两种定时器的选型差别，用文件锁防重入，危险操作先空跑彩排，再放入定时任务。
minutes: 40
---

## 一、先弄懂它是什么

定时任务像排班表：到点自动开工，不用人盯着。防重入像同一工位不能两人同时上——上一班还没干完，下一班不能再派一个进来。dry-run 则是彩排：先把要做的动作打印出来给人看，确认无误再真动手。上生产前要回答：什么时候跑、跑重了怎么办、会不会误删、出错谁能看见。

这一章不负责把脚本写得多复杂，只给脚本划安全边界：定时方式怎么选、并发怎么拦、危险动作怎么兜底。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| cron | 系统自带定时调度器，条目写在 crontab 里，按时间表达式触发 |
| systemd timer | systemd 接管的定时器，配一个 `.timer` 文件和一个 `.service` 文件 |
| 重入 | 上一次还没结束，下一次又启动，两个实例叠在一起跑 |
| 锁 | 阻止第二个实例进入的标记，常用 `flock` 文件锁或手写 PID 文件 |
| 环境变量 | 定时任务继承的变量集合；cron 的环境比交互终端干净得多 |
| dry-run | 空跑模式：只打印将要执行的动作，不真正改动系统 |
| 定时任务 | 到点自动执行的脚本及其调度配置 |
| 日志 | 定时任务留下的运行痕迹，cron 靠重定向收集，timer 进 journal |

## 二、动手：给脚本加锁、定时、留空跑开关

**Step 1｜写带文件锁的脚本，手动连跑两次**

`exec 9>锁文件` 打开文件描述符，`flock -n 9` 加非阻塞锁；拿不到锁说明已有实例在跑，直接退出。

```bash
mkdir -p ~/lab && cd ~/lab
cat > locked.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
exec 9>/tmp/mytask.lock
flock -n 9 || { echo "已有实例在跑，本次退出"; exit 0; }
echo "任务开始 $(date '+%T')"; sleep 3; echo "任务结束"
EOF
chmod +x locked.sh
./locked.sh &
./locked.sh
# 预期：第二个实例打印 已有实例在跑，本次退出
```

不加锁时两个"任务开始"会同时出现，这就是要拦的重入。第二个没退出，查 `flock -n` 是否生效、锁路径是否一致；`flock: command not found` 说明没装 `flock`。

**Step 2｜写 cron 条目，看清环境差异**

cron 的 PATH 很短、工作目录和交互终端不同，命令和日志都写绝对路径；`*/5 * * * *` 表示每 5min 跑一次。

```bash
crontab -l
# 预期：列出已有条目；首次为空属正常
# 参考条目（crontab -e 里写）：
# */5 * * * * /usr/bin/flock -n /tmp/mytask.lock /tmp/locked.sh >> /tmp/locked.log 2>&1
```

cron 读不到终端里设的变量，需要的在脚本内显式赋值。到点没跑先查三件事：命令是不是绝对路径、输出有没有 `>> 日志 2>&1`、脚本能不能手动跑通。

**Step 3｜换成 systemd timer，对比日志与补跑**

timer 由 `.timer` 管触发时间、`.service` 管执行内容；错过开机时段可补跑，输出自动进 journal。对比 cron：cron 最小间隔靠时间表达式控制，依赖外部 PATH 和输出重定向；timer 可补跑、日志进 journal，依赖和环境写进 unit。

```bash
# locked.timer：OnCalendar=*-*-* 03:00:00，Persistent=true
sudo systemctl enable --now locked.timer
systemctl list-timers --all
# 预期：列表里能看到 locked.timer 的下次触发时间
journalctl -u locked.service -n 50
# 预期：看到该服务最近 50 条日志
```

列表里找不到 timer，先查有没有 `enable`；journal 里没日志，查 `.service` 的 `ExecStart` 路径对不对。

**Step 4｜加 dry-run 开关，危险动作先彩排**

默认空跑，只打印将要执行的命令；确认后显式关掉开关才真执行。

```bash
cat > safe.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
DRY="${DRY:-yes}"
run() { if [ "$DRY" = "yes" ]; then echo "[dry] $*"; else "$@"; fi; }
target="${1:?用法: $0 <目录>}"
run rm -rf "$target"
EOF
chmod +x safe.sh
./safe.sh ~/lab/app
# 预期：只打印 [dry] rm -rf ...，不真删；DRY=no 才真执行
```

dry-run 也把东西删了，先查 `DRY` 默认值是不是写成了 `no`；`${1:?}` 报参数缺失，说明调用时没传目标目录。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| cron 到点完全没跑 | 相对路径、脚本无执行位、PATH 找不到命令 | 条目里命令改绝对路径；手动跑一遍；`crontab -l` 核对 |
| 两个实例同时在跑 | 没加锁，或锁路径不一致 | 查 `flock -n` 是否在开头；两个实例锁路径是否相同 |
| cron 里找不到日志 | 输出没重定向，或依赖的环境变量没带上 | 条目末尾加 `>> 日志 2>&1`；脚本内显式赋值变量 |
| timer 到点不触发 | 没 enable，或 `.timer` 与 `.service` 名字对不上 | `systemctl list-timers --all`；核对两个文件同名前缀 |
| dry-run 仍然真删了文件 | `DRY` 默认值设反，或 `run` 分支判断写反 | 查 `DRY="${DRY:-yes}"` 和 `if [ "$DRY" = "yes" ]` 分支 |
| 锁文件残留导致新实例起不来 | 手写 PID 文件没校验进程是否还活着 | 用 `kill -0` 校验 PID；优先用 `flock`，退出自动释放 |

## 四、五个坑

1. **cron 里写相对路径**：cron 工作目录不是家目录，`./script.sh`、`logs/app.log` 这类相对路径会落到别处，表现为"手动能跑、定时找不到文件"。定时条目里脚本和日志都写绝对路径。
2. **定时任务不防重入**：上一次备份还没跑完，下一次又启动，两个实例同时写同一目录、删同一批文件，互相踩坏。脚本开头就上 `flock -n`，拿不到锁直接退出。
3. **依赖交互终端的环境变量**：`~/.bashrc` 里设的变量、别名、PATH，cron 基本读不到。脚本需要的变量在文件内显式赋值，或用 systemd 的 `Environment=` 写进 unit。
4. **危险命令不先 dry-run**：`rm -rf`、批量替换、清空目录直接上生产，规则写错没有第二次机会。默认 `DRY=yes` 只打印动作，人工核对过清单再 `DRY=no` 真执行。
5. **手写 PID 锁文件不校验残留**：机器非正常重启后 PID 文件还在，但那个 PID 早已被别的进程占用，新实例被误判为"已在跑"。PID 文件要配 `kill -0` 校验；更稳的是直接用 `flock`，退出自动释放。

## 五、检查清单

```text
[ ] 能说清 cron 与 systemd timer 在最小间隔、依赖、日志、环境变量上的差别
[ ] 会用 flock -n 给脚本加文件锁，手动连跑两次确认第二个直接退出
[ ] 知道 cron 条目要写绝对路径、输出重定向到日志，环境变量要显式带上
[ ] 会写 dry-run 开关，默认只打印动作，确认后再真执行
[ ] 危险动作默认空跑，执行前先人工核对目标目录和参数
[ ] 能用 journalctl 查 timer 对应 service 的日志，知道 Persistent 可补跑
[ ] 知道 PID 文件要配 kill -0 校验，优先用 flock 避免锁残留
[ ] 有练习目录 ~/lab，敢在空跑模式下反复试危险命令
```
