---
title: 第 7 章 · 进程与服务：让程序在后台活下去（手把手）
module: 入门篇
summary: 先看懂进程、PID、父子关系，再动手写一个自己的 systemd 服务，把启停、开机自启、日志、崩溃自愈全部跑通。
minutes: 75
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

## 一、先弄懂：进程、线程、服务

**进程**是正在运行的程序实例，有自己的 PID、内存空间、打开的文件。**服务（daemon）**是长期在后台跑、没有终端交互的进程。

**父子关系很重要**：你敲的 `bash` 是父进程，它启动的 `sleep` 是子进程。父进程被 `SIGKILL` 杀掉时，子进程可能变孤儿，被 PID 1（systemd）接管。

**PID 1 是 systemd**：它是所有服务的祖先，负责启动、守护、收尸。所以"让程序在后台活下去"这件事，现代 Linux 基本都交给 systemd，而不是 `nohup &`。

| 手段 | 能否开机自启 | 崩溃自动拉起 | 适合 |
| --- | --- | --- | --- |
| `nohup cmd &` | 不能 | 不能 | 临时实验 |
| `screen`/`tmux` | 不能 | 不能 | 交互式长任务 |
| cron `@reboot` | 能 | 不能 | 简单一次性 |
| **systemd 服务** | 能 | 能（`Restart=`） | **生产标准** |

## 二、动手 A：先学会看进程

### 第 1 步：看全景与树

```bash
ps aux --sort=-%cpu | head -5
# 预期：CPU 占用最高的 5 个进程
ps -ef --forest | head -20
# 预期：树状结构，能看出父子关系
```

### 第 2 步：实时看

```bash
top -b -n1 | head -15
# 预期：load average、内存、CPU 汇总 + 前几个进程
```

**读懂 load average**：三个数分别是 1/5/15 分钟平均负载。对比**核数**（`nproc`）才有意义：8 核机器 load 8 表示满载，超过就是排队。

### 第 3 步：找端口归属

```bash
ss -ltnp
# 预期：Local Address:Port 与 users:(("nginx",pid=1234,...))
sudo ss -ltnp | grep :80
# 预期：能定位到监听 80 的进程
```

## 三、动手 B：信号的正确用法

```bash
sleep 300 &
# 预期：[1] 23456
kill -TERM %1
# 预期：进程正常退出（收到 SIGTERM，可做清理）
jobs
# 预期：[1]+ Terminated
```

| 信号 | 编号 | 含义 | 用途 |
| --- | --- | --- | --- |
| SIGTERM | 15 | 请求终止 | **默认先发它**，让程序清理 |
| SIGKILL | 9 | 强制杀死 | 卡死不响应时才用 |
| SIGHUP | 1 | 挂起/重载 | 很多服务用它重读配置 |
| SIGINT | 2 | 中断 | 等价 Ctrl+C |

**顺序原则**：先 `TERM`，等 5–10 秒，还在再 `KILL`。直接 `kill -9` 会让程序来不及落盘、留脏锁。

## 四、动手 C：写一个自己的 systemd 服务

### 第 1 步：准备一个会"一直跑"的脚本

```bash
sudo mkdir -p /opt/heartbeat
sudo tee /opt/heartbeat/beat.sh >/dev/null <<'EOF'
#!/bin/bash
while true; do
  echo "$(date '+%F %T') heartbeat"
  sleep 10
done
EOF
sudo chmod 755 /opt/heartbeat/beat.sh
sudo useradd -r -s /sbin/nologin beat 2>/dev/null || true
sudo chown -R beat:beat /opt/heartbeat
```

### 第 2 步：写 unit 文件

```bash
sudo tee /etc/systemd/system/heartbeat.service >/dev/null <<'EOF'
[Unit]
Description=Heartbeat demo service
After=network.target

[Service]
Type=simple
User=beat
Group=beat
ExecStart=/opt/heartbeat/beat.sh
Restart=on-failure
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF
```

字段含义，逐条对应：

| 字段 | 作用 |
| --- | --- |
| `After=network.target` | 网络就绪后再启动（只保证顺序，不保证网络可用） |
| `Type=simple` | 主进程前台运行（最常见） |
| `Restart=on-failure` | 非 0 退出才重启；`always` 则任何退出都重启 |
| `WantedBy=multi-user.target` | `enable` 时挂到多用户运行级，实现开机自启 |

### 第 3 步：加载、启动、验证

```bash
sudo systemctl daemon-reload
sudo systemctl start heartbeat
systemctl status heartbeat --no-pager
# 预期：Active: active (running)，下面有 Main PID
journalctl -u heartbeat -n 5 --no-pager
# 预期：几行 heartbeat 时间戳
```

### 第 4 步：开机自启与自愈

```bash
sudo systemctl enable heartbeat
systemctl is-enabled heartbeat
# 预期：enabled

# 制造崩溃，看是否自动拉起
sudo pkill -f beat.sh
sleep 8
systemctl is-active heartbeat
# 预期：active（on-failure 已拉起）
systemctl show heartbeat -p NRestarts
# 预期：NRestarts=1
```

### 第 5 步：改配置的正确姿势

```bash
sudo systemctl edit --full heartbeat   # 直接改 unit
# 或 systemctl edit heartbeat 写 override（推荐，升级不丢）
sudo systemctl daemon-reload
sudo systemctl restart heartbeat
```

**改完 unit 必须 `daemon-reload`**，否则改动静默不生效 —— 这是新手最常踩的一脚。

## 五、动手 D：四行状态怎么读

```bash
systemctl status nginx --no-pager
```

输出四行要点：

1. `Loaded:` 是否 enabled、unit 文件路径；
2. `Active:` active (running) / failed / inactive；
3. `Main PID:` 主进程号；
4. 末尾最近几行日志（真正的失败原因常在这里）。

失败时按这个顺序：`status` → `journalctl -u xxx -n 50` → `journalctl -u xxx -p err`。

## 六、判据表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `Active: failed` | ExecStart 路径错/权限错 | 看 journal，手动跑 ExecStart |
| 启动即退出 `status=203/EXEC` | 文件不存在或不可执行 | 检查路径与 `chmod +x` |
| `status=200/CHDIR` | `WorkingDirectory` 不存在 | 建目录或删该行 |
| 改了 unit 没变化 | 没 `daemon-reload` | `daemon-reload` + `restart` |
| 开机没起来 | 只 start 没 enable | `systemctl enable` |
| `Address already in use` | 端口被占 | `ss -ltnp \| grep <port>` |

## 七、五个坑

1. **用 `nohup &` 跑生产服务**
   现象：机器重启就没了，崩了没人管。
   怎么避免：一律写 systemd unit。

2. **`ExecStart` 用相对路径**
   现象：启动失败，报找不到命令。
   怎么避免：写绝对路径，必要时设 `WorkingDirectory`。

3. **`Type=simple` 但程序自己 fork 到后台**
   现象：systemd 以为进程退了，反复重启。
   怎么避免：程序前台跑；必须后台的用 `Type=forking` 并配 `PIDFile`。

4. **用 root 跑服务**
   现象：被突破即整机沦陷。
   怎么避免：建系统用户，`User=` 指定，只给必要目录权限。

5. **日志写文件而不是 journal**
   现象：`journalctl` 看不到，还得自己配轮转。
   怎么避免：输出到 stdout/stderr，交给 journald。

## 八、本章要点与练习

**要点**

- 服务交给 systemd，不用 `nohup &` 当生产方案。
- 信号先 TERM 后 KILL，`-9` 是最后手段。
- 一个 unit 五段：Unit / Service / Install 加关键字段。
- 改 unit 必须 `daemon-reload`；开机自启靠 `enable`。
- `status` 四行 + `journalctl -u` 是排障主线。

**练习**

1. 按本章写一个 heartbeat 服务，验证启停、自愈（`NRestarts` 增加）、开机自启。
2. 故意把 `ExecStart` 改成不存在的路径，记录 `203/EXEC` 并修复。
3. 给服务加 `User=` 非 root，验证它无权写 `/root`，但能写自己的目录。
4. 用 `ss -ltnp` 找出本机 22 端口归谁，再用 `systemctl status` 对上 unit 名。
