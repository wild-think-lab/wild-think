---
title: 第 11 章 · 定时任务与开机自启：cron 与 systemd timer（手把手）
module: 熟练篇
summary: 从写第一条 crontab 开始，一步一步验证它真的跑了；再改成 systemd timer，最后把服务设成开机自启。
minutes: 65
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **系统**：Rocky Linux 9 / Ubuntu 22.04 及以上，能 `sudo`
- **网络**：能访问软件源（内网源也行）
- **前置章节**：第 2 章（弄一台能随便折腾的机器）、第 6 章（软件包管理）

**两条路线，任选一条**：

- **路线 A（推荐，本章按这条写）**：裸机或虚拟机，用 `dnf`/`apt` 直接装服务，`systemctl` 管理。
- **路线 B（用容器练）**：先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker，用 `docker run` 起同样的服务。**注意：容器里没有 systemd**，凡是 `systemctl` 的步骤要改成 `docker run`/`docker restart`，本章会逐处标注。

> 不会 Docker 不影响学习：路线 A 是主线，路线 B 只是给已有 Docker 的人省事。

## 一、先弄懂：定时任务到底靠什么在跑

**一句话**：cron 是系统里的一台闹钟，到点就替你敲一条命令。它不关心你上不上班，也不补跑关机期间错过的任务。

**五个字段，记住顺序**（分 时 日 月 周）：

```text
* * * * * 命令
│ │ │ │ │
│ │ │ │ └─ 星期 0-7（0 和 7 都是周日）
│ │ │ └─── 月 1-12
│ │ └───── 日 1-31
│ └─────── 时 0-23
└───────── 分 0-59
```

**四个必须先分清的概念**：

| 概念 | 说明 | 常见误解 |
| --- | --- | --- |
| cron 与 crontab | cron 是守护进程，crontab 是你的任务表 | 以为 `crontab -e` 编辑的是系统文件（其实在 `/var/spool/cron/`） |
| 用户 crontab 与 `/etc/cron.d` | 前者属于某用户，后者可指定用户且格式多一列 | 两处都写同一条，任务跑两遍 |
| cron 与 timer | timer 由 systemd 管，有日志、能补跑 | 以为 timer 更"高级"但难用，其实排查更容易 |
| 开机自启 | `systemctl enable` 建符号链接，不等于现在启动 | 以为 enable 就等于 start |

**最容易踩的一条**：cron 执行时的环境极简——没有你 `.bashrc` 里的 PATH、没有代理、工作目录是家目录。所以脚本里**一律写绝对路径**。

## 二、动手 A：写第一条 crontab 并验证它真的跑

### 第 1 步：先手动跑通要定时的命令

```bash
echo "test $(date)" >> /tmp/cron-demo.log
cat /tmp/cron-demo.log
# 预期：能看到一行带时间的内容
```

手动都跑不通的命令，放进 cron 只会静默失败。**先手动，再定时**。

### 第 2 步：写 crontab

```bash
crontab -e
# 加入一行（每分钟执行，方便验证）：
* * * * * /usr/bin/echo "run $(date)" >> /tmp/cron-demo.log 2>&1
```

保存退出后确认：

```bash
crontab -l
# 预期：打印出刚才那行
```

### 第 3 步：等两分钟，看结果与日志

```bash
sleep 70; tail -3 /tmp/cron-demo.log
# 预期：出现两行 "run ..."
journalctl -u crond -n 20 --no-pager | tail -5
# 预期：能看到会话打开/关闭记录（CentOS 服务名是 crond，Ubuntu 是 cron）
```

**只看文件有没有新行，不看日志**，是新手排查失败的原因：日志会告诉你"命令没找到"还是"权限被拒"。

### 第 4 步：把命令写进脚本（更可控）

```bash
mkdir -p /opt/scripts
cat > /opt/scripts/clean-tmp.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
LOG=/var/log/clean-tmp.log
echo "$(date '+%F %T') start" >> "$LOG"
find /tmp -maxdepth 1 -name 'demo-*' -mtime +1 -delete
echo "$(date '+%F %T') done" >> "$LOG"
EOF
chmod 755 /opt/scripts/clean-tmp.sh
/opt/scripts/clean-tmp.sh && tail -2 /var/log/clean-tmp.log
# 预期：start / done 两行
```

crontab 里只留一行调用脚本，逻辑全在脚本里：好读、好测、好改。

### 第 5 步：换成正式时间并加防重叠

```bash
crontab -e
# 改成每天 02:30，并用 flock 防止上一次没跑完又起一次
30 2 * * * /usr/bin/flock -n /var/lock/clean-tmp.lock /opt/scripts/clean-tmp.sh
```

`flock -n`：拿不到锁就立刻退出。备份、同步这类任务跑超过预期时，没有它就会层层堆叠，最后把机器压死。

### 第 6 步：验证"环境差异"这个坑

```bash
crontab -e
# 临时加一条，记录 cron 看到的环境
* * * * * /usr/bin/env > /tmp/cron-env.txt 2>&1
# 等一分钟后
grep -E '^(PATH|HOME|SHELL)=' /tmp/cron-env.txt
# 预期：PATH 很短（通常只有 /usr/bin:/bin），HOME 是你的家目录
```

看到这个短 PATH，就明白为什么脚本里 `docker`、`kubectl`、`node` 常常"命令找不到"——它们装在 `/usr/local/bin` 或 `/opt` 下。

## 三、动手 B：改用 systemd timer（推荐给重要任务）

### 第 1 步：写 service（只定义"做什么"）

```bash
cat > /etc/systemd/system/clean-tmp.service <<'EOF'
[Unit]
Description=clean /tmp demo files

[Service]
Type=oneshot
ExecStart=/opt/scripts/clean-tmp.sh
EOF
```

### 第 2 步：写 timer（只定义"什么时候做"）

```bash
cat > /etc/systemd/system/clean-tmp.timer <<'EOF'
[Unit]
Description=run clean-tmp daily 02:30

[Timer]
OnCalendar=*-*-* 02:30:00
Persistent=true
RandomizedDelaySec=300

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now clean-tmp.timer
systemctl list-timers clean-tmp.timer --no-pager
# 预期：NEXT 显示下一次触发时间
```

三个参数为什么重要：`Persistent=true` 关机错过会补跑；`RandomizedDelaySec=300` 把 300 秒内的抖动打散，避免几十台机器同一秒打爆后端；`OnCalendar` 写错时 `systemd-analyze calendar` 能验证：

```bash
systemd-analyze calendar '*-*-* 02:30:00'
# 预期：Normalized form: *-*-* 02:30:00
```

### 第 3 步：立刻手动触发一次验证

```bash
systemctl start clean-tmp.service
journalctl -u clean-tmp -n 10 --no-pager
# 预期：能看到脚本输出；失败时这里直接给退出码与 stderr
```

这就是 timer 比 cron 省事的地方：**每次执行都有日志和状态**，`systemctl status clean-tmp.service` 能看到上次结果。

## 四、动手 C：开机自启

```bash
systemctl enable nginx
systemctl is-enabled nginx
# 预期：enabled
systemctl list-unit-files --state=enabled | head
# 预期：列出所有开机会自动拉起的单元
```

三条命令的关系要分清：

- `enable`：只建符号链接，开机会起，**现在不起**。
- `start`：只现在起，重启后不一定起。
- `enable --now`：两件事一起做，日常最常用。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| cron 到点没跑 | 服务没起 / 时间字段写错 / 用户无权限 | `systemctl status crond`、`crontab -l`、`journalctl -u crond` |
| 手动能跑，cron 报 command not found | PATH 太短 | 脚本里写绝对路径，或在 crontab 顶部 `PATH=/usr/local/bin:/usr/bin:/bin` |
| 输出丢失 | 没重定向，cron 把输出发邮件而邮件没配 | 命令末尾加 `>> 日志 2>&1` |
| 任务重复执行两遍 | 同时写在用户 crontab 与 `/etc/cron.d` | 两处都 `grep` 一遍 |
| 时间字段里 `%` 无效 | cron 里 `%` 是换行符，必须转义 | 写成 `\%`，或把 date 格式化放进脚本 |
| timer 不触发 | timer 没 enable / OnCalendar 写错 | `systemctl list-timers`、`systemd-analyze calendar` |
| 关机期间任务丢失 | 用 cron，没有补跑机制 | 改用 timer + `Persistent=true` |
| 服务重启后没起 | 只 `start` 没 `enable` | `systemctl is-enabled` |

## 六、五个坑

1. **在 crontab 里写相对路径**
   现象：手动跑好好的，定时就失败。
   原因：cron 的 PATH 与工作目录都和你终端不同。
   怎么避免：命令、脚本、日志一律绝对路径。

2. **不重定向输出**
   现象：任务失败但完全没有痕迹。
   原因：输出被 cron 当邮件处理，没配 MTA 就丢掉。
   怎么避免：`>> /var/log/xxx.log 2>&1`。

3. **长任务不加锁**
   现象：备份越跑越多，磁盘与 IO 被打满。
   原因：上一轮没结束下一轮又开始。
   怎么避免：`flock -n` 或 timer 的 `Type=oneshot` + 状态判断。

4. **以为 `enable` 就是启动**
   现象：配好了服务，当前仍然访问不了。
   怎么避免：`enable --now` 一起用，或 `start` 后再 `enable`。

5. **时间写成 `*/5` 却想表达"每小时第 5 分钟"**
   现象：每 5 分钟跑一次，负载翻倍。
   原因：`*/5` 是"每 5 个单位"，不是"第 5 个"。
   怎么避免：需要"每小时 05 分"就写 `5 * * * *`。

## 七、本章要点与练习

**要点**

- 五个字段顺序：分 时 日 月 周；cron 不补跑、不保证完成。
- 先手动跑通，再写进 crontab，再验证日志。
- cron 环境极简，脚本里全用绝对路径并重定向输出。
- 重要任务用 timer：有日志、可补跑、可打散。
- `enable` 管开机，`start` 管现在，`enable --now` 一起做。

**练习**

1. 写一个每 2 分钟把 `date` 追加到 `/tmp/t.log` 的 crontab，跑 10 分钟后统计行数是否符合预期。
2. 把同一条任务改成 timer，用 `systemctl list-timers` 与 `journalctl -u` 各取一条证据。
3. 故意在 crontab 里写 `date +%F`，观察失败，再改成脚本内格式化，说明 `%` 为什么要转义。
