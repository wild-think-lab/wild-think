---
title: 第 12 章 · 容器生产实践：资源、重启与可观测
module: 进阶篇
summary: 配齐资源限额、重启策略、探针与日志容量，用 stats、events 做上线验收。
minutes: 45
---

## 一、先弄懂它是什么

把生产容器想成车间工位：每个工位要有水电配额，不能一个工位占满全厂电力；要有值班规则、巡检与产量记录。容器上线前要把配额、值班、巡检、记录四件事配齐，而不是本地能跑就推上生产。本章讲单机容器上生产前的配置项：CPU 与内存限额及预留、重启策略选择、健康检查与依赖条件、日志容量控制，以及用 stats 和 events 做运行观测与上线前验收。退出码含义与安全加固另有章节，本章不重复。

### cgroup 限额与预留

cgroup 限额是内核给进程组设定的 CPU、内存、进程数等用量上限。limits 是资源硬上限：超过内存上限会被内核回收，超过 CPU 表现为被限流、响应抖动。reservations 是资源预留，调度时保证的最小额度，不强制封顶。不设上限，一个内存泄漏或流量尖峰的容器可以吃光宿主内存，连累同机其他服务；每个服务都要配内存与 CPU 限额，并监控逼近限额的容器。

### 四种重启策略差异

容器崩溃后是否自动拉起，取决于 restart 策略。no 不重启，是默认值；on-failure 只在非零退出时重启；always 无论退出原因都重启；unless-stopped 自动拉起，但被手动停止后不再反复重启。测试阶段把策略设为 no，避免错误被自动重启掩盖、看不到真实退出日志；always 会把反复崩溃的容器藏在重启循环里，排障时先临时改成 no 观察退出码与日志，确认修复后再恢复生产策略。

### 健康检查与依赖就绪

容器 Up 只代表主进程在跑，不代表接口可用。健康检查定期在容器内执行探针命令，判定服务是否真的可用。compose 里被依赖方配好 healthcheck 后，下游用 condition: service_healthy 等待其真正就绪，而不是只等容器启动。start_period 给慢启动应用留缓冲，没配时启动阶段就计入失败次数。单机健康检查只报状态，不会自动重启容器；下游是否接流量、副本是否重建，要靠编排层处置。

### 日志驱动与容量

默认 json-file 不限制大小时，日志会一直追加到宿主 Docker 目录，写满磁盘后同机所有容器都受影响。按单文件大小和保留份数配轮转；生产上更推荐应用把日志写到 stdout，由外部采集器收走，容器本地只留少量。改全局 daemon.json 后只对新容器生效，已有容器要重建才套用。日志写进容器内文件的应用，docker logs 读不到；先确认日志走 stdout，再谈容量限制与采集。

### 运行观测：stats、events 与 cAdvisor

本地跑通不代表生产稳定。docker stats 看稳态资源占用，一次性或持续打印各容器 CPU、内存占用与限额；docker events 观察一段时间内的生命周期事件，确认没有反复 die、重启次数稳定。cAdvisor 是常驻采集器，把多容器指标聚合成时序数据供面板查看；stats 是命令行即时快照，cAdvisor 是持续指标采集，两者层次不同。RestartCount 与 unhealthy 状态应纳入监控，出现增长或连续失败先摘流量排查。

### 可写层与生产数据边界

可写层是容器启动后在镜像层之上加的一层，容器删除后其上数据随之丢失，写入性能也较差。持久数据应放在命名卷或绑定挂载里，重要数据先备份卷。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| cgroup 限额 | 内核给进程组设定 CPU、内存、进程数等用量上限 |
| limits | 资源硬上限，超内存被回收，超 CPU 被限流 |
| reservations | 资源预留，调度保证的最小额度，不强制封顶 |
| 重启策略 | 容器退出后是否自动拉起的四种策略 |
| 健康检查 | 定期在容器内执行探针命令，判定服务是否可用 |
| 日志容量 | 本地日志保留大小与份数上限，防止写满磁盘 |
| cAdvisor | 常驻采集器，把多容器指标聚合成时序数据 |
| 可写层 | 镜像层之上的一层，容器删除后数据随之丢失 |

合格生产配置与本地能跑就上线的差别在限额、策略、探针、日志容量与观测验收：

- 合格：配内存 CPU 限额与预留，重启策略按场景选，探针等真正就绪，日志配轮转，上线前 stats/events 验收稳态。
- 不合格：不设内存上限，always 掩盖启动即崩，只等容器启动不等就绪，日志无限增长，靠人工登容器看状态。

**底线：每服务配限额并监控逼近上限；测试期重启策略设 no；下游等 service_healthy；日志走 stdout 或配 max-size/max-file；上线前看稳态余量与重启循环；持久数据放卷，不依赖可写层。**

## 二、动手：配齐限额、策略、探针与日志

1. 配置资源限额与预留：

不设上限，一个泄漏或尖峰容器可以吃光宿主内存。--memory 是内存硬上限，--cpus 限制可用 CPU 核数；compose 里 deploy.resources.limits 对应硬上限，reservations 对应预留额度。

```bash
docker run -d --name app \
  --memory 512m --memory-swap 512m --cpus 1 \
  app:1.0
# 预期：内存上限 512m，不额外给 swap，最多用 1 核 CPU
```

```yaml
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

--memory-swap 设成与 --memory 相同表示禁用 swap；留得更大，容器可把数据换出到磁盘，延迟上升。Java 类运行时按容器内存比例配置堆大小，避免堆与容器限额不一致。

2. 选对重启策略：

容器崩溃后是否自动拉起取决于策略；no、on-failure、always、unless-stopped 各有适用场景。

```bash
docker run -d --name app --restart unless-stopped app:1.0
# 预期：崩溃自动拉起；手动 docker stop 后不会被反复重启
```

```yaml
services:
  app:
    restart: unless-stopped
```

测试阶段策略设为 no，避免错误被自动重启掩盖；排障期先观察退出码与日志，确认修复后再恢复生产策略。

3. 配健康检查与依赖条件：

容器 Up 不代表接口可用；被依赖方配好探针后，下游用 service_healthy 等待真正就绪。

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
# 预期：healthy 为通过探针；unhealthy 时再看 health log 探针输出
```

start_period 给慢启动应用留缓冲；单机探针只报状态，不负责自动重启。

4. 控制日志驱动与容量：

默认 json-file 不限制大小时日志一直追加，写满磁盘连累同机所有容器；按单文件大小和保留份数配轮转。

```bash
docker run -d --name app \
  --log-driver json-file \
  --log-opt max-size=50m --log-opt max-file=3 \
  app:1.0
```

```yaml
services:
  app:
    logging:
      driver: json-file
      options:
        max-size: "50m"
        max-file: "3"
```

改全局 daemon.json 后只对新容器生效，已有容器要重建才套用；先确认日志走 stdout，再谈容量限制与采集。

5. 上线前用 stats 与 events 做观测验收：

上线前看稳态资源占用，观察一段时间生命周期事件，确认没有反复 die、重启次数稳定，再把服务交给流量。

```bash
docker stats --no-stream
# 预期：稳态下内存与 CPU 距离限额有余量；逼近限额先查泄漏或调大额度
docker events --filter container=app --since "10min ago"
# 预期：观察 10min 内事件；反复 die 紧跟 start 说明存在重启循环
```

观测时一并核对：端口只绑在需要的地址上，持久数据放卷，时区与字符集环境变量已设置。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| OOMKilled 为 true 退出码 137 | 内存超过 limits 被内核回收 | stats 看内存占用，查泄漏或调大限额 |
| CPU 没跑满但响应抖动 | 被 cpus 限额限流 | stats 看 CPU 百分比，核对限额与实际负载 |
| 崩溃后容器没被拉起 | 重启策略为 no，或 on-failure 未命中 | inspect 读 RestartPolicy，对照四种策略差别 |
| 宿主机重启后服务全挂 | 未配 unless-stopped 或 always | 检查重启策略与开机自启，核对重启后状态 |
| 磁盘被日志写满 | 未配 max-size，本地日志无限增长 | inspect 查 log-opts，给新容器配大小与份数上限 |
| 进程活着但流量打不通 | 未配探针，或探针失败未被发现 | 读 Health.Status 与 health log，核对探针端口命令 |
| 稳态内存逼近上限 | 泄漏或额度偏小 | stats 对照限额，查对象分配与缓存 |

## 四、五个坑

1. **不设内存限额放任单容器吃内存**
   现象：泄漏或尖峰吃光宿主内存，整机 OOM、同机服务连环重启。
   原因：没有 --memory 上限，单容器可挤占全部宿主资源。
   怎么避免：每个服务配内存与 CPU 限额，监控逼近限额的容器。

2. **用 always 策略掩盖启动即崩**
   现象：崩溃容器被反复拉起，真实退出日志藏在重启循环里看不到。
   原因：always 无论退出原因都重启，把启动命令或配置问题藏住。
   怎么避免：排障期先设 no 观察退出码与日志，确认修复后再恢复生产策略。

3. **应用配置里依赖 localhost**
   现象：容器内连不上数据库或缓存。
   原因：容器内 127.0.0.1 指向容器自己，不是宿主或其他容器。
   怎么避免：跨服务访问用自定义网络内服务名，外部宿主地址另走宿主地址。

4. **不设时区与字符集**
   现象：日志时间错位、中文乱码。
   原因：容器默认时区与编码可能和预期不一致。
   怎么避免：按环境设置时区与 UTF-8 字符集变量，并在日志里核对时间戳。

5. **把持久数据写在容器可写层**
   现象：重建或删除容器后数据不可恢复，可写层写入性能也差。
   原因：数据留在容器层，未落到命名卷或绑定挂载。
   怎么避免：持久数据放卷或绑定挂载，重要数据先备份卷。

## 五、检查清单

```text
[ ] 会用 --memory、--cpus 或 compose deploy.resources 配限额与预留，并用 stats 核对占用
[ ] 能区分 no、on-failure、always、unless-stopped 四种重启策略差别，测试时先设 no
[ ] 会配 healthcheck 与 condition: service_healthy，理解单机探针不负责自动重启
[ ] 给本地日志配了 max-size 与 max-file，或确认日志走 stdout 由采集器收走
[ ] 上线前用 stats 看稳态余量，用 events 观察是否存在重启循环
[ ] 知道容器内 127.0.0.1 是自己，跨服务访问走网络内服务名
[ ] 持久数据放在卷或绑定挂载，不依赖容器可写层保留数据
[ ] 时区与字符集环境变量已按环境设置，日志时间戳核对无误
[ ] 区分 stats 即时快照与 cAdvisor 持续指标采集的层次
[ ] 练习目录独立，敢重建容器验证限额、策略与日志配置是否生效
```
