---
title: 第 12 章 · 容器生产实践：资源、重启与可观测
module: 进阶篇
summary: 配齐资源限额、重启策略、探针与日志容量，用 stats、events 做上线验收。
minutes: 45
---

## 一、先弄懂它是什么

把生产容器想成车间里的工位：每个工位要有水电配额，不能一个工位把全厂电力占满；要有值班规则，交班时人不在要自动补位；要有巡检，工位人在但设备转不转得动要看体检；还要有产量记录，出问题能回溯。容器上线前要把配额、值班、巡检、记录四件事配齐，而不是本地能跑就推上生产。

一句话定义：本章讲单机容器上生产前的配置项：CPU 与内存限额及预留、重启策略选择、健康检查与依赖条件、日志容量控制，以及用 stats 和 events 做运行观测与上线前验收。边界：退出码 137/143 的含义在第 8 章讲过，安全加固在第 14 章，本章不重复。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| cgroup 限额 | 内核给进程组设定 CPU、内存、进程数等用量上限 |
| limits | 资源硬上限，超过内存上限会被回收，超过 CPU 会被限流 |
| reservations | 资源预留，调度时保证的最小额度，不强制封顶 |
| 重启策略 | 容器退出后是否自动拉起，可选 no、on-failure、always、unless-stopped |
| 健康检查 | 定期在容器内执行探针命令，判定服务是否真的可用 |
| 日志容量 | 本地日志保留的大小与份数上限，防止写满磁盘 |
| 可观测 | 通过指标、日志、事件掌握服务运行状态，而不是靠人工登录查看 |
| 可写层 | 容器启动后在镜像层之上加的一层，容器删除后其上数据随之丢失 |

## 二、动手：配齐限额、策略、探针与日志

**Step 1｜配置资源限额与预留**

为什么要限额：不设上限，一个内存泄漏或流量尖峰的容器可以吃光宿主内存，连累同机其他服务。`--memory` 是内存硬上限，`--cpus` 限制可用 CPU 核数；compose 里 `deploy.resources.limits` 对应硬上限，`reservations` 对应预留额度。超内存会被回收（退出码含义见第 8 章），超 CPU 表现为被限流、响应抖动。

```bash
docker run -d --name app \
  --memory 512m --memory-swap 512m --cpus 1 \
  app:1.0
# 预期：内存上限 512m，不额外给 swap，最多用 1 核 CPU
```

```yaml
# compose 片段
services:
  app:
    image: registry.example.com/app:1.0
    deploy:
      resources:
        limits:
          cpus: "1"
          memory: 512m
        reservations:
          memory: 256m
```

```bash
docker stats --no-stream
# 预期：一次性打印各容器 CPU、内存占用与限额，核对是否逼近上限
```

`--memory-swap` 设成与 `--memory` 相同表示禁用 swap；留得更大，容器可把数据换出到磁盘，延迟上升。Java 类运行时不要写死堆大小，按容器内存比例配置，避免堆与容器限额不一致。

**Step 2｜选对重启策略**

为什么要分清策略：容器崩溃后是否自动拉起，取决于 restart 策略。`no` 不重启，是默认值；`on-failure` 只在非零退出时重启；`always` 无论退出原因都重启；`unless-stopped` 自动拉起，但被手动停止后不再反复重启。

```bash
docker run -d --name app --restart unless-stopped app:1.0
# 预期：崩溃自动拉起；手动 docker stop 后不会被反复重启
```

```yaml
# compose 片段
services:
  app:
    restart: unless-stopped
```

测试阶段把策略设为 `no`，避免错误被自动重启掩盖、看不到真实退出日志。`always` 会把反复崩溃的容器藏在重启循环里；排障时先临时改成 `no` 观察退出码与日志，确认修复后再恢复生产策略。

**Step 3｜配健康检查与依赖条件**

为什么要探针与依赖配合：容器 Up 只代表主进程在跑，不代表接口可用。健康检查定期执行探针；在 compose 里被依赖方配好 healthcheck 后，下游用 `condition: service_healthy` 等待其真正就绪，而不是只等容器启动。

```yaml
services:
  db:
    image: postgres:16
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres"]
      interval: 10s
      retries: 5
      start_period: 20s
  api:
    image: registry.example.com/app:1.0
    depends_on:
      db:
        condition: service_healthy
```

```bash
docker inspect app --format '{{.State.Health.Status}}'
# 预期：healthy 为通过探针；unhealthy 时再看 health log 里的探针输出
```

`start_period` 给慢启动应用留缓冲，没配时启动阶段就计入失败次数。单机健康检查只报状态，不会自动重启容器；下游是否接流量、副本是否重建，要靠编排层处置。

**Step 4｜控制日志驱动与容量**

为什么限日志：默认 json-file 不限制大小时，日志会一直追加到 `/var/lib/docker`，写满磁盘后同机所有容器都受影响。按单文件大小和保留份数配轮转；生产上更推荐应用把日志写到 stdout，由外部采集器收走，容器本地只留少量。

```bash
docker run -d --name app \
  --log-driver json-file \
  --log-opt max-size=50m --log-opt max-file=3 \
  app:1.0
```

```yaml
# compose 片段
services:
  app:
    logging:
      driver: json-file
      options:
        max-size: "50m"
        max-file: "3"
```

改全局 daemon.json 后只对新容器生效，已有容器要重建才套用。日志写进容器内文件的应用，`docker logs` 读不到；先确认日志走 stdout，再谈容量限制与采集。

**Step 5｜上线前用 stats 与 events 做观测验收**

为什么要观测验收：本地跑通不代表生产稳定。上线前用 `docker stats` 看稳态资源占用，用 `docker events` 观察一段时间内的生命周期事件，确认没有反复 die、重启次数稳定，再把服务交给流量。

```bash
docker stats --no-stream
# 预期：稳态下内存与 CPU 距离限额有余量；逼近限额先查泄漏或调大额度
docker events --filter container=app --since "10min ago"
# 预期：观察 10min 内事件；反复 die 紧跟 start 说明存在重启循环
```

观测时一并核对：端口只绑在需要的地址上，持久数据放在命名卷或绑定挂载里，时区与字符集环境变量已设置。`RestartCount` 与 unhealthy 状态应纳入监控，出现增长或连续失败先摘流量排查。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 退出码 137、OOMKilled 为 true | 内存超过 limits 被内核回收 | `docker stats --no-stream` 看内存占用，查泄漏或调大限额 |
| CPU 没跑满但响应抖动 | 被 cpus 限额限流 | `docker stats` 看 CPU 百分比，核对限额与实际负载 |
| 崩溃后容器没被拉起 | 重启策略为 no，或 on-failure 未命中 | inspect 读 `HostConfig.RestartPolicy`，对照四种策略差别 |
| 宿主机重启后服务全挂 | 未配 unless-stopped 或 always | 检查重启策略与开机自启，核对本机重启后的容器状态 |
| 磁盘被日志写满 | 未配 max-size，本地日志无限增长 | inspect 查 log-opts，给新容器配大小与份数上限 |
| 进程活着但流量打不通 | 未配探针，或探针失败未被发现 | 读 `State.Health.Status` 与 health log，核对探针端口与命令 |

## 四、五个坑

1. **不设内存限额，放任单容器吃内存**：没有 `--memory` 上限，泄漏或流量尖峰可以吃光宿主内存，连累同机服务。后果是整机 OOM、连环重启；每个服务都要配内存与 CPU 限额，并监控逼近限额的容器。
2. **用 always 策略掩盖启动即崩**：启动命令或配置有问题时，always 会把崩溃容器反复拉起，错误藏在重启循环里。后果是看不到真实退出日志；排障期先设 `no`，确认修复后再恢复生产策略。
3. **应用配置里依赖 localhost**：容器内 `127.0.0.1` 指向容器自己，不是宿主或其他容器。后果是应用连不上数据库或缓存；跨服务访问用自定义网络内的服务名，外部宿主地址另走宿主地址。
4. **不设时区与字符集**：容器默认时区与编码可能和预期不一致。后果是日志时间错位、中文乱码；按环境设置时区与 UTF-8 字符集变量，并在日志里核对时间戳。
5. **把持久数据写在容器可写层**：数据留在容器层，重建或删除容器后随之丢失，可写层写入性能也较差。后果是数据不可恢复；持久数据放命名卷或绑定挂载，重要数据先备份卷。

## 五、检查清单

```text
[ ] 会用 --memory、--cpus 或 compose deploy.resources 配限额与预留，并用 stats 核对占用
[ ] 能区分 no、on-failure、always、unless-stopped 四种重启策略的差别，测试时先设 no
[ ] 会配 healthcheck 与 condition: service_healthy，理解单机探针不负责自动重启
[ ] 给本地日志配了 max-size 与 max-file，或确认日志走 stdout 由采集器收走
[ ] 上线前用 stats 看稳态余量，用 events 观察是否存在重启循环
[ ] 知道容器内 127.0.0.1 是自己，跨服务访问走网络内服务名
[ ] 持久数据放在卷或绑定挂载，不依赖容器可写层保留数据
[ ] 练习目录独立，敢重建容器验证限额、策略与日志配置是否生效
```
