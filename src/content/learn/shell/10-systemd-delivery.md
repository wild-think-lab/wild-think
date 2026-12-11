---
title: 第 10 章 · systemd 与交付：让脚本被系统接管
module: 进阶篇
summary: 读懂 unit 三段结构，配置用户、重启与资源限制，journalctl 查日志并交付。
minutes: 40
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **Shell**：bash 4.0+（`bash --version`），Linux / macOS / WSL 均可
- **权限**：普通用户即可，涉及系统目录时才用 `sudo`
- **编辑器**：任意文本编辑器，注意保存为 LF 换行
- **前置章节**：[第 1 章](/wild-think/learn/shell/01-what-is-a-script/) 已跑通第一个脚本

> Windows 用户请用 WSL 或 Git Bash，PowerShell 语法不同，本章命令不适用。

## 一、先弄懂它是什么

脚本在自己终端里跑，关掉窗口就停；交付到服务器长期运行，要让系统在开机时拉起、崩溃后自动重启、日志统一收集。systemd 是大多数 Linux 的初始化与服务管理器，用 unit 文件描述一个服务。这一章讲 unit 关键项、启用与启动、日志进 journald、失败重启与退避；脚本错误处理在错误处理那一章。

### unit 文件三段结构

```
[Unit]：描述信息与依赖，如描述、启动顺序
[Service]：运行方式，启动命令、用户、环境、重启策略
[Install]：开机启用对应的挂载点，如 WantedBy
```

一个服务一个 unit 文件，放系统目录或用户目录；改动后要让 systemd 重新加载配置。

### `[Service]` 关键项

```
ExecStart：启动命令与参数，绝对路径
Restart：退出后是否自动重启（always、on-failure）
User：以哪个用户身份运行，不用 root 尽量降权
Environment：传入环境变量，多行用 EnvironmentFile
WorkingDirectory：工作目录
ExecStop：停止命令，缺省按信号停止
```

启动命令必须用绝对路径；环境变量不继承登录终端，需要在 unit 里显式声明。

### daemon-reload 与 enable --now

改了 unit 文件先 `systemctl daemon-reload` 让 systemd 重新读取；`enable` 设置开机自启，`--now` 同时立即启动。只启动不 enable，重启后不会拉起；只 enable 不 reload，改的配置不生效。

### 日志进 journald

服务标准输出与错误默认进入 journald，用 `journalctl -u 服务名` 查看。脚本里输出到 stdout/stderr 即可被收集；需要结构化字段可在输出里带级别前缀。日志留存策略由 journald 配置控制。

### 失败自动重启与退避

`Restart=on-failure` 仅非零退出时重启；`RestartSec` 设置重启前等待秒数，避免崩溃后疯狂重启。`StartLimitBurst` 与 `StartLimitIntervalSec` 限制一段时间内重启次数，超过则停止。反复崩溃的服务要先修根因，不能靠无限重启硬撑。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| unit | 描述服务、挂载等单元的配置文件 |
| ExecStart | 服务启动命令，绝对路径 |
| Restart | 退出后自动重启策略 |
| User | 服务运行身份，建议降权 |
| daemon-reload | 让 systemd 重新读取 unit 配置 |
| enable | 设置开机自启 |
| journald | systemd 日志收集与查询组件 |
| 重启退避 | 崩溃后等待再重启，限制重启次数 |

合格交付与凑出来的，差别在启动命令绝对路径、身份降权、环境显式声明、重启有退避、日志可查：

- 合格：unit 三段齐全，ExecStart 绝对路径，User 降权，Environment 显式，Restart 配 Sec 与次数限制，journalctl 可查。
- 不合格：启动命令相对路径，服务跑 root，环境靠登录终端，崩溃无限重启，日志找不到。

**底线：unit 分 Unit/Service/Install 三段；ExecStart 用绝对路径；非必要不跑 root；环境变量显式声明；改完 daemon-reload；重启配退避与次数上限。**

## 二、动手：写出一个可被接管的服务

1. 编写 unit 文件：

```ini
[Unit]
Description=Demo long-running service
After=network.target

[Service]
Type=simple
User=ops
WorkingDirectory=/opt/demo
ExecStart=/usr/bin/python3 /opt/demo/app.py
Environment=APP_ENV=prod
Restart=on-failure
RestartSec=5
StartLimitBurst=3
StartLimitIntervalSec=60

[Install]
WantedBy=multi-user.target
```

启动命令用绝对路径；User 降权运行；RestartSec 给 5 秒退避，60 秒内最多重启 3 次。

2. 重载配置并启用启动：

```bash
systemctl daemon-reload
systemctl enable --now demo.service
# 预期：重新读取配置，设置开机自启并立即启动服务
```

改 unit 后必须先 daemon-reload；enable --now 一步完成自启与启动。

3. 查看状态：

```bash
systemctl status demo.service
# 预期：显示运行状态、最近日志与主进程 PID；失败会列出退出码
```

状态为 failed 时看退出码与日志，判断是启动报错还是运行中崩溃。

4. 查看服务日志：

```bash
journalctl -u demo.service --since today
journalctl -u demo.service -p err
# 预期：按时间与级别过滤服务日志；脚本 stdout/stderr 都在这里
```

服务输出不另找文件，默认进 journald；按时间与级别缩小范围。

5. 验证重启策略：

```bash
systemctl restart demo.service
# 预期：手动重启正常；故意让进程非零退出，观察是否按 on-failure 与退避重启
```

反复崩溃达到次数上限后服务停止，这时要回头修根因，而不是继续调大重启次数。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 服务起不来报命令找不到 | ExecStart 用了相对路径 | 改成解释器与脚本的绝对路径 |
| 服务缺环境变量 | 环境未在 unit 声明，不继承登录终端 | 在 Environment 或 EnvironmentFile 补变量 |
| 重启后服务未拉起 | 只启动没 enable | enable 设置开机自启 |
| 改了配置不生效 | 未 daemon-reload | 改 unit 后执行 daemon-reload |
| 崩溃后疯狂重启 | 没配重启退避与次数限制 | 加 RestartSec 与 StartLimit 限制 |
| 日志在 journald 查不到 | 输出未走 stdout/stderr | 核对服务输出方向，不要写私有文件 |
| 服务以 root 运行风险高 | 未配 User 降权 | 按最小权限设 User，必要时配目录授权 |
| 反复崩溃被自动重启掩盖 | 靠重启硬撑未修根因 | 看退出码与日志，先修程序问题 |

## 四、五个坑

1. **ExecStart 写相对路径**
   现象：服务启动报命令找不到。
   原因：systemd 环境不继承登录终端的 PATH。
   怎么避免：启动命令与脚本都写绝对路径。

2. **环境变量靠终端会话继承**
   现象：手动跑正常，systemd 启动缺变量。
   原因：服务环境独立，不读登录 shell 配置。
   怎么避免：在 unit 的 Environment 或 EnvironmentFile 显式声明。

3. **改完 unit 不重载**
   现象：配置改了行为没变。
   原因：systemd 仍用旧配置。
   怎么避免：每次改 unit 后执行 daemon-reload。

4. **崩溃无限重启不配退避**
   现象：服务崩溃后高速反复拉起，加重负载。
   原因：缺 RestartSec 与重启次数限制。
   怎么避免：配 on-failure、RestartSec 与 StartLimit，超限停止。

5. **服务长期跑 root**
   现象：进程权限过大，被利用后影响面广。
   原因：unit 未设 User。
   怎么避免：按最小权限设普通 User，仅给所需目录与端口授权。

## 五、检查清单

```
[ ] 认得 unit 的 Unit、Service、Install 三段职责
[ ] 会写 ExecStart 并用绝对路径
[ ] 知道用 User 降权运行，不默认 root
[ ] 会用 Environment 或 EnvironmentFile 传变量
[ ] 理解 daemon-reload 与 enable --now 的区别
[ ] 会用 systemctl status 查看状态与退出码
[ ] 会用 journalctl -u、--since、-p err 查服务日志
[ ] 理解 Restart=on-failure 与 always 的差别
[ ] 会配 RestartSec 退避与 StartLimit 重启次数上限
[ ] 有练习目录，敢写一个 unit 并验证自启、重启与日志收集
```
