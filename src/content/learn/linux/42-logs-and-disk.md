---
title: 第 42 章 · 日志治理：journald 配额、logrotate 切割与"磁盘被日志打满"排查（手把手）
module: 进阶篇
summary: 先分清 journald 的二进制日志和 /var/log 下的文本日志各归谁管，再一步一步给 journald 设配额、给业务日志写 logrotate 规则并用 -d 演练；最后复现"删了日志 df 却不降"的经典故障，用 lsof +L1 找出被进程占着的已删除文件。
minutes: 100
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker**：journald 与 logrotate 都是系统自带组件，`lsof` 是系统包；本章不装任何运行时。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky / Alma / CentOS 8+） | `sudo dnf install -y lsof logrotate` | 推荐 |
| yum（CentOS 7） | `sudo yum install -y lsof logrotate` | 已 EOL，源要换 vault |
| apt（Ubuntu / Debian） | `sudo apt update && sudo apt install -y lsof logrotate` | 推荐 |
| 预装检查 | `command -v journalctl logrotate lsof` | 三条路径都在就不用装 |

```bash
journalctl --version | head -1; logrotate --version | head -1; lsof -v 2>&1 | head -1
df -h / /var 2>/dev/null | tail -2
# 预期：打印 systemd 版本、logrotate 版本、lsof 版本；并给出根分区与 /var 用量
```

### 四发行版差异

| 项目 | CentOS 7 | Rocky 9 / CentOS 8+ | Ubuntu / Debian |
| --- | --- | --- | --- |
| journald 配置 | `/etc/systemd/journald.conf` | 同左 | 同左 |
| 日志默认存储 | `/run/log/journal`（重启即丢） | `/run/log/journal`（默认 volatile） | `/var/log/journal`（默认持久） |
| 文本日志 | rsyslog 在跑，`/var/log/messages` | rsyslog 在跑，`/var/log/messages` | rsyslog 在跑，`/var/log/syslog` |
| logrotate 主配置 | `/etc/logrotate.conf` + `/etc/logrotate.d/` | 同左 | 同左 |
| logrotate 状态文件 | `/var/lib/logrotate/logrotate.status` | 同左 | `/var/lib/logrotate/status` |
| 定时触发 | `logrotate.timer` 或 `/etc/cron.daily/logrotate` | `logrotate.timer` | `logrotate.timer` + cron.daily |

> **EOL 坑**：CentOS 7 的 journald 默认 `Storage=auto`，但 `/var/log/journal` 不存在时自动退化为 volatile——重启后 `journalctl -b -1` 查不到上一次启动，排障时最容易踩。Ubuntu 20.04 起默认就是 persistent，但也因此更容易撑爆磁盘。另外 CentOS 7 的 logrotate 3.8.6 不支持 `su` 指令的部分写法，且状态文件位置与 Debian 不同，跨发行版复制配置会踩空。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一台 Linux | 能 `sudo` |
| 一个测试服务 | 本章用 `watcher-app`（自建脚本，只用来产日志） |
| 磁盘余量 | ≥ 1G 空闲，便于造"打满"实验 |

```bash
systemctl is-active systemd-journald rsyslog 2>/dev/null
ls -d /var/log/journal 2>/dev/null || echo "无持久化目录（默认 volatile）"
# 预期：两个服务 active；第二行说明当前是否持久化
```

## 一、先弄懂：两套日志系统各管什么

### 谁写、写在哪

| 系统 | 格式 | 位置 | 谁在写 |
| --- | --- | --- | --- |
| journald | 二进制（可结构化查询） | `/run/log/journal` 或 `/var/log/journal` | systemd 统一收 `stdout/stderr`、内核、syslog |
| rsyslog | 文本 | `/var/log/messages`（RHEL）、`/var/log/syslog`（Debian） | 从 journald 或 socket 转发 |
| 应用自己 | 文本 | 自定义，如 `/var/log/watcher/app.log` | 程序自己 `>>` |

结论：**同一件事在 journald 和 rsyslog 里各有一份**，所以磁盘治理要两处都管。

### journald 的三个关键旋钮

| 旋钮 | 含义 | 常见值 |
| --- | --- | --- |
| `Storage=` | `volatile`（内存）/`persistent`（落盘）/`auto` | 生产用 `persistent` |
| `SystemMaxUse=` | journal 目录总量上限 | `500M`～`2G` |
| `RateLimitBurst=` | 单位时间内最多收多少条，超出丢弃 | 默认 10000/30s |

`SystemMaxUse` 不设，等于让 journal 慢慢吃满 `/var`；`RateLimitBurst` 不调，业务刷屏日志会被**静默丢弃**并留一句 `Suppressed N messages`。

### logrotate 的执行模型

```text
logrotate 本身不是常驻进程：由 timer/cron 每天触发一次
它读 /etc/logrotate.conf（含 include /etc/logrotate.d/*）
对每个匹配的日志判断"是否满足轮转条件"（daily/size/…），满足才动手
动手 = 改名 → 可选压缩 → 执行 postrotate（通常是让守护进程重开文件）
```

`copytruncate` 与 `postrotate` 二选一：前者复制后清空（可能丢几行），后者让服务重开文件（不丢但需要服务支持）。

## 二、动手 A：给 journald 设配额并学会查

### 第 1 步：先量一下现状

```bash
journalctl --disk-usage
sudo du -sh /var/log 2>/dev/null
sudo find /var/log -type f -size +50M -printf '%s %p\n' 2>/dev/null | sort -rn | head -5
# 预期：打印 journal 占用；/var/log 总量；列出超过 50M 的大文件（可能为空）
```

**排查顺序永远是"先量再删"**：不量就 `rm` 是运维事故的头号来源。

### 第 2 步：改成持久化 + 限额

```bash
sudo mkdir -p /var/log/journal
sudo sed -i 's/^#\?Storage=.*/Storage=persistent/' /etc/systemd/journald.conf
grep -q '^SystemMaxUse=' /etc/systemd/journald.conf || echo 'SystemMaxUse=500M' | sudo tee -a /etc/systemd/journald.conf
grep -q '^RateLimitBurst=' /etc/systemd/journald.conf || echo 'RateLimitBurst=20000' | sudo tee -a /etc/systemd/journald.conf
sudo systemctl restart systemd-journald
grep -E '^(Storage|SystemMaxUse|RateLimitBurst)' /etc/systemd/journald.conf
# 预期：三行配置都在；重启后 journald active
```

### 第 3 步：验证持久化真的生效

```bash
sudo systemctl restart systemd-journald
journalctl --list-boots | tail -2
ls /var/log/journal/
# 预期：list-boots 至少 1 条（多数环境 2 条：0 与 -1）；目录下出现机器 ID 子目录
```

### 第 4 步：用结构化查询替代 grep

```bash
journalctl -u sshd --since "1 hour ago" -n 5 --no-pager
journalctl -p err -b --no-pager | tail -5
journalctl -u sshd -o json-pretty -n 1 | head -12
journalctl _PID=1 -n 2 --no-pager
# 预期：第一条按服务+时间过滤；第二条只看本次启动的 err 级；第三条输出 JSON 字段（含 _PID、MESSAGE）；
#       第四条按 PID 精确过滤
```

`journalctl` 的价值在**按字段过滤**（`_PID`、`_COMM`、`_SYSTEMD_UNIT`），比 `grep 文本` 精确得多。

### 第 5 步：真空清理（安全地缩小）

```bash
sudo journalctl --vacuum-size=200M
sudo journalctl --disk-usage
# 预期：清理后占用降到 200M 附近或以下
```

不要 `rm -rf /var/log/journal`：那会破坏 journal 结构，`journalctl` 直接报错。

## 三、动手 B：给业务日志写 logrotate 规则并演练

### 第 6 步：造一个持续写日志的"业务"

```bash
sudo mkdir -p /var/log/watcher /opt/watcher
sudo tee /opt/watcher/app.sh >/dev/null <<'EOF'
#!/usr/bin/env bash
while :; do echo "$(date '+%F %T') watcher tick pid=$$"; sleep 2; done
EOF
sudo chmod +x /opt/watcher/app.sh
sudo tee /etc/systemd/system/watcher-app.service >/dev/null <<'EOF'
[Unit]
Description=Watcher log producer
[Service]
ExecStart=/opt/watcher/app.sh
StandardOutput=append:/var/log/watcher/app.log
Restart=always
[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload && sudo systemctl enable --now watcher-app
sleep 5; sudo tail -2 /var/log/watcher/app.log
# 预期：日志里出现两行带时间戳的 watcher tick
```

### 第 7 步：写 logrotate 规则

```bash
sudo tee /etc/logrotate.d/watcher-app >/dev/null <<'EOF'
/var/log/watcher/app.log {
    daily
    rotate 7
    compress
    delaycompress
    missingok
    notifempty
    create 0640 root root
    dateext
    postrotate
        /bin/systemctl try-restart watcher-app.service >/dev/null 2>&1 || true
    endscript
}
EOF
sudo logrotate -d /etc/logrotate.d/watcher-app 2>&1 | tail -12
# 预期：以 debug 模式打印"considering log /var/log/watcher/app.log"与判断结果，
#       "log needs rotating" 或 "log does not need rotating"，此时未真正动手
```

### 第 8 步：强制轮转并验证

```bash
sudo logrotate -f /etc/logrotate.d/watcher-app
ls -l /var/log/watcher/
sudo tail -1 /var/log/watcher/app.log
# 预期：出现 app.log-2026xxxx.gz（或 app.log-2026xxxx），app.log 重新从空开始并有新行
```

`-f` 是无视"是否到点"强制转一次，只用于测试。生产靠 timer：`systemctl list-timers | grep logrotate`。

### 第 9 步：复现"日志刷爆磁盘"

```bash
sudo dd if=/dev/zero of=/var/log/watcher/big.log bs=1M count=300 status=none
df -h /var | tail -1
sudo rm -f /var/log/watcher/big.log
df -h /var | tail -1
# 预期：删前删后 df 基本回到同一水平（此文件没被进程占用，删了就释放）
```

### 第 10 步：复现"删了却不释放"（真正的事故形态）

```bash
sudo dd if=/dev/zero of=/var/log/watcher/held.log bs=1M count=200 status=none
sudo bash -c 'exec 3>>/var/log/watcher/held.log; sleep 300' &
sleep 1; sudo rm -f /var/log/watcher/held.log
df -h /var | tail -1
sudo lsof +L1 2>/dev/null | grep -i held | head -3
# 预期：df 用量没有下降；lsof +L1 列出 deleted 状态的 held.log 及其持有进程
sudo kill %1 2>/dev/null; sleep 1; df -h /var | tail -1
# 预期：进程结束后空间才真正释放
```

这就是"删了 200G 日志，df 一点没变"的真相：**文件被进程持有 fd，inode 未释放**。

## 四、判据表（做完逐条对）

| 判据 | 命令 | 通过标准 |
| --- | --- | --- |
| journal 有配额 | `grep SystemMaxUse /etc/systemd/journald.conf` | 有明确值 |
| 持久化生效 | `ls /var/log/journal/` | 有机器 ID 目录 |
| 跨启动可查 | `journalctl --list-boots` | 至少 2 条（做一次重启后） |
| 按字段查 | `journalctl _PID=1 -n 1` | 有输出 |
| 规则语法 | `logrotate -d /etc/logrotate.d/watcher-app` | 无 error |
| 轮转成功 | `ls /var/log/watcher/` | 有带日期的归档 |
| 能定位占用 | `lsof +L1` | 列出 deleted 文件与进程 |
| 清理有效 | `journalctl --vacuum-size=200M` | `--disk-usage` 下降 |

## 五、五个坑（现象 → 原因 → 处置）

1. **`journalctl -b -1` 报 "No such boot"**
   现象：想看上次启动的日志，提示找不到。
   原因：`Storage` 是 `volatile` 或 `auto` 且无 `/var/log/journal`，日志只在内存。
   处置：`mkdir -p /var/log/journal` + `Storage=persistent` + 重启 journald，之后才能跨启动查。

2. **业务日志没轮转，反而越长越大**
   现象：配了 `/etc/logrotate.d/xxx`，几天后仍是一个大文件。
   原因：路径不匹配（规则写的路径与真实路径不一致）、`notifempty` 遇到空文件跳过、或 timer 没在跑。
   处置：`logrotate -d 规则文件` 看 "considering log …" 是否是真实路径；`systemctl list-timers | grep logrotate` 确认触发；必要时 `logrotate -f` 手动验证。

3. **轮转后服务还在往旧文件写（日志写到 `.1` 里）**
   现象：`app.log` 是空的，新日志全进了 `app.log-2026xxxx`。
   原因：服务用 `>>` 持有旧 inode，没有 `postrotate` 重开文件。
   处置：加 `postrotate` + 服务 `restart/reload`；服务不支持重开就用 `copytruncate`（会丢极少量行）。

4. **`df` 显示满，`du` 却找不到大文件**
   现象：`df -h` 95%，`du -sh /*` 加起来差很多。
   原因：被删除但仍被进程持有的文件（`lsof +L1`），或挂载点被覆盖（有文件被挂载遮住）。
   处置：`lsof +L1` 找进程 → 重启该进程即释放；挂载遮蔽就先 `umount` 再看。

5. **journal 里大量 `Suppressed N messages`**
   现象：排障时发现关键日志"没打出来"。
   原因：`RateLimitBurst`/`RateLimitIntervalSec` 限制触发限流，超出直接丢。
   处置：临时 `RateLimitBurst=0`（关闭限流）复现问题，定位后再调成合理值；长期刷屏应从应用侧降级日志级别。

## 六、本章要点与练习

要点：

- journald 管二进制日志（配额 + 限流），rsyslog 管文本，应用自己还有一份，三处都要治理。
- `Storage=persistent` 才能跨启动查日志，生产必开。
- logrotate 是"被 timer 触发的一次性程序"，改完必须 `-d` 演练。
- `df` 满而 `du` 找不到 → 先 `lsof +L1`。

练习：

1. 把 `rotate 7` 改成 `rotate 30` + `maxsize 50M`，说明两条规则同时存在时谁先触发。
2. 用 `journalctl --since today -o json` 导出，统计每个 unit 的日志条数（`jq` 或 `awk`），找出最吵的服务。
3. 给 `/var/log/messages` 增加一条独立规则（`weekly`、`rotate 4`、`compress`），在 Debian 上改用 `syslog`。
4. 写一份 5 条"日志治理规范"：保留多久、单文件上限、谁能读、审计日志是否允许压缩、误删后如何取证。
