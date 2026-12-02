---
title: 第 9 章 · 日志、健康检查与容器排障
module: 熟练篇
summary: 掌握日志驱动轮转、健康检查与事件流，按状态、日志、健康、进容器的顺序定位故障。
minutes: 40
---

## 一、先弄懂它是什么

把运行中的容器想成一家后厨：出餐慢了或菜被退回来，先看点餐小票和出餐记录（日志），再看排班表上谁在岗（容器状态），再看岗位体检报告（健康检查），最后才换衣服进厨房（exec 进容器）。一上来就进厨房翻锅，往往既找不到问题，又容易把现场弄乱。

一句话定义：本章讲运行中容器怎么取日志、怎么配日志轮转、怎么写健康检查并读取健康状态，以及怎么用事件流按固定顺序定位反复重启、接口不通等问题。边界：镜像瘦身与多阶段构建在第 6 章，资源限额与安全加固在第 8、12、14 章，本章不重复这些内容。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 日志驱动 | Docker 把容器 stdout/stderr 交给谁存放，如 json-file、local、syslog |
| 轮转 | 日志文件按大小或数量切割保留，避免单个文件无限增长写满磁盘 |
| HEALTHCHECK | 镜像或运行配置里声明的探针命令，定期在容器内执行判断服务是否可用 |
| State.Health | inspect 输出里的健康状态字段，取值 starting、healthy、unhealthy |
| docker events | 实时输出容器生命周期事件流，如 create、start、die、restart、health_status |
| stdout | 标准输出流；应用把日志写到这里，docker logs 才能读到 |
| 排障顺序 | 先看状态与退出码，再看日志，再看健康状态，最后才进容器内部 |

## 二、动手：配日志轮转，写探针，按顺序排障

**Step 1｜先确认前提：容器现在是什么状态**

为什么先看状态：排障第一步不是进容器，而是从外面读状态字段和退出码。状态是 Exited 还是 Up、退出码是多少，决定了后面是查启动失败还是查运行中故障。

```bash
docker ps -a
# 预期：列出全部容器，STATUS 列显示 Up、Exited 或 Restarting
docker inspect app --format '{{.State.Status}} {{.State.ExitCode}} {{.State.RestartCount}}'
# 预期：打印状态、退出码与重启次数；RestartCount 持续增长说明在重启循环里
```

看到 Restarting 先不要 `docker exec` 进去，重启中的容器内部状态不稳定；先记下退出码，再按 Step 3 看日志。退出码 1 多为程序自身报错，137 多为被强制杀死（常见内存超限），143 为收到终止信号，含义细节见第 8 章。

**Step 2｜配置日志驱动与轮转上限**

为什么要配轮转：默认 json-file 驱动不限制大小时，日志会一直追加到 `/var/lib/docker` 下，写满磁盘后所有容器都会受影响。轮转参数按单文件大小和保留份数切割；生产上更推荐应用把日志写到 stdout，由外部采集器收走，容器本地只留少量。

```json
// /etc/docker/daemon.json，对新建容器生效
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "50m", "max-file": "5" }
}
```

```bash
# 单个容器也可以在启动时指定，覆盖全局默认
docker run -d --name app \
  --log-driver json-file \
  --log-opt max-size=50m --log-opt max-file=3 \
  app:1.0
# 预期：该容器日志单文件不超过 50m，最多保留 3 份
```

改 daemon.json 后需要重启 Docker 守护进程才对新容器生效；已存在的容器不会自动套用新参数，要重建容器。`local` 驱动压缩率更高，`syslog` 把日志直接送给系统日志服务，二者都不保留本地 json 文件。

**Step 3｜按尾部、跟踪与时间范围取日志**

为什么分三种取法：刚出问题看尾部几十行就够；正在复现用跟踪模式；要回溯历史就按时间范围过滤。`--tail` 取末尾行数，`-f` 跟随新输出，`--since` 按时间起点过滤。

```bash
docker logs --tail 50 app
# 预期：只打印最后 50 行，快速看退出前的报错
docker logs -f --timestamps app
# 预期：持续跟踪新日志并带时间戳，按 Ctrl+C 退出跟踪，不会停掉容器
docker logs --since "10min ago" app
# 预期：只打印最近 10min 内的日志，便于对比故障前后
```

`docker logs` 完全没内容，先查两件事：应用是否把日志写进了容器内文件而不是 stdout；日志驱动是否被设成了 `none`。应用写文件的日志要 `docker exec` 进去翻文件，或把日志目录挂卷出来，不能指望 `docker logs`。

**Step 4｜写 HEALTHCHECK 并读取健康状态**

为什么要探针：容器 Up 只代表主进程在跑，不代表接口能接流量。HEALTHCHECK 定期在容器内执行一条命令，返回 0 为健康，非 0 为不健康；inspect 的 `State.Health` 里能看到当前状态和历次检查输出。

```dockerfile
# Dockerfile 片段
HEALTHCHECK --interval=30s --timeout=3s --retries=3 --start-period=20s \
  CMD curl -fsS http://127.0.0.1:8080/healthz || exit 1
```

```yaml
# compose 片段，与上面等价
healthcheck:
  test: ["CMD", "curl", "-fsS", "http://127.0.0.1:8080/healthz"]
  interval: 30s
  timeout: 3s
  retries: 3
  start_period: 20s
```

```bash
docker inspect app --format '{{.State.Health.Status}}'
# 预期：starting 为启动宽限期内，healthy 为通过检查，unhealthy 为连续失败
docker inspect app --format '{{range .State.Health.Log}}{{.ExitCode}} {{.Output}}{{"\n"}}{{end}}'
# 预期：打印历次探针的退出码与输出，失败时这里能看到 curl 报错内容
```

`start_period` 给慢启动应用留缓冲，没配时启动阶段就计入失败次数。注意单机 Docker 的健康检查只报状态，不会自动重启容器；不健康后要靠编排层（compose 的 `service_healthy` 依赖或集群控制器）处置。探针命令在精简镜像里找不到 curl 时，换成镜像自带工具，如 wget，或写脚本探测端口。

**Step 5｜用事件流看生命周期，再决定是否进容器**

为什么看事件流：日志是应用视角，事件流是 Docker 视角，谁在什么时候被创建、启动、退出、重启，一目了然。先从事件流确认容器有没有反复 die 再 start，再决定要不要 `exec` 进容器看内部。

```bash
docker events --filter container=app --since "10min ago"
# 预期：实时滚动打印该容器的 create、start、die、restart、health_status 事件
docker events --filter event=die
# 预期：只看退出事件，配合退出码定位反复崩溃的容器
```

事件里反复出现 `die` 紧跟 `start`，就是重启循环；回到 Step 3 看退出前日志，不要在循环里反复 exec。确认进程在跑、外部排查都正常，再 `docker exec -it app sh` 进容器看环境变量、配置文件和内部连接；镜像没有 sh 时，借宿主侧工具或临时调试镜像排查，方法见第 16 章。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `docker logs` 完全无输出 | 应用把日志写进容器内文件，或驱动设为 none | 进容器查应用日志路径，`docker inspect` 看日志驱动配置 |
| 磁盘被容器日志写满 | json-file 未配 max-size，日志无限增长 | `docker inspect` 查 log-opts，给新容器配 max-size 与 max-file |
| 容器 Up 但接口连不通 | 探针未配，或服务初始化卡住未就绪 | inspect 读 `State.Health.Status`，看 health check 输出 |
| 状态一直 Restarting | 启动即失败被重启策略反复拉起 | `docker events --filter container=名` 看 die/start 循环，再看退出前日志 |
| 状态 unhealthy，容器却没重启 | 单机健康检查只报状态，不负责重启 | 确认是否由编排层接管；检查探针命令与依赖服务是否可用 |
| 进容器后 curl、ps 都不存在 | 基础镜像精简，未带排障工具 | 走宿主 nsenter 或临时调试镜像，不要把工具固化进最终镜像 |

## 四、五个坑

1. **把应用日志写进容器内文件**：应用只往容器里的文件写日志，stdout 没有输出，`docker logs` 永远是空的。后果是故障时只能进容器翻文件，重建容器后日志还可能跟着可写层一起丢；应用应把日志输出到 stdout/stderr，文件路径只用于临时调试。
2. **日志驱动默认不轮转就上线**：json-file 默认不限制大小，长跑服务的日志文件会一直追加。后果是 `/var/lib/docker` 被写满，同机其他容器无磁盘可写；必须配 max-size、max-file，或把日志交给外部采集器。
3. **以为容器 Up 就等于服务可用**：Up 只说明主进程在运行，接口可能还在初始化，或已经卡死。后果是流量打过来接到错误页面；要配 HEALTHCHECK 并以 `State.Health` 判断就绪，不能只看 `docker ps`。
4. **一上来就 exec 进容器翻**：不先看状态、日志和事件，直接进容器内部摸索，容易在重启循环或正在初始化的容器里误判。后果是时间浪费在不稳定的内部视角；按状态 → 日志 → 健康 → 进容器的顺序推进。
5. **给探针配了不存在的命令**：探针命令写了 curl，但镜像里没装，每次检查都非零退出，容器被误判 unhealthy。后果是下游不敢接流量，服务被当成不可用；探针命令要与镜像内实际存在的工具一致，失败输出在 health log 里能直接看到。

## 五、检查清单

```text
[ ] 会用 docker ps -a 与 inspect 读状态、退出码、重启次数，先判状态再动手
[ ] 知道 json-file、local、syslog 三种驱动的差别，配过 max-size 与 max-file 轮转
[ ] 会用 logs --tail、-f、--timestamps、--since 按不同场景取日志
[ ] 能写 HEALTHCHECK（含 interval、timeout、retries、start-period）并读懂 starting/healthy/unhealthy
[ ] 会从 State.Health.Log 里读探针失败的退出码与输出
[ ] 会用 docker events 按容器和事件类型过滤，识别 die 与 start 的重启循环
[ ] 理解单机健康检查不会自动重启容器，处置要靠编排层
[ ] 练习目录独立，敢重建容器观察日志与状态变化
```
