---
title: 第 7 章 · 进程与服务：让程序在后台活下去
module: 入门篇
summary: 看懂进程树与 ps/top，分清两种 kill 信号，读懂 systemctl 状态四行。
minutes: 30
---

## 一、先弄懂它是什么

把系统想成一家餐厅的排班表：每个正在干活的员工是一个**进程**，工号是 PID；带班组长是**父进程**，新员工由他招进来；而长期编制岗位（前台、收银）就是被 systemd 管起来的**服务**——排班表记着它开机要到岗、离岗要补人。

一句话定义：进程是程序正在运行的实例，内核给它分配 PID、内存和打开的文件；服务是被 systemd 托管的长期进程，能开机自启、崩溃自动拉起、有统一状态查询。边界要说清：你在终端手动敲起来的程序只是进程，终端一关它就收到挂断信号；systemd 不替你写业务逻辑，只负责托管生命周期。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 进程 | 正在运行的程序实例，有唯一 PID |
| PID | 进程编号，`ps` 输出里的数字，用来指定操作对象 |
| 父进程（PPID） | 拉起当前进程的那个进程，进程树沿它往上追溯 |
| 信号 | 内核发给进程的通知，如终止、暂停；`kill` 就是发信号 |
| 前台 / 后台 | 前台占着终端，后台把终端让出来继续敲命令 |
| 服务单元（unit） | systemd 里描述一个服务的配置文件，后缀 `.service` |
| 僵尸进程 | 已退出但父进程还没回收它信息的进程，状态 `Z` |
| 守护进程 | 脱离终端长期在后台运行的进程，通常由 systemd 托管 |

## 二、动手：看清进程，再把程序交给 systemd

**Step 1｜先看进程树与父子关系**

为什么：先搞清楚谁拉起了谁，杀进程才不会误伤组长，也不会被组长重新拉起。

```bash
ps -ef | head -20
# 预期：UID、PID、PPID、C、STIME、TTY、TIME、CMD 八列；PPID 指向父进程
ps aux --sort=-%cpu | head -10
# 预期：按 CPU 占用从高到低排，USER、PID、%CPU、%MEM、STAT、COMMAND 等列
```

`ps aux` 偏好看资源占用（`%CPU`、`%MEM`、`STAT`），`ps -ef` 偏好看父子关系（`PPID`）。看到 PPID 为 1 的进程，说明它被 systemd 直接收养；若 `ps` 里找不到你刚起的程序，先查它是不是已经退出了。

**Step 2｜用 top 看实时排行**

为什么：`ps` 是一张快照，`top` 是持续刷新的现场，用来找"现在谁在吃 CPU 或内存"。

```bash
top
# 预期：顶部是负载与整体占用，下面是进程列表；按 P 按 CPU 排、按 M 按内存排，q 退出
```

重点看三列：`%CPU`、`%MEM`、`COMMAND`。负载高但 CPU 不高时，多半卡在磁盘或等待，不要只盯着进程列表找凶手。

**Step 3｜分清前台、后台与 nohup**

为什么："关终端程序就死"是新手最常踩的坑，先看清三种留在后台的方式差别。

```bash
mkdir -p ~/lab && cd ~/lab
sleep 300 &
# 预期：屏幕打印一个 [1] 加 PID，终端立刻空出来
jobs
# 预期：列出后台任务 [1]，状态 Running
nohup sleep 300 &
# 预期：提示输出追加到 nohup.out；关掉这个终端后进程仍在
```

根因：终端退出时会向前台进程发 `SIGHUP`（挂断信号），前台进程收到就退出；`&` 只是放到后台，没有屏蔽挂断；`nohup` 才让进程忽略 `SIGHUP`。注意 `nohup` 只管"关终端不死"，机器重启后照样没了，长期业务要交给 systemd。

**Step 4｜先温和终止，再强硬杀**

为什么：两种信号给程序的机会不同，顺序错了可能留下损坏的数据。

```bash
pgrep -a sleep
# 预期：列出 sleep 进程及其 PID
kill <PID>
# 预期：发 SIGTERM（信号 15），程序有机会保存数据、清理后退出
kill -9 <PID>
# 预期：发 SIGKILL（信号 9），内核直接回收，程序来不及做任何清理
```

`SIGTERM` 是"请你退出"，程序可以捕获并自己收尾；`SIGKILL` 是"立刻抹掉"，无法被捕获。等几秒进程还在（状态 `D` 卡在磁盘 I/O 的除外），再考虑 `-9`；上来就 `-9`，数据库类程序可能留下损坏文件。

**Step 5｜用 systemctl 管服务，读懂 status 四行**

为什么：长期进程交给 systemd，才有自启和自愈；`status` 是排障第一入口，四行要会读。

```bash
systemctl status sshd
# 预期：四行关键信息依次是 Loaded、Active、主进程 PID 与命令、最近几行日志
systemctl start sshd
systemctl stop sshd
systemctl enable sshd
systemctl is-enabled sshd
# 预期：enable 是登记开机自启；is-enabled 显示 enabled 或 disabled
```

四行读法：`Loaded` 看单元文件在哪、是否被识别；`Active: active (running)` 才是真在跑，`inactive (dead)` 是没起，`failed` 是启动失败；主进程那行带 PID；最后一段日志直接看报错。`start` 只让它现在跑，`enable` 才登记开机自启，两者别混。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 关掉终端后程序消失 | 前台进程收到 SIGHUP 挂断信号 | `ps -ef \| grep 程序名`；改用 `nohup` 或 systemd 单元 |
| `kill` 之后进程还在 | 进程忽略 SIGTERM，或卡在磁盘 I/O（状态 D） | `ps -o pid,stat,cmd -p PID`；确认非 D 后再 `kill -9` |
| 启动报 `Address already in use` | 端口被另一个进程占着 | `ss -lntp \| grep :端口号`，按 PID 决定改端口或停旧进程 |
| status 显示 `inactive (dead)` | 服务没启动，或启动后已退出 | `systemctl status 服务名`、`journalctl -u 服务名 -n 30` |
| status 显示 `failed` | 启动时报错退出 | 读 status 最后几行日志，再 `journalctl -u 服务名 -n 50` |
| 进程状态是 `Z`（僵尸） | 子进程退出后父进程没回收 | `ps -ef \| grep -w Z`；找到父进程处理，僵尸本身杀不掉 |
| 重启服务器后服务没起来 | 只 `start` 没 `enable`，或单元缺 `[Install]` 段 | `systemctl is-enabled 服务名`；查单元文件的 `[Install]` 段 |

## 四、五个坑

1. **上来就 `kill -9`**：SIGKILL 不给程序保存数据、关闭文件的机会，数据库或正在写文件的程序可能留下损坏文件。正确顺序是先 `kill`（SIGTERM），等几秒确认没反应再 `-9`。
2. **把 `start` 当成 `enable`**：`start` 只负责当前这次跑起来，`enable` 才把服务登记进开机流程。只 start 不 enable，重启服务器后服务就消失，这是新手最常见的线上事故。
3. **改完单元文件不 `daemon-reload`**：systemd 启动时读过一次配置，手改 `.service` 文件后不重载，它仍按旧配置跑，表现为"我明明改了却没生效"。改完先 `sudo systemctl daemon-reload`。
4. **用 `&` 或 `nohup` 跑关键业务**：这两种方式都没有崩溃自愈，机器重启后也无人拉起。长期运行的业务应写成 systemd 单元，配 `Restart=always`，让托管方负责拉起。
5. **`ps aux \| grep` 把 grep 自己算进去**：输出里多一行命令行含 grep 的进程，容易误判。用 `pgrep -a 程序名`，或 `ps -ef \| grep 程序名 \| grep -v grep` 排除自身。

## 五、检查清单

```text
[ ] 能用 ps aux 读 %CPU、%MEM、STAT、COMMAND，能用 ps -ef 读 PID 与 PPID
[ ] 能说清父进程的含义，知道 PPID 为 1 表示被 systemd 收养
[ ] 会用 top 按 P/M 排序，知道 q 退出，看得懂 CPU 与内存两列
[ ] 能说清 kill 与 kill -9 的信号差别，按先 SIGTERM 后 SIGKILL 的顺序操作
[ ] 知道 &、nohup、systemd 三种留后台方式的差别，明白关终端就死的根因是 SIGHUP
[ ] 能读懂 systemctl status 的 Loaded、Active、主进程、最近日志四行
[ ] 分得清 start 与 enable，会用 is-enabled 验证开机自启
[ ] 改完 .service 文件记得 daemon-reload，在 ~/lab 里敢起停练习进程
```
