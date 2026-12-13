---
title: 第 34 章 · systemd 精讲：自己写一个服务并托管起来（手把手，含 timer 替代 cron）
module: 进阶篇
summary: 讲清 unit 的三种类型、依赖与重启策略、日志去哪了，再一步一步写一个真实服务、用 systemd-analyze 校验、用 drop-in 覆盖配置、用 timer 代替 cron 定时，最后排查"手动能跑、服务起不来"的三类原因。
minutes: 95
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker**：本章就是把一个普通脚本交给 systemd 管，所有发行版都自带 systemd（CentOS 7 起）。

### 装法：本章基本不用装包

| 路线 | 命令 | 说明 |
| --- | --- | --- |
| dnf（Rocky/Alma/CentOS 8+） | `sudo dnf install -y systemd` | 一般已自带 |
| yum（CentOS 7） | `sudo yum install -y systemd` | 已自带；systemd 219 |
| apt（Ubuntu/Debian） | `sudo apt install -y systemd` | 已自带；22.04 是 249 |
| 可选工具 | `sudo dnf install -y systemd-analyze` / `apt install -y systemd` | 校验 unit 用 |

### 四发行版差异

| 项目 | CentOS 7 | Rocky 9 / CentOS 8+ | Ubuntu 22.04 | Debian 12 |
| --- | --- | --- | --- | --- |
| systemd 版本 | 219（老，部分指令不支持） | 252 | 249 | 252 |
| unit 目录 | `/usr/lib/systemd/system` | 同左 | `/lib/systemd/system` | `/lib/systemd/system` |
| 自定义 unit | `/etc/systemd/system/` | 同左 | 同左 | 同左 |
| 日志 | journald + rsyslog | 同左 | 只有 journald | 只有 journald |
| 定时 | `systemd-timer` 可用但功能少 | 完整 | 完整 | 完整 |

> **EOL 坑**：CentOS 7 的 systemd 219 不支持 `RestartSec=` 的部分写法组合、也不支持 `ExecStart=` 前置 `-` 之外的一些修饰符；写 unit 时尽量用最基础指令，四家都能跑。Ubuntu 的 unit 在 `/lib` 而不是 `/usr/lib`，写文档时别写死路径。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一个脚本 | 本章用 bash 写 |
| root 权限 | 写 `/etc/systemd/system/` |

```bash
systemctl --version | head -1
# 预期：systemd 219 / 249 / 252 ...
```

## 一、先弄懂：systemd 管的是"单元"

### 三种最常见的 unit

| 后缀 | 管什么 | 例子 |
| --- | --- | --- |
| `.service` | 常驻进程 | nginx、你的脚本 |
| `.timer` | 定时触发 | 每分钟跑一次备份 |
| `.socket` | 按连接激活 | 省内存的按需启动 |

### 一个 service 的骨架

```ini
[Unit]      这个单元是谁、依赖谁、在谁之后启动
[Service]   怎么起、用什么用户、失败怎么办
[Install]    enable 时挂到哪个 target
```

### 三个容易搞错的依赖词

| 词 | 含义 | 用错会怎样 |
| --- | --- | --- |
| `After=` | 只是"顺序在后"，不管对方是否成功 | 以为对方会先成功启动 |
| `Requires=` | 对方失败，我也停 | 依赖过重，一点小错全挂 |
| `Wants=` | 希望对方起来，但失败不影响我 | 通常这才是你想要的 |

## 二、动手 A：写一个真实服务

### 第 1 步：准备脚本

```bash
sudo mkdir -p /opt/watcher/bin
sudo tee /opt/watcher/bin/tick.sh >/dev/null <<'SH'
#!/usr/bin/env bash
set -euo pipefail
LOG=/var/log/watcher-tick.log
echo "$(date '+%F %T') tick pid=$$ user=$(id -un)" >> "$LOG"
# 常驻：每 5 秒打一行，模拟一个后台任务
while true; do
  sleep 5
  echo "$(date '+%F %T') alive" >> "$LOG"
done
SH
sudo chmod 755 /opt/watcher/bin/tick.sh
sudo /opt/watcher/bin/tick.sh & sleep 1; sudo pkill -f tick.sh
sudo tail -2 /var/log/watcher-tick.log
# 预期：两行 tick/alive 时间戳
```

### 第 2 步：写 unit（先写最小可用版）

```bash
sudo tee /etc/systemd/system/watcher-tick.service >/dev/null <<'UNIT'
[Unit]
Description=Watcher tick demo
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=nobody
Group=nogroup
ExecStart=/opt/watcher/bin/tick.sh
Restart=on-failure
RestartSec=3
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
UNIT
sudo systemd-analyze verify /etc/systemd/system/watcher-tick.service
# 预期：无输出（有输出就是有问题，按提示改）
```

| 指令 | 为什么这么写 |
| --- | --- |
| `Type=simple` | 前台进程，最常见 |
| `User=nobody` | 不用 root 跑业务 |
| `Restart=on-failure` | 崩了自动拉起，正常退出不拉 |
| `RestartSec=3` | 避免疯狂重启打满 CPU |
| `WantedBy=multi-user.target` | `enable` 后开机自启 |

> **注意**：`nobody` 在 Debian/Ubuntu 上的组名是 `nogroup`，RHEL 系是 `nobody`。写死组名会在另一家报 `Failed to determine supplementary groups`。要么统一用 `nobody:nobody`（RHEL），要么先 `id nobody` 看组名。

### 第 3 步：启动、看状态、看日志

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now watcher-tick
sleep 6
systemctl status watcher-tick --no-pager | head -8
journalctl -u watcher-tick -n 5 --no-pager
# 预期：Active: active (running)；日志里出现 tick/alive
```

### 第 4 步：造一次崩溃，验证自动拉起

```bash
sudo pkill -f tick.sh
sleep 5
systemctl status watcher-tick --no-pager | grep -E "Active|Main PID"
# 预期：Active: active (running)，Main PID 变了（被 Restart 拉起）
```

## 三、动手 B：用 drop-in 覆盖，不改原文件

### 第 1 步：加环境变量与工作目录

```bash
sudo mkdir -p /etc/systemd/system/watcher-tick.service.d
sudo tee /etc/systemd/system/watcher-tick.service.d/override.conf >/dev/null <<'OVR'
[Service]
Environment=TICK_INTERVAL=5
WorkingDirectory=/opt/watcher
OVR
sudo systemctl daemon-reload && sudo systemctl restart watcher-tick
systemctl show watcher-tick -p Environment -p WorkingDirectory
# 预期：Environment=TICK_INTERVAL=5；WorkingDirectory=/opt/watcher
```

> 为什么用 drop-in：升级软件包会覆盖 `/etc/systemd/system/*.service` 里同名文件，但不会动 `.d/` 目录。**改第三方服务的配置一律用 `systemctl edit <unit>`**。

### 第 2 步：环境变量为什么"手动能跑、服务不行"

```bash
# 反例：脚本里用到 PATH 里的自定义命令
bash -lc 'echo $PATH' | tr ':' '\n' | head -3
systemctl show watcher-tick -p Environment
# 预期：服务里的 Environment 很短 —— 它不读 ~/.bashrc、不读 /etc/profile
```

| 差异 | 交互式 shell | systemd 服务 |
| --- | --- | --- |
| PATH | 来自 profile | 固定 `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin` |
| 环境变量 | 会读 `.bashrc` | 不读，必须写 `Environment=` |
| 工作目录 | 你 cd 的地方 | 默认 `/`，要写 `WorkingDirectory=` |

### 第 3 步：`systemd-analyze` 看启动耗时

```bash
systemd-analyze blame | head -5
systemd-analyze critical-chain watcher-tick.service
# 预期：列出耗时最长的单元与依赖链
```

## 四、动手 C：用 timer 替代 cron

### 第 1 步：写一个一次性任务 + 定时器

```bash
sudo tee /opt/watcher/bin/report.sh >/dev/null <<'SH'
#!/usr/bin/env bash
echo "$(date '+%F %T') report generated" >> /var/log/watcher-report.log
SH
sudo chmod 755 /opt/watcher/bin/report.sh

sudo tee /etc/systemd/system/watcher-report.service >/dev/null <<'UNIT'
[Unit]
Description=Watcher report (oneshot)

[Service]
Type=oneshot
ExecStart=/opt/watcher/bin/report.sh
UNIT

sudo tee /etc/systemd/system/watcher-report.timer >/dev/null <<'UNIT'
[Unit]
Description=Run watcher report every minute

[Timer]
OnCalendar=*:0/1
Persistent=true
Unit=watcher-report.service

[Install]
WantedBy=timers.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable --now watcher-report.timer
systemctl list-timers --all | grep watcher
# 预期：NEXT 在一分钟内，LAST 为空或已有时间
```

### 第 2 步：等一分钟看结果

```bash
sleep 65
sudo tail -2 /var/log/watcher-report.log
systemctl status watcher-report.service --no-pager | head -6
# 预期：日志里出现 report generated；service 状态 inactive (dead) 但成功
```

### 第 3 步：timer 与 cron 怎么选

| 对比 | cron | systemd timer |
| --- | --- | --- |
| 日志 | 要自己重定向 | `journalctl -u xxx` |
| 错过补跑 | 不补 | `Persistent=true` 会补 |
| 依赖其他服务 | 难 | `After=` 直接写 |
| 精度 | 分钟 | 秒级 |
| 建议 | 一次性小任务 | 生产任务优先 timer |

### 第 4 步：清理

```bash
sudo systemctl disable --now watcher-tick watcher-report.timer
sudo rm -rf /etc/systemd/system/watcher-tick.service* /etc/systemd/system/watcher-report.{service,timer} /etc/systemd/system/watcher-tick.service.d
sudo systemctl daemon-reload
systemctl list-units 'watcher*' --all
# 预期：无相关单元
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `status=203/EXEC` | 脚本没执行权限或 shebang 错 | `ls -l`、文件首行 |
| `status=200/CHDIR` | `WorkingDirectory` 不存在 | `systemctl show -p WorkingDirectory` |
| `status=217/USER` | `User=` 不存在 | `id <user>` |
| 启动即 exit 0 后停 | `Type=simple` 但脚本后台化了 | 改成 `Type=forking` 或让脚本前台跑 |
| 改了 unit 不生效 | 没 `daemon-reload` | 每次改完都要 reload |
| 日志里没有输出 | 输出到 stdout 但没配 journal | 加 `StandardOutput=journal` |
| timer 不触发 | `WantedBy` 不是 `timers.target` | `systemctl list-timers` |
| 手动能跑、服务不行 | PATH/环境变量/工作目录不同 | `Environment=`、`WorkingDirectory=` |

## 六、五个坑

1. **脚本里用相对路径**
   现象：服务起在 `/`，找不到文件。
   怎么避免：`WorkingDirectory=` 或全用绝对路径。

2. **拿 root 跑业务**
   现象：一旦被拿下就是整机。
   怎么避免：`User=` 指定低权限用户。

3. **`Restart=always` + 立即退出**
   现象：疯狂重启，日志刷爆。
   怎么避免：`Restart=on-failure` + `RestartSec`。

4. **直接改第三方 unit**
   现象：包升级后配置被覆盖。
   怎么避免：`systemctl edit` 写 drop-in。

5. **以为 cron 和 timer 等价**
   现象：机器关过，任务没补跑。
   怎么避免：timer 加 `Persistent=true`。

## 七、本章要点与练习

**要点**

- service 三段：Unit 依赖、Service 怎么跑、Install 何时启；
- `After` 管顺序，`Requires` 管成败，通常用 `Wants`；
- 改配置用 `systemctl edit` 写 drop-in，不动原 unit；
- 服务不读 profile，环境变量与工作目录必须显式给；
- 生产定时优先 timer，`Persistent=true` 能补跑。

**练习**

1. 写 `watcher-tick.service`，用 `systemd-analyze verify` 过一遍再启动。
2. `pkill` 掉进程，观察 `Restart` 是否拉起，记录间隔。
3. 用 drop-in 覆盖 `User=` 与 `Environment=`，`systemctl show` 验证。
4. 写一个每分钟跑的 timer，等两分钟看日志。
5. 故意把 `ExecStart` 路径写错，读出 `status=203/EXEC` 并修复。
