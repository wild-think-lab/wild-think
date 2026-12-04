---
title: 第 9 章 · 日志、健康检查与容器排障
module: 熟练篇
summary: 掌握日志驱动轮转、健康检查与事件流，按状态、日志、健康、进容器的顺序定位故障。
minutes: 40
---

## 一、先弄懂它是什么

容器排障先看日志与健康状态：日志说明应用在说什么，健康检查说明守护进程认为它活没活，事件流记录容器重启与状态迁移。本章聚焦日志驱动与轮转、`docker logs` 取片段、`HEALTHCHECK` 与 compose 健康检查、`events`/`inspect` 取字段，以及 `docker top`/`nsenter` 从宿主视角看进程。进程退出码、网络四层与 overlay2 磁盘定位见容器排障专章。

### 日志驱动与轮转配置

默认 `json-file` 驱动把日志写成宿主文件，不轮转会写满磁盘。配 `max-size` 单文件上限、`max-file` 保留份数；也可用 `journald` 交给系统日志。驱动与轮转在 daemon 全局默认或容器/compose 级别指定，部署时就要带上，不能等写满再补。json-file 每条日志带容器名与流类型字段，排查时按容器名过滤；journald 便于多机日志统一检索，但要确认 journald 自身也有磁盘限额。

### 取日志：--since 与 --tail

`docker logs` 看全量会淹没重点：`--tail N` 取末尾 N 行，`--since` 按时间起点截取，`-f` 跟随，`--timestamps` 带时间戳。排障先看末尾与最近时段，再按需翻历史；多容器用 `--follow` 跟踪，结合容器名过滤。

### HEALTHCHECK 指令

镜像里 `HEALTHCHECK` 定义探测命令，守护进程定期执行，退出码 0 为健康、非 0 不健康。`--interval` 间隔、`--timeout` 超时、`--retries` 连续失败次数、`--start-period` 启动宽限。容器状态会出现 `starting`/`healthy`/`unhealthy`；探针命令要轻量，在容器内可执行。

### compose healthcheck 与指令差异

compose 服务的 `healthcheck` 段覆盖镜像内置指令，可 `disable: true` 关掉。两者字段对应：`test`、`interval`、`timeout`、`retries`、`start_period`。compose 里同一服务可按环境改探针；依赖它的服务用 `depends_on: condition: service_healthy` 等健康而非只等启动。

### events 与 inspect 取字段

`docker events` 实时看容器 create/start/die/health_status 事件流；`docker inspect` 看完整状态，`-f` 用模板取单字段，如退出码、日志路径、健康状态、重启次数。排查重启循环先看事件流与 inspect 的 `State`，再定位日志路径翻记录。

### docker top 与 nsenter 宿主视角

`docker top <容器>` 从宿主视角列容器内进程；`nsenter` 进入容器命名空间看宿主侧挂载、进程与网络。当容器内工具不全时，用宿主视角核对进程是否在跑、监听在哪个命名空间。这一层只看进程与命名空间，不展开网络四层排查。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| json-file | 默认日志驱动，日志落宿主 json 文件 |
| max-size/max-file | 单个日志文件上限与保留份数的轮转配置 |
| HEALTHCHECK | 镜像内定义的定期健康探测命令与参数 |
| unhealthy | 探针连续失败后守护进程标记的不健康状态 |
| docker events | 实时输出容器生命周期与健康状态事件流 |
| inspect -f | 用模板从 inspect 结果取单个字段 |
| docker top | 从宿主视角查看容器内进程列表 |

合格日志与健康配置和裸跑容器的差别在日志有轮转、探针有宽限、状态可取、进程有宿主视角：

- 合格：配 max-size/max-file，探针带 interval/timeout/retries/start-period，会用 events 与 inspect 定位，top/nsenter 核对进程。
- 不合格：日志无限增长，探针无启动宽限频繁判死，只看全量日志，状态字段不会取。

**底线：部署即配日志轮转；logs 用 --tail/--since 截片段；HEALTHCHECK 配全参数与启动宽限；compose 可覆盖探针；events/inspect 取状态；top/nsenter 从宿主看进程。**

## 二、动手：配日志轮转，写探针，按顺序排障

1. 启动容器时配日志轮转：

```bash
docker run -d --name web \
  --log-opt max-size=10m --log-opt max-file=3 \
  nginx
# 预期：日志按 10m 轮转，保留 3 份，不无限增长
```

compose 里在服务下加 `logging` 段，字段一致。

2. 取最近日志片段：

```bash
docker logs --tail 50 --since 30m web
# 预期：只看近 30 分钟末尾 50 行，带 --timestamps 可核对时间
```

3. 在镜像或 compose 写健康探针：

```dockerfile
HEALTHCHECK --interval=10s --timeout=3s --retries=3 --start-period=20s \
  CMD curl -fs http://localhost/health || exit 1
```

```yaml
healthcheck:
  test: ["CMD", "curl", "-fs", "http://localhost/health"]
  interval: 10s
  timeout: 3s
  retries: 3
  start_period: 20s
```

`start_period` 给慢启动应用宽限，避免启动期被判不健康。

4. 看事件流并取状态字段：

```bash
docker events --filter container=web
docker inspect -f '{{.State.Health.Status}}/{{.State.ExitCode}}' web
# 预期：事件流显示 start/health_status；inspect 输出健康状态与退出码
```

5. 从宿主视角看进程：

```bash
docker top web
# 预期：列出容器内 PID 与命令；工具不全时用 nsenter 进入命名空间核对
```

6. 用 inspect 模板取关键字段：

```bash
docker inspect -f '日志路径={{.LogPath}} 重启={{.RestartCount}} 退出码={{.State.ExitCode}}' web
# 预期：输出宿主日志文件路径、重启次数与上次退出码
```

`docker events` 看状态迁移时间线，inspect 取静态快照；两者配合判断是启动即崩、健康检查失败还是运行中被重启。

7. 查看健康检查结果与日志驱动：

```bash
docker inspect -f '{{json .State.Health}}' web
# 预期：输出日志含探针退出码、输出与连续失败次数；Status 为 healthy 或 unhealthy
docker info --format '{{.LoggingDriver}}'
# 预期：显示当前守护进程默认日志驱动，多为 json-file
```

`json-file` 适合单机留档，`journald` 交给系统日志统一采集；驱动选择影响日志轮转位置与查询方式。探针失败时先看 Health 里最后一次探针输出，再判断是应用没起来还是探针命令本身跑不通。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 宿主磁盘被容器日志写满 | 未配 max-size/max-file | inspect 查日志路径与驱动，补轮转后重启容器 |
| 日志太多翻不到重点 | 直接看全量 logs | 用 --tail/--since 先取末尾与最近时段 |
| 容器频繁 unhealthy | 探针无启动宽限或命令过重 | 查 start_period、interval、timeout 与探针可执行性 |
| 探针在容器内跑不起来 | 镜像缺 curl/wget 等探测工具 | 换镜像内已有的命令，或在镜像补轻量工具 |
| 服务一直等不到就绪 | depends_on 只等启动未等健康 | 用 condition: service_healthy 依赖探针结果 |
| 重启循环看不出原因 | 没看事件流与 State | docker events 配合 inspect 看 die 事件与退出码 |
| 容器内查不到进程信息 | 镜像缺 ps 等工具 | docker top 或 nsenter 从宿主视角核对进程 |

## 四、五个坑

1. **日志不配轮转直接上线**
   现象：json 文件无限增大写满宿主磁盘。
   原因：部署时没带 max-size/max-file。
   怎么避免：容器或 compose 级别配轮转，必要时切 journald。

2. **健康探针没给启动宽限**
   现象：慢启动应用还在初始化就被判 unhealthy 反复重启。
   原因：缺 start_period，探针在启动期就计失败。
   怎么避免：按应用启动时长配 start_period 与 retries。

3. **探针命令依赖镜像里没有的工具**
   现象：探针一直失败，应用本身正常。
   原因：镜像精简，缺 curl/wget/sh 探测命令。
   怎么避免：用镜像自带命令做探测，或在基础镜像补轻量工具。

4. **取状态不会用模板字段**
   现象：翻整段 inspect 找不到健康状态与退出码。
   原因：不熟 inspect -f 模板路径。
   怎么避免：记牢 State.ExitCode、State.Health.Status、RestartCount 路径。

5. **compose 依赖只等容器启动**
   现象：被依赖服务还没就绪，上游已开始请求报错。
   原因：depends_on 默认只等 started，不等健康。
   怎么避免：用 condition: service_healthy，配合探针判定就绪。

## 五、检查清单

```text
[ ] 知道 json-file 与 journald 日志驱动，会配 max-size/max-file
[ ] 会用 docker logs --tail/--since/--follow/--timestamps 截取片段
[ ] 理解 HEALTHCHECK 的 interval/timeout/retries/start-period 含义
[ ] 会在 compose 写 healthcheck 段，能覆盖或关闭镜像内置探针
[ ] 会用 docker events 看生命周期与健康状态事件
[ ] 会用 inspect -f 取退出码、健康状态、重启次数与日志路径
[ ] 会用 docker top 从宿主视角看容器内进程
[ ] 理解 nsenter 进入命名空间核对进程与挂载的适用场景
[ ] 能区分日志/健康/事件信息各自回答的问题
[ ] 在练习目录保留轮转配置、探针与 inspect 取字段示例
```
