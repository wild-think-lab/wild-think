---
title: 第 10 章 · systemd 与交付：让脚本被系统接管
module: 进阶篇
summary: 读懂 unit 三段结构，配置用户、重启与资源限制，journalctl 查日志并交付。
minutes: 40
---

## 一、先弄懂它是什么

以前自己后台挂程序像"自己盯着自行车"，人一走开就倒；systemd 像物业托管的设备间：开机自启、倒了扶起来、耗电有上限，所有进出登记在同一本台账上。

一句话定义：systemd 是 Linux 的初始化与服务管理器，用 unit 文件描述一个服务怎么启动、以谁的身份跑、崩了怎么重启；journal 是它统一收集的日志。边界：它不替你写业务脚本，也不解决脚本本身的逻辑错误。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| unit 文件 | 描述服务的配置文件，分 [Unit]/[Service]/[Install] 三段，后缀 .service |
| [Unit] | 服务说明与依赖关系，如描述、在哪个目标之后启动 |
| [Service] | 运行方式：启动命令、运行用户、重启策略、资源限制等 |
| [Install] | 安装挂钩段，定义 enable 后挂到哪个 target（如 multi-user.target） |
| User= | 服务进程以哪个系统用户身份运行，按最小权限原则选择 |
| Restart= | 退出后的重启策略，如 on-failure；配合 RestartSec 避免抖动 |
| journal | systemd 自带日志，由 journald 统一收集，可用 journalctl 按服务查询 |
| 资源限制 | unit 里限制内存、文件数、权限等，防止单个服务拖垮整机 |
| oneshot | 一次性任务类型，跑完即退，常用于定时或初始化脚本 |

## 二、动手：写出一个可被接管的服务

**Step 1｜确认 systemd 环境**

没有 systemd 时本节命令只能读懂、不能实操。

```bash
systemctl --version
# 预期：打印 systemd 版本；提示 command not found 则当前环境可能不是 systemd 系统
```

**Step 2｜读懂一个最小 unit 文件**

三段各司其职：[Unit] 管依赖，[Service] 管运行，[Install] 管开机挂载。

```bash
mkdir -p ~/lab/systemd && cd ~/lab/systemd
cat > app-sync.service <<'EOF'
[Unit]
Description=App data sync
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=app
WorkingDirectory=/opt/app
ExecStart=/opt/app/bin/sync.sh
Restart=on-failure
RestartSec=5s
MemoryMax=512M

[Install]
WantedBy=multi-user.target
EOF
# 预期：文件三段齐全，段名与位置没有串段
```

段名拼错或位置串段，先按三段顺序核对；`User=` 指定的用户必须真实存在且能读脚本。

**Step 3｜写一个可被接管的脚本骨架**

日志走 stderr，交给 journal 收集，不自己散写文件。

```bash
cat > sync.sh <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
printf '%s sync started\n' "$(date '+%F %T')" >&2
exec sleep 30
EOF
chmod +x sync.sh
# 预期：脚本可执行，被启动后在后台保持运行
```

**Step 4｜安装、查看状态与日志**

实际部署需 root：复制 unit 后先 reload 再启动；改完 unit 不 reload，systemd 仍用旧配置。

```bash
systemctl daemon-reload
systemctl enable --now app-sync
systemctl --no-pager status app-sync
journalctl -u app-sync -f
# 预期：status 显示 active (running)；journalctl 跟随打印该服务日志
```

status 失败先看 `journalctl -u app-sync` 里的退出原因；日志找不到时，确认脚本输出留在 stdout/stderr 而不是自己写文件。

**Step 5｜故意弄坏：用不存在的用户启动**

```bash
# 把 unit 里 User= 改成 nobody-bad，再 reload 并 restart
systemctl daemon-reload
systemctl restart app-sync
journalctl -u app-sync -n 20 --no-pager
# 预期：日志里出现 no such user 一类报错，服务起不来
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| status 显示 failed，日志看不懂 | 脚本退出码非 0 或启动路径错 | `journalctl -u <服务> -n 50` 读最后报错行 |
| 改了 unit 不生效 | 没跑 daemon-reload，systemd 仍用旧版本 | 重新 `systemctl daemon-reload` 再 restart |
| 服务起不来：permission denied | User= 指定用户无权读脚本或写目录 | `ls -l` 核对脚本与目录属主、权限 |
| 进程反复重启、间隔很短 | 没设 RestartSec，失败后立刻拉起形成抖动 | unit 加 `RestartSec=5s`，先修脚本本身 |
| 服务被 OOM 杀死 | MemoryMax 设太小，或脚本内存泄漏 | journal 里找 Out of memory，调上限或查内存占用 |
| 日志找不到 | 脚本自己写文件，没走 stdout/stderr 进 journal | 确认输出留在 1/2，用 `journalctl -u` 查询 |
| 开机不自启 | unit 没 enable，或 WantedBy 写错 | `systemctl is-enabled <服务>`，检查 [Install] 段 |

## 四、五个坑

1. **继续用 nohup 挂后台**：nohup 只管脱离终端，没有状态查询、没有崩溃重启、日志散落各处；进程退出后没人拉起。生产服务应交 systemd 接管，由 Restart 策略兜底。
2. **unit 三段混写**：[Unit] 写依赖、[Service] 写运行、[Install] 写安装挂钩，段名或位置错了，systemd 解析报错或行为不符合预期。先按三段对号入座。
3. **用 root 跑业务脚本**：图省事把 User= 留空，服务以 root 身份运行，脚本一旦被攻破权限全开。按最小权限建专用用户，只读目录用 ProtectSystem，只放开必要写路径。
4. **不设资源上限**：单个服务内存或句柄失控会拖垮整机。在 [Service] 配 MemoryMax、Nice 等限制，故障时只影响自己。
5. **交付只丢一个脚本**：对方手动复制、手动 systemctl，容易漏 daemon-reload、漏建用户、漏配置文件。交付必须带 unit、配置样例、安装/卸载脚本和 README。

## 五、检查清单

```text
[ ] 我能说出 [Unit]/[Service]/[Install] 三段各自管什么
[ ] 我知道 User= 应使用最小权限的专用用户，而不是 root
[ ] 我能写出 Restart=on-failure 与 RestartSec=5s 的配合
[ ] 我会用 journalctl -u <服务> 查日志、用 -f 跟随
[ ] 我在 unit 里配了内存等资源上限
[ ] 交付物含 unit、配置样例、安装脚本、卸载脚本与 README
[ ] 我验证过：kill 进程后服务自动重启，重启机器后能自启
[ ] 我在 ~/lab/systemd 里写过最小 unit 和脚本骨架
```
