---
title: 第 10 章 · systemd 与交付：让脚本被系统接管（手把手）
module: 进阶篇
summary: 从"脚本手动跑没问题，一开机就没人管"讲起，逐段写 unit 三段结构、配 User/重启/资源限制/环境变量，用 journalctl 查日志，再做成可交付的安装与卸载流程。
minutes: 105
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`（systemd 219，**没有 `MemoryMax`、`systemctl edit` 行为也不同**，需用 `MemoryLimit`），CentOS 8+/Rocky 9 用 `dnf`，Ubuntu 22.04 用 `apt`；日志在 CentOS 7 上还要看 `/var/log/messages`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

- Rocky 9 / Ubuntu 22.04（CentOS 7 会标注差异）
- 一个可执行脚本（本章自建）
- root 权限

```bash
mkdir -p ~/sh-lab/systemd && cd ~/sh-lab/systemd
systemctl --version | head -1
# 预期：systemd 252（Rocky 9）或 249（Ubuntu 22.04）；CentOS 7 为 219
```

## 一、先弄懂：unit 三段结构与四类常用单元

```ini
[Unit]      # 元信息与依赖：描述、先后顺序、依赖关系
[Service]   # 怎么跑：命令、用户、重启策略、资源限制
[Install]   # 怎么开机启动：WantedBy=multi-user.target
```

| 单元类型 | 后缀 | 用途 |
| --- | --- | --- |
| service | `.service` | 长驻进程或一次性任务 |
| timer | `.timer` | 定时触发（替代 cron） |
| socket | `.socket` | 按需启动 |
| target | `.target` | 启动阶段分组 |

### Type= 的四种取值（决定 systemd 怎么判断"起来了"）

| Type | 判定"启动完成"的依据 | 适用 |
| --- | --- | --- |
| `simple`（默认） | 进程一 fork 出来就算 | 前台常驻进程 |
| `forking` | 父进程退出、子进程留下 | 老式守护进程 |
| `oneshot` | 进程退出且退出码 0 | 一次性任务 |
| `notify` | 进程调用 `sd_notify` | 需要精确就绪信号 |

**Type 选错的最典型现象**：一次性任务写成 `simple`，跑完显示 `inactive (dead)` 且被反复拉起。

### 依赖关系三个关键词

| 键 | 含义 |
| --- | --- |
| `After=` | 顺序：在谁之后启动（不管成败） |
| `Requires=` | 强依赖：对方失败则自己不启动 |
| `Wants=` | 弱依赖：对方失败自己照常启动 |

**`After` 只管顺序、不管成败**，要"必须成功"得配 `Requires`。

## 二、动手 A：把脚本变成服务

### 第 1 步：写一个常驻脚本

```bash
cat > heartbeat.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
INTERVAL=${INTERVAL:-10}
trap 'echo "$(date +%T) 收到终止信号，退出"; exit 0' TERM INT
echo "$(date +%T) 启动 pid=$$ interval=${INTERVAL}s"
while true; do
  echo "$(date +%T) heartbeat"
  sleep "$INTERVAL"
done
EOF

chmod +x heartbeat.sh
./heartbeat.sh &
sleep 2
kill %1
# 预期：打印启动与一次 heartbeat，然后收到终止信号退出
```

### 第 2 步：写用户级 unit

```bash
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/heartbeat.service <<EOF
[Unit]
Description=Heartbeat demo service
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$HOME/sh-lab/systemd
Environment=INTERVAL=5
ExecStart=$HOME/sh-lab/systemd/heartbeat.sh
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user start heartbeat.service
systemctl --user status heartbeat.service --no-pager | head -6
# 预期：Active: active (running)
```

```bash
loginctl enable-linger "$USER"
# 预期：登出后服务仍在运行
```

### 第 3 步：看输出与重启行为

```bash
journalctl --user -u heartbeat.service -n 10 --no-pager
# 预期：看到启动与 heartbeat 行

pkill -f heartbeat.sh
sleep 5
systemctl --user status heartbeat.service --no-pager | head -5
# 预期：因 Restart=on-failure 已被自动拉起（新 PID）
```

### 第 4 步：系统级安装（生产形态）

```bash
sudo install -m 0755 heartbeat.sh /usr/local/bin/heartbeat.sh

sudo tee /etc/systemd/system/heartbeat.service >/dev/null <<'EOF'
[Unit]
Description=Heartbeat demo service
After=network-online.target

[Service]
Type=simple
User=nobody
WorkingDirectory=/var/lib/heartbeat
Environment=INTERVAL=10
ExecStart=/usr/local/bin/heartbeat.sh
Restart=on-failure
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF

sudo mkdir -p /var/lib/heartbeat
sudo chown nobody /var/lib/heartbeat
sudo systemctl daemon-reload
sudo systemctl enable --now heartbeat.service
systemctl is-enabled heartbeat.service; systemctl is-active heartbeat.service
# 预期：enabled 与 active
```

**组名差异**：Ubuntu 常是 `nogroup`，Rocky 是 `nobody`。`id nobody` 确认，写错会报 `Failed at step GROUP spawning`。

## 三、动手 B：资源限制与安全加固

### 第 1 步：限制 CPU、内存、任务数

```bash
sudo systemctl edit heartbeat.service --force <<'EOF'
[Service]
CPUQuota=20%
MemoryMax=64M
TasksMax=32
IOSchedulingClass=best-effort
IOSchedulingPriority=7
EOF

sudo systemctl daemon-reload
sudo systemctl restart heartbeat.service
systemctl show heartbeat.service -p CPUQuotaPerSecUSec -p MemoryMax -p TasksMax
# 预期：CPUQuotaPerSecUSec=200ms、MemoryMax=67108864、TasksMax=32
```

| 键 | 作用 | systemd 版本要求 |
| --- | --- | --- |
| `CPUQuota` | CPU 上限 | 213+ |
| `MemoryMax` | 内存硬上限（超了 OOM） | 231+ |
| `MemoryHigh` | 内存软上限（限速） | 231+ |
| `TasksMax` | 进程/线程数上限 | 227+ |

**CentOS 7（systemd 219）没有 `MemoryMax`**，要用 `MemoryLimit=`（cgroup v1 写法）。

### 第 2 步：只读文件系统与私有临时目录

```bash
sudo systemctl edit heartbeat.service --force <<'EOF'
[Service]
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
NoNewPrivileges=true
ReadWritePaths=/var/lib/heartbeat
EOF

sudo systemctl daemon-reload && sudo systemctl restart heartbeat.service
systemctl show heartbeat.service -p ProtectSystem -p PrivateTmp -p NoNewPrivileges
# 预期：strict / yes / yes
```

**`ProtectSystem=strict` 会让 `/usr`、`/boot`、`/etc` 只读**，要写的地方必须显式 `ReadWritePaths=`。

### 第 3 步：验证限制真的生效

```bash
sudo systemctl edit heartbeat.service --force <<'EOF'
[Service]
MemoryMax=8M
EOF
sudo systemctl daemon-reload && sudo systemctl restart heartbeat.service
sleep 3
systemctl show heartbeat.service -p Result -p NRestarts
# 预期：Result=oom-kill 或反复重启

sudo systemctl revert heartbeat.service
sudo systemctl daemon-reload && sudo systemctl restart heartbeat.service
```

**`systemctl revert` 清掉所有 override**，回到 unit 文件原始状态。

## 四、动手 C：日志、交付与卸载

### 第 1 步：journalctl 四个必会用法

```bash
journalctl -u heartbeat.service -n 20 --no-pager
journalctl -u heartbeat.service --since "10 min ago" --no-pager
journalctl -u heartbeat.service -p err --no-pager
journalctl -u heartbeat.service -o json-pretty | head -20
# 预期：四种都能出结果
```

| 选项 | 作用 |
| --- | --- |
| `-f` | 实时跟随 |
| `-b` | 本次开机 |
| `--disk-usage` | 日志占用 |
| `--vacuum-time=7d` | 清理旧日志 |

### 第 2 步：日志持久化（重启不丢）

```bash
sudo mkdir -p /var/log/journal
sudo systemctl restart systemd-journald
journalctl --disk-usage
# 预期：日志目录在 /var/log/journal

sudo mkdir -p /etc/systemd/journald.conf.d
sudo tee /etc/systemd/journald.conf.d/size.conf >/dev/null <<'EOF'
[Journal]
SystemMaxUse=1G
SystemMaxFileSize=50M
MaxRetentionSec=30day
EOF
sudo systemctl restart systemd-journald
```

### 第 3 步：打包成可交付的安装脚本

```bash
cat > install.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
[[ $EUID -eq 0 ]] || { echo "需要 root"; exit 1; }

install -m 0755 heartbeat.sh /usr/local/bin/heartbeat.sh
install -m 0644 heartbeat.service /etc/systemd/system/heartbeat.service
install -d -o nobody -g nobody /var/lib/heartbeat 2>/dev/null || \
  install -d -o nobody -g nogroup /var/lib/heartbeat

systemctl daemon-reload
systemctl enable --now heartbeat.service
systemctl is-active --quiet heartbeat.service && echo "安装完成，服务已启动"
EOF

cat > uninstall.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
[[ $EUID -eq 0 ]] || { echo "需要 root"; exit 1; }
systemctl disable --now heartbeat.service 2>/dev/null || true
rm -f /etc/systemd/system/heartbeat.service /usr/local/bin/heartbeat.sh
systemctl daemon-reload
systemctl reset-failed heartbeat.service 2>/dev/null || true
echo "已卸载"
EOF

chmod +x install.sh uninstall.sh
sudo cp heartbeat.service /etc/systemd/system/ 2>/dev/null || true
sudo ./uninstall.sh && sudo ./install.sh
# 预期：已卸载 / 安装完成
```

**交付三件套**：脚本、unit 文件、install/uninstall，少一个都不算可交付。

### 第 4 步：升级与回滚

```bash
sudo cp /usr/local/bin/heartbeat.sh /usr/local/bin/heartbeat.sh.bak
sudo install -m 0755 heartbeat.sh /usr/local/bin/heartbeat.sh
sudo systemctl restart heartbeat.service
# 出问题时：把 .bak 换回来并 restart
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `inactive (dead)` 反复重启 | Type 选错 | 一次性任务改 `oneshot` |
| `Failed at step USER/GROUP` | 用户/组不存在 | `id <user>` |
| `status=203/EXEC` | 文件不存在/不可执行/无 shebang | `ls -l`、首行 |
| 服务读不到环境变量 | 没写 `Environment=` | `systemctl show -p Environment` |
| 写文件报只读 | `ProtectSystem=strict` | 加 `ReadWritePaths` |
| 内存限制无效 | systemd 版本低 | `systemctl --version` |
| 重启后日志没了 | journal 未持久化 | 建 `/var/log/journal` |
| 登出后用户服务停 | 未 enable-linger | `loginctl enable-linger` |

## 六、五个坑

1. **`Type=simple` 配一次性脚本**
   怎么避免：一次性任务用 `oneshot`。

2. **`After=` 当依赖成功**
   怎么避免：`After=` + `Requires=`/`Wants=` 一起写。

3. **unit 里用相对路径**
   怎么避免：ExecStart 全绝对路径，必要时设 `WorkingDirectory`。

4. **不写 `Restart=`**
   怎么避免：`Restart=on-failure` + `RestartSec=`。

5. **改 unit 不 `daemon-reload`**
   怎么避免：任何 unit 变更后 reload。

## 七、本章要点与练习

**要点**

- unit 三段：元信息、怎么跑、开机启动；
- `Type` 决定"启动完成"的判定，一次性任务用 `oneshot`；
- `After` 管顺序，`Requires`/`Wants` 管依赖强度；
- CPUQuota / MemoryMax / ProtectSystem 把脚本管住；
- 交付三件套、日志持久化、升级回滚有备份。

**练习**

1. 把 `heartbeat.sh` 装成用户级服务，验证杀进程后自动拉起。
2. 把 `MemoryMax` 调到 8M，观察 OOM 与重启计数。
3. 打开 `ProtectSystem=strict`，验证写 `/etc` 失败、写 `ReadWritePaths` 成功。
4. 让 journal 持久化，重启后仍能查到昨天的日志。
5. 用 `install.sh` / `uninstall.sh` 完整走一遍，记录耗时。
