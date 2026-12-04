---
title: systemd 速查
summary: unit 结构、常用命令、Type 取舍、timer 与 override、日志排错，附改了不生效五个坑。
group: Linux 系统
order: 1
tags: [Linux, systemd]
---

### unit 结构与基础命令

一个 service unit 分三段：`[Unit]` 写描述与依赖顺序，`[Service]` 写启动方式、命令、重启策略与运行身份，`[Install]` 写被哪个 target 拉起。装包、手写服务或排错时先把这三段对齐，绝大多数配置问题都出在这三段的字段错位上。

```ini
[Unit]
Description=My App
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/local/bin/app --port 8080
Restart=always
RestartSec=5
User=app
Environment=ENV=prod
WorkingDirectory=/opt/app

[Install]
WantedBy=multi-user.target
```

```bash
systemctl daemon-reload                      # 新建或改完 unit 后必须重载
systemctl enable --now app                   # 开机自启并立即启动
systemctl status app                        # 看当前状态、最近日志与主进程
systemctl restart app                        # 重启
systemctl stop app                           # 停止
systemctl disable app                       # 取消开机自启
systemctl list-units --type=service --state=running   # 正在运行的服务
systemctl list-unit-files --state=enabled   # 已设置自启的 unit
systemctl cat app                           # 查看最终合并后的 unit 文件
systemctl show app -p Restart -p ExecStart  # 只读地取某个字段的生效值
journalctl -u app -n 100 --no-pager         # 该服务最近 100 条日志
journalctl -u app -f                        # 跟随日志，等价 tail -f
```

### Type 的取舍

| Type | 启动判定方式 | 适用场景 |
| --- | --- | --- |
| `simple` | `ExecStart` 拉起即算启动完成 | 最常用，前台常驻进程 |
| `notify` | 进程调用 `sd_notify` 才算就绪 | 应用主动上报就绪，最准确 |
| `forking` | 启动后后台守护，靠 pid 文件跟踪 | 老式传统守护进程 |
| `oneshot` | 跑一次结束，不长期驻留 | 初始化、一次性脚本 |

`simple` 下 systemd 不等待端口监听或初始化完成；`notify` 适合能主动发就绪信号的程序；`forking` 要求进程自己 fork 并写 pid 文件，脚本自己后台化时容易和它打架。"服务起来了但 `systemctl start` 卡住"多半是 Type 选错：把前台程序配成 `forking`，systemd 一直在等它退出留 pid。

### 常用组合

```bash
# ① 新装一个服务：写 unit → 重载 → 使能启动 → 看状态
systemctl daemon-reload
systemctl enable --now myapp
systemctl status myapp -l --no-pager
journalctl -u myapp --since "2 min ago" --no-pager

# ② 服务反复崩：先数重启次数，再看退出原因与最后日志
systemctl show app -p NRestarts             # 累计重启次数，大于 0 说明崩过
journalctl -u app -n 200 --no-pager | grep -iE "failed|exit|killed|oom"
systemctl status app -l --no-pager

# ③ 用 timer 替代 cron：写 .timer 和 .service 两个文件后使能 timer
systemctl enable --now backup.timer
systemctl list-timers --all                 # 下次触发时间与上次执行结果
journalctl -u backup.service -n 50

# ④ 不改原 unit，用 override 追加或覆盖字段
systemctl edit app                           # 生成 app.service.d/override.conf
systemctl daemon-reload && systemctl restart app
systemctl cat app                            # 核对合并后的最终值

# ⑤ 排查依赖没起来：看依赖顺序与 Wants/After 是否配齐
systemctl list-dependencies app
systemctl show app -p After -p Wants
systemctl status network-online.target
```

### 输出怎么读

`systemctl status` 输出里最该先看 `Active` 一行：`active (running)` 是正常常驻；`activating` 还在启动；`failed (Result: exit-code)` 是进程退出码非零；`failed (Result: signal)` 是被信号杀掉；`dead` 是 oneshot 正常跑完或服务未启动。`Main PID` 给主进程号，配合 `journalctl -u app` 看退出前最后几行。

- `NRestarts` 持续增加说明进程在反复退出又被 `Restart=always` 拉起，不要只看当前 PID 是新的就以为正常。
- `Loaded: loaded (/etc/...; enabled; preset: ...)` 中 `enabled` 是自启状态；`disabled` 表示重启后不会起来，即使现在在跑。
- journal 里退出码配合信号读：`137` 通常是被 SIGKILL（常见 OOM），`143` 是 SIGTERM，`127` 是找不到命令，`126` 是命令不可执行。
- `systemctl show -p 字段名` 返回的是 systemd 真正生效的值；直接读原文件可能被 override 目录覆盖，以 `show` 和 `cat` 合并结果为准。

### Timer 写法

`/etc/systemd/system/backup.timer`：

```ini
[Unit]
Description=Daily backup

[Timer]
OnCalendar=*-*-* 02:00:00
Persistent=true

[Install]
WantedBy=timers.target
```

配套的 `/etc/systemd/system/backup.service`：

```ini
[Service]
Type=oneshot
ExecStart=/usr/local/bin/backup.sh
```

`OnCalendar` 用日历表达式；`Persistent=true` 表示机器关机错过的任务开机后补跑，这是 cron 不容易做到的。`list-timers` 里 `NEXT` 是下次触发时间，`LAST` 是上次执行结果，timer 没使能时两个时间都不会出现。

### 加固与隔离项

```ini
NoNewPrivileges=true          # 禁止提权
PrivateTmp=true               # 独立 /tmp
ProtectSystem=strict          # 文件系统只读
ProtectHome=true              # 隐藏用户家目录
ReadWritePaths=/var/lib/app   # strict 下放行需要写的目录
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
```

加了 `ProtectSystem=strict` 后程序写不了文件，是常见的"服务一启动就写权限失败"；这时用 `ReadWritePaths` 显式放行需要写的路径，而不是关掉保护。capability 按需保留，能绑低端口就只给 `CAP_NET_BIND_SERVICE`，不要直接给 `CAP_SYS_ADMIN`。

### 五个坑

1. **改完忘了 `daemon-reload`**：unit 文件改了不重载，systemd 仍用旧定义，现象是"文件改了但行为没变"；新增 unit、修改 `ExecStart` 或环境变量后都要先重载。
2. **改到被覆盖的原文件**：直接编辑 `/lib/systemd/system/` 下的发行版自带 unit，包升级会被覆盖；推荐 `systemctl edit` 生成 override drop-in，原文件保持不动。
3. **环境变量没展开**：`Environment=VAR=prod` 在 `ExecStart` 里不会像 shell 那样自动展开引用，需要拼动态值时用 `ExecStart=/bin/sh -c '...'` 包一层。
4. **依赖顺序写反**：只写 `After=` 不写 `Wants=`，目标没起来时仍可能先启动；网络类依赖要配 `network-online.target`，否则可能在网卡就绪前就启动。
5. **`oneshot` 任务被当常驻**：一次性脚本配了 `Restart=always` 会反复重跑；初始化任务用 `Type=oneshot`，不要套用常驻服务的重启策略。
