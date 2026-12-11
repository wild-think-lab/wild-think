---
title: 启动失败与依赖问题排查
module: 进阶篇
summary: 服务起不来先分清是自己起不来还是在等别人，再按端口、配置、权限、依赖、健康检查逐项排查。
minutes: 45
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「troubleshooting」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

服务起不来有两种完全不同的处境：**自己内部出错直接退出**，或者**还在等依赖（数据库、缓存、下游接口）就绪**。混在一起看会把"在等别人"误判成"自己崩了"，反复重启反而把下游打挂。这一章讲启动阶段的判断顺序与依赖问题；主机资源问题看系统层排错，主机视角的网络连接看网络层排错，应用与依赖层的实战看应用排错那一章，这里不重复。

### 第一步：分清自己起不来还是在等别人

```
① 进程是否存在：ps / systemctl status 看主进程
② 退出码与日志：正常退出还是被 kill、有没有 panic/异常堆栈
③ 启动阶段卡在哪个初始化步骤：连接 DB、拉配置、监听端口
④ 依赖是否就绪：DB、缓存、MQ、配置中心、下游接口
```

systemd 的 `After=` 只决定启动顺序，不决定"等到对方就绪"；对方启动慢，本服务先起来连不上，就会失败。**Wants/Requires** 是依赖声明，`Restart` 策略是失败后重启，健康检查是外部探活。

### 启动失败的常见分类

```
① 端口被占：另一个进程占了监听口
② 配置错误：配置项缺失、格式错、环境变量没注入
③ 权限不足：证书、数据目录、socket 文件权限不对
④ 缺库或缺依赖：动态库缺失、依赖包版本不对
⑤ 依赖未就绪：DB/缓存/MQ 没连上或超时
⑥ 健康检查不过：进程起来了但探活失败被编排器重启
⑦ 容器初始化问题：入口命令错误、init 进程缺失、僵尸进程
```

### systemd 服务的判读重点

`systemctl status` 看状态（active/inactive/failed）、主进程 PID、最近日志；`journalctl -u` 看完整启动日志。Failed 状态先读最后一行报错，再往上找首个出错点。依赖顺序用 `After=`/`Requires=` 核对，服务之间的真实依赖要和单元文件对上。

### 缺库与进程视角

二进制起不来、报 `cannot open shared object file`，用 `ldd` 看动态库是否齐全；容器里进程退出异常、PID 1 没有回收子进程，会出现僵尸进程。容器入口命令写错、启动脚本把后台进程当前台进程退出，都会表现为容器反复重启。

一套合格的启动排查与一套不合格的，差别在先分处境、按证据定位卡点：

- 合格：先判进程是否存在与退出原因，再按端口/配置/权限/缺库/依赖逐项核对，日志与命令输出一一对应。
- 不合格：一上来反复重启，把等待依赖误判为自身崩溃，跳过配置与权限直接换机器。

**底线：先分"自己崩"还是"等别人"；日志先找首个出错点；依赖未就绪用重试与就绪等待，不要靠无限重启硬撞。**

## 二、动手：从状态、日志到端口与缺库逐项核对

1. 看服务单元状态与主进程：

```
$ systemctl status order-service
● order-service.service - Order Service
   Loaded: loaded (/etc/systemd/system/order-service.service; enabled)
   Active: failed (Result: exit-code) since Thu 2026-12-03 10:12:05 CST; 12s ago
  Process: 12841 ExecStart=/usr/bin/order-service (code=exited, status=1/FAILURE)
 Main PID: 12841 (code=exited, status=1/FAILURE)
```

预期：`Active` 为 failed 时，看 `code=exited, status=` 退出码；status=1 通常是应用自身报错，137 多为被 OOM kill，127 是命令/库找不到。状态是 activating（在等依赖）与 failed（已退出）要分开。

2. 拉服务日志，定位首个出错行：

```
$ journalctl -u order-service --since "10:10" -n 50
Dec 03 10:12:03 app-01 order-service[12841]: starting order-service
Dec 03 10:12:04 app-01 order-service[12841]: connecting to mysql 10.0.3.20:3306
Dec 03 10:12:05 app-01 order-service[12841]: dial tcp 10.0.3.20:3306: connect: connection refused
Dec 03 10:12:05 app-01 order-service[12841]: panic: database connection refused
```

预期：日志里首个异常行指向真正卡点；上例是连 MySQL 被拒，先确认 DB 是否就绪、网络是否可达，而不是改应用代码。

3. 核对监听端口是否被占：

```
$ ss -lnt | grep -E ':(8080|9000)'
LISTEN  0  128  0.0.0.0:8080  0.0.0.0:*  users:(("java",pid=12610,fd=20))
```

预期：目标端口已有其它进程监听，就会出现 `bind: address already in use`；换端口或停掉占用进程。

4. 检查二进制动态库是否齐全：

```
$ ldd /usr/bin/order-service | grep "not found"
        libssl.so.1.1 => not found
```

预期：列出的 `not found` 库就是启动报缺库的原因；装上对应库或核对镜像内依赖版本。

5. 容器场景看入口、退出状态与僵尸进程：

```
$ docker ps -a --filter name=order --format "{{.Names}}\t{{.Status}}\t{{.ExitCode}}"
order-app   Restarting (1) 3 seconds ago   1

$ ps auxf | grep -E 'PID|zombie'
USER  PID %CPU %MEM  STAT  COMMAND
root   1  0.0  0.1  S    /app/order-service
app  41  0.0  0.0  Z    [order-service] <defunct>
```

观察点：容器反复 Restarting 先看退出码与入口命令；PID 1 下出现 `<defunct>` 僵尸进程，说明 init 进程没回收子进程。

**演练要求**：先判进程存在与退出码；日志首个出错点已定位；端口、配置、权限、缺库、依赖逐项核对；依赖就绪等待与重试策略明确；健康检查探活路径已验证；容器入口与 init 进程正常。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 进程直接退出、status=1 | 应用自身初始化报错 | journalctl 首个异常堆栈与配置项 |
| 启动后一直 activating 不就绪 | 依赖未就绪，连接等待超时 | DB/缓存/MQ 连通性与超时配置 |
| 报 address already in use | 目标端口被其它进程占用 | ss -lnt 占用进程 PID 与命令 |
| 启动报 cannot open shared object file | 动态库缺失或版本不符 | ldd 输出中的 not found 项 |
| 进程起来又被编排器重启 | 健康检查探活失败 | 探活路径、返回码与就绪条件 |
| 读证书/数据目录失败 | 文件权限或属主不对 | 目录权限、文件属主与服务运行用户 |
| 容器反复 Restarting | 入口命令错误或主进程退出 | docker 退出码与容器入口配置 |
| 出现 defunct 僵尸进程 | PID 1 未回收子进程 | 容器 init 进程与信号处理 |

## 四、五个坑

1. **把等依赖当成自身崩溃反复重启**
   现象：服务连不上 DB，反复重启，下游压力越来越大。
   原因：启动阶段还在等依赖就绪，被当成自身失败不断拉起。
   怎么避免：区分 activating 与 failed；依赖未就绪时用就绪等待与有限重试，配置合理的启动超时。

2. **After= 当成"等到对方可用"**
   现象：DB 启动慢，本服务先起来连不上而失败。
   原因：`After=` 只排启动先后，不等对方服务真正就绪。
   怎么避免：关键依赖做就绪探测；必要时本服务内加重试与退避，不靠单元文件顺序保证。

3. **端口冲突排查漏看旧进程**
   现象：新服务 bind 失败，以为是端口号配错。
   原因：上一实例残留进程仍占着端口。
   怎么避免：先按端口找到占用 PID，确认旧进程退出后再启动新实例。

4. **容器入口把后台进程当前台退出**
   现象：容器启动后立刻退出，反复重建。
   原因：启动脚本用 `&` 把主进程放后台，PID 1 跑完脚本即退出。
   怎么避免：容器入口以前台方式运行主进程，不要用后台化写法。

5. **忽略配置环境变量注入**
   现象：本地能起，服务器上配置项为空报错。
   原因：环境变量或配置文件未在部署环境注入。
   怎么避免：启动前核对环境变量清单与配置中心下发值，缺项在日志里明确报出。

## 五、检查清单

```
[ ] 服务状态与退出码已判读，分清 failed 还是 activating
[ ] 日志首个出错点已定位到具体步骤
[ ] 监听端口未被其它进程占用
[ ] 配置项、环境变量在部署环境齐全
[ ] 证书、数据目录、socket 文件权限与属主正确
[ ] ldd 无 not found，动态库版本匹配
[ ] DB/缓存/MQ 等依赖连通性已验证
[ ] 依赖就绪等待与重试策略配置明确
[ ] 健康检查探活路径与返回码已验证
[ ] 容器入口以前台运行主进程，无僵尸进程堆积
```
