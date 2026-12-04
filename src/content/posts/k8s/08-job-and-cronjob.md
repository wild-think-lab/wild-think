---
title: Job 与 CronJob：批处理任务在 K8s 上的正确写法
description: 批处理任务：完成数并发数与重试上限语义，重启策略约束，并发策略与截止时间，时区错过调度，日志成功判定。
date: 2023-02-11
tags: [Kubernetes,自动化,调度]
---

### 起因：批处理任务写成常驻 Deployment，跑一次还一直挂着

在 K8s 上跑定时或一次性任务，常被写成常驻服务，容器执行完不退出，或失败反复重启却没有成功判定。搞不清完成数与并发数怎么配、重试由谁控制、CronJob 错过调度怎么补偿，任务要么跑重复，要么静默失败。本篇讲清 Job 并发重试语义、重启策略限制，以及 CronJob 并发策略、截止时间、时区与暂停调度，最后看日志与成功判定。

### Job：completions、parallelism 与 backoffLimit

Job 负责跑完指定次数就结束。`completions` 是需要成功完成的任务总数，`parallelism` 是同时运行的并发副本数，两者配合决定批量任务的铺开方式。单任务一次完成时 completions 为 1；分片处理时 completions 设总分片数，parallelism 控制并行度。`backoffLimit` 是失败重试次数，超过后 Job 标记为失败，不再无限拉起。

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: batch-import
spec:
  completions: 10
  parallelism: 2
  backoffLimit: 3
  template:
    spec:
      restartPolicy: OnFailure
      containers:
      - name: worker
        image: registry/importer:1.0
```

| 参数 | 含义 | 常见取值思路 |
| --- | --- | --- |
| completions | 需成功完成的总数 | 分片总数或 1 |
| parallelism | 并发运行副本数 | 按下游承受能力设定 |
| backoffLimit | 失败重试上限 | 短时可恢复故障给 2–3 次 |
| activeDeadlineSeconds | 单次 Job 最长运行时间 | 防止任务卡死长期占用 |

成功计数只认正常退出的副本；失败副本计入重试，不计入 completions。任务本身要保证幂等，重试或重复执行不会产生重复副作用。设置完成时限，避免死循环任务一直占资源。观察 Job 状态时区分仍在运行、重试中与已失败，不把 Pod 重启等同于任务成功。

### restartPolicy：只能 Never 或 OnFailure

Job 模板的重启策略只能取 `Never` 或 `OnFailure`，不能用 `Always`——那是常驻服务的策略。`OnFailure` 时同一 Pod 内容器失败后重启，`Never` 则失败后由 Job 新建 Pod 重试。选择取决于失败状态能否在原容器内恢复：依赖进程内临时状态选 Never 新建 Pod，可原地重试的轻量失败选 OnFailure。

```yaml
spec:
  template:
    spec:
      restartPolicy: Never
```

用 Always 会被校验拒绝，或行为不符合 Job 预期。退出码约定好：成功为 0，可重试错误与致命错误用不同非零码区分，便于外层判断重试是否有意义。容器内不要自己吞掉错误退出成功，否则 Job 误以为完成。重启策略与 backoffLimit 共同决定失败行为，两者配合设置而不是只靠其中一个。

### CronJob：并发策略与启动截止时间

CronJob 按时间表周期性创建 Job。`concurrencyPolicy` 控制上一次还没跑完时新一次怎么处理：`Allow` 允许并发，`Forbid` 跳过本次等上一轮结束，`Replace` 直接替换旧的运行实例。`startingDeadlineSeconds` 设定错过调度后还允许补跑的时间窗口，超过窗口则本轮不补。

```yaml
apiVersion: batch/v1
kind: CronJob
metadata:
  name: report-hourly
spec:
  schedule: "0 * * * *"
  concurrencyPolicy: Forbid
  startingDeadlineSeconds: 200
  jobTemplate:
    spec:
      template:
        spec:
          restartPolicy: OnFailure
          containers:
          - name: report
            image: registry/report:1.0
```

三种策略各有适用：Allow 允许新旧实例同时跑，适合互不干扰的只读任务；Forbid 跳过新的一轮，适合不能重复执行的报表；Replace 终止旧实例换新，适合只保留最新一次结果的任务。

并发策略按任务幂等性选：可重复执行才考虑 Allow，有写副作用优先 Forbid 或 Replace。截止时间防止控制器恢复后一次性补跑大量积压任务。定时任务要记录每次运行的起止与结果，方便发现哪一轮被跳过。

### 时区、错过调度与 suspend

CronJob 时间表默认按集群节点时区解释，跨时区部署要显式指定时区字段，避免凌晨任务在错误时间触发。控制器短暂挂起或节点不可达时，错过的调度在恢复后按截止时间决定是否补跑；`suspend: true` 暂停后续创建，已运行的 Job 不受影响，恢复后继续按计划执行。

```yaml
spec:
  schedule: "30 2 * * *"
  timeZone: "Asia/Shanghai"
  suspend: false
```

维护窗口前临时 suspend，结束后恢复，不要删除 CronJob 来暂停任务。错过一轮不等于数据缺失，关键补偿在任务自身对账，而不是依赖控制器补跑。时区变更、夏令时环境下核对一次触发时刻，确认与业务预期一致。长期失败的 CronJob 要能告警，而不是被静默跳过。

### 日志与成功判定

任务跑完用 `kubectl wait` 等待 Job 完成状态，再看退出结果；成功判定以 Job 的完成条件为准，不只看 Pod 是否还在。日志按任务实例留存，失败时先看容器输出定位是重试可恢复还是致命错误。CronJob 每次新建 Job，名字带时间戳，按时间检索对应运行记录。

```bash
# 等待 Job 成功完成，超时后退出非零
kubectl wait --for=condition=complete job/batch-import --timeout=5m
# 查看失败原因与最近日志
kubectl logs job/batch-import --tail=200
kubectl describe job batch-import
```

判定成功前确认业务结果落地，而不是进程退出 0 就算数；关键写入最好有产出校验。反复重试的任务查下游依赖、配置与资源限制，而不是一味放大 backoffLimit。批处理任务的可观测性包括运行次数、成功失败率、耗时与跳过轮次，纳入常规巡检。

任务成功判定除了退出码，还要核对业务产出是否落地；批处理写入有副作用时，失败重试必须幂等，避免重复订单或重复导入。Job 完成后清理临时资源与中间产物，CronJob 限制保留的历史 Job 数量，避免堆积大量失败副本。日志按任务实例归档，排查时先定位对应时间戳的 Job，再看容器输出与下游记录。

CronJob 错过调度是否补跑受截止时间约束，控制器恢复后只在窗口内补建任务；关键补偿在任务内部对账，不依赖定时重跑。时区显式配置后核对触发时刻，避免跨时区环境偏差。

任务镜像只包含运行所需，配置与参数通过环境变量注入，失败日志保留足够排查信息。

批处理任务的资源请求按负载设定，避免过大挤占集群，也避免过小导致任务超时。

### 本章要点

- completions 定总数、parallelism 定并发、backoffLimit 定重试上限，任务保持幂等。
- Job 重启策略只能 Never 或 OnFailure，退出码区分可重试与致命错误。
- CronJob 并发策略 Allow/Forbid/Replace 按幂等性选择，截止时间控制积压补跑。
- 显式指定时区，suspend 暂停不删任务，错过补偿靠任务自身对账。
- 用 wait 等待完成条件，日志按实例留存，成功以业务结果落地为准。
