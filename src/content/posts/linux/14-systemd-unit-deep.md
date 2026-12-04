---
title: systemd unit 写对了能省很多事
description: 三段职责、四种 Type 与坑、重启上限、Exec 顺序、环境变量与模板，verify 校验和日志联调。
date: 2024-01-13
tags: [Linux,运维,加固]
---

### 起因：service 能起来，但重启、停止、环境变量都不靠谱

写 systemd unit 常只填 ExecStart，服务勉强启动，却在重启策略、优雅停止、依赖顺序和环境变量上接连出问题：崩溃无限重启、停止杀不掉后台进程、变量读不到、模板配置散落。把各段职责和关键选项写对，能省去大量救火。本文聚焦结构、Type、重启、执行顺序、环境与模板，verify 与 journalctl 联调；定时任务选型另见专文。

### [Unit]/[Service]/[Install] 三段职责

一个 service unit 分三段，各管一件事。`[Unit]` 写元信息与依赖：Description、Documentation、After、Requires、Wants、PartOf，决定启动顺序与联动关系。`[Service]` 写运行行为：Type、User、ExecStart、ExecStop、Restart、环境变量、资源与加固选项。`[Install]` 写启用方式：WantedBy 指定被哪个 target 拉起，`systemctl enable` 时建立符号链接。依赖只写 After 只是排序，不保证依赖就绪；强依赖用 Requires，弱依赖用 Wants，停止联动用 PartOf。

```ini
[Unit]
Description=Order Service
After=network-online.target postgresql.service
Wants=network-online.target
Requires=postgresql.service

[Service]
Type=notify
User=order
WorkingDirectory=/opt/order
ExecStart=/opt/order/bin/order-server
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

### Type：simple、forking、notify、oneshot 的差异与坑

Type 决定 systemd 如何判断服务就绪。`simple` 是默认值，ExecStart 一启动就认为就绪，适合前台常驻进程；坑是应用还在初始化、连数据库时健康检查已经打过来。`forking` 给传统守护进程：父进程退出、子进程常驻后才算就绪，需要配 PIDFile。`notify` 最准确，应用通过 sd_notify 主动报告就绪，需程序本身支持。`oneshot` 跑一次就退出，适合初始化脚本，配合 RemainAfterExit 可保留活跃状态。

| Type | 就绪判定与适用 | 常见坑 |
| --- | --- | --- |
| simple | 启动即就绪，前台常驻进程 | 初始化未完成就被探活 |
| forking | 父进程退出后，传统 daemon | 不配 PIDFile 找不到主进程 |
| notify | 程序主动通知，支持 sd_notify | 程序不支持会一直未就绪 |
| oneshot | 命令执行结束，一次性初始化 | 忘记 RemainAfterExit 状态异常 |

### 重启策略：Restart、RestartSec 与 StartLimitBurst

崩溃拉起要配边界，不能无限重启。`Restart=on-failure` 只在非零退出或异常信号时重启，比 `always` 更适合业务服务；`RestartSec` 设两次重启间隔，避免立刻反复拉起。`StartLimitIntervalSec` 与 `StartLimitBurst` 限定时间窗内最大重启次数，超过后进入失败状态，不再疯狂重试刷日志。配置时把间隔、次数与业务恢复预期对齐，初始化依赖失败也应让服务快速退出而不是靠重试硬扛。

```ini
[Service]
Restart=on-failure
RestartSec=5
StartLimitIntervalSec=60
StartLimitBurst=3
```

### ExecStartPre/Post 与 ExecStop 的顺序

执行顺序按 systemd 定义固定：先跑所有 `ExecStartPre`，再启动 `ExecStart`；`ExecStartPost` 在主进程启动后执行；停止时先跑 `ExecStop`，再等待进程退出。`ExecStartPre` 适合做前置检查（配置文件存在、目录就绪），`ExecStartPost` 可做启动后校验。`ExecStop` 发停止信号，有些应用只认 SIGINT 而非 SIGTERM，需要按程序约定选择信号；`TimeoutStopSec` 给优雅退出留时间，超时后才强制杀。Exec 路径必须用绝对路径，不要在命令里用 bash 的 `&&`，否则 systemd 跟踪不到真正的主进程，停止时可能杀错对象。

```ini
[Service]
ExecStartPre=/usr/bin/test -f /etc/order/config.yaml
ExecStart=/opt/order/bin/order-server
ExecStartPost=/usr/bin/true
ExecStop=/bin/kill -TERM $MAINPID
TimeoutStopSec=30
```

### Environment、EnvironmentFile 与 %i 模板 unit

环境变量用 `Environment="KEY=value"` 写在 unit 内，敏感或多份配置放 `EnvironmentFile` 指向的文件，不要依赖 shell 导出。模板 unit 用 `@.service` 命名，文件名中的 `%i` 是实例名，`%n` 是完整单元名，同一份模板可派生出多个实例，配置通过实例变量区分。新增实例时不需要复制整份 unit，只建符号链接或用 `systemctl start app@instance` 启动。变量展开只在 systemd 支持的语法内有效，脚本内部仍需自行处理读取与默认值。

```ini
# app@.service
[Service]
Environment="INSTANCE=%i"
EnvironmentFile=/etc/app/%i.env
ExecStart=/opt/app/bin/app --config /etc/app/%i.yaml
```

### verify 校验与 journalctl 联调

改完 unit 先 `systemd-analyze verify` 做静态校验，能提前发现语法错误、路径不存在、依赖缺失等问题；再 `daemon-reload` 让 systemd 重读配置。运行时用 `systemctl status` 看状态与最近日志，`journalctl -u 单元名 -f` 跟踪实时输出，`--since` 按时间回查；`systemctl show` 查看实际生效的属性，确认环境变量、Restart 与资源限制是否按配置落地。启动失败先看 journal 里的退出码与错误行，再回到 unit 对照 Type、Exec 路径与依赖，不要只凭 status 的泛化提示猜测。模板实例起不来时，先看实例名代入后的 EnvironmentFile 与配置路径是否存在，再查模板本体的通用选项。

### 本章要点

- [Unit] 管依赖与元信息，[Service] 管运行行为，[Install] 管 enable 拉起方式。
- Type 按进程模型选：simple 前台、forking 守护、notify 主动就绪、oneshot 一次性任务。
- Restart=on-failure 配合 RestartSec 与 StartLimitBurst，限制时间窗内重启次数。
- ExecStartPre/Start/Post 与 ExecStop 顺序固定，Exec 用绝对路径，避免 shell 串联。
- 变量走 Environment 或 EnvironmentFile，模板 unit 用 %i 派生多实例复用配置。
- verify 静态校验后再 daemon-reload，用 journalctl -u 与 systemctl show 联调定位。
