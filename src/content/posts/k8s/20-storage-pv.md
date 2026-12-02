---
title: 探针与优雅停机：readiness、liveness 与 preStop
description: readiness 摘流量、liveness 重启、startup 扛慢启动，preStop 宽限与探针指错依赖的反例。
date: 2025-04-09
tags: [探针, 健康检查, 滚动发布, 优雅停机]
---

### 起因：一次滚动更新，用户侧连续几十秒 502

下午发一个小版本，三个副本逐个替换。发布期间监控页面上 502 持续了大约四十秒，新 Pod 起来了但一直不接流量，旧 Pod 被一个个换下，中间出现了空档。回滚之后我去翻 Pod 描述，发现新容器里进程已经在监听端口，但 readiness 探针没配，K8s 不知道它能不能对外服务；旧 Pod 收到退出信号后立刻被摘，在途连接还没处理完就断了。这类问题表面看是"发布抖动"，拆开看是三件事没分清：健康状态怎么上报、慢启动怎么保护、退出前留多少时间。

### 三种探针各管一件事

K8s 给一个容器配三类探针，语义完全不同，混用是最常见的事故来源。

- readinessProbe（就绪探针）：失败只把 Pod 从 Service 后端摘掉，不重启容器。流量不再进来，容器本身继续跑，等探针恢复再重新挂回后端。
- livenessProbe（存活探针）：失败会触发 kubelet 重启容器。这是破坏性动作，判定必须保守。
- startupProbe（启动探针）：专门保护慢启动的应用，在它成功之前，liveness 和 readiness 都不参与判定。Java、Go 里做预热、加载缓存的服务，冷启动几十秒很正常，没有 startupProbe 时 liveness 很容易在启动阶段就误杀。

判断依据很直接：探针失败后你希望系统做什么动作？摘流量用 readiness，重启用 liveness，扛过启动期用 startup。一个探针只回答一个问题，不要在 liveness 里顺带检查业务依赖。

```yaml
readinessProbe:
  httpGet:
    path: /readyz
    port: 8080
  periodSeconds: 10
  timeoutSeconds: 2
  failureThreshold: 3
livenessProbe:
  httpGet:
    path: /livez
    port: 8080
  periodSeconds: 10
  timeoutSeconds: 2
  failureThreshold: 3
startupProbe:
  httpGet:
    path: /livez
    port: 8080
  periodSeconds: 5
  failureThreshold: 30
```

startupProbe 的 failureThreshold 乘以 periodSeconds 就是留给冷启动的总窗口，上面这组参数给了 150 秒。窗口内启动成功就交给后面两个探针接管。怎么验证生效：`kubectl describe pod <name>` 里能看到三个探针的最近探测结果，启动阶段 liveness 一栏不会出现 restart 计数异常增长。

### 探针的时间账：几个参数怎么凑出容错窗口

探针不是"配了路径就行"，几个时间参数决定了多快判死：

- initialDelaySeconds：容器启动后等多久再开始探测。有 startupProbe 时这个参数基本可以不用，交给启动探针。
- periodSeconds：两次探测的间隔，默认 10 秒。
- timeoutSeconds：单次探测超时时间，默认 1 秒。慢查询、GC 停顿期间 1 秒太紧，一次慢响应就被判死。
- failureThreshold：连续失败几次才判定失败，默认 3 次；readiness 连续成功 threshold 次后恢复就绪。

一次 liveness 判死的最坏耗时约等于 `periodSeconds × failureThreshold + timeoutSeconds`。按默认值算，约 31 秒才重启一次；把 period 调成 2 秒、threshold 调成 1，就是 3 秒判死，抖动窗口里一次 GC 就能连环重启。怎么验证生效：压测或重启观察 `kubectl get pod -w`，看探针失败到重启之间的间隔是否符合你设的时间账，而不是几秒内反复 CrashLoopBackOff。

### preStop 与终止宽限：退出前到底留了多少时间

Pod 被删除或滚动更新换下时，kubelet 先发 SIGTERM，然后进入终止倒计时；倒计时结束还没退出，才发 SIGKILL 强杀。这个倒计时由 `terminationGracePeriodSeconds` 控制，默认 30 秒。

`preStop` 生命周期钩子在 SIGTERM 之前执行，典型用途是先让 Pod 从负载均衡、注册中心摘下来，留几秒让在途连接走完，再收到退出信号直接退出。只配 preStop 里的 `sleep 10`，价值在于：Service 的端点更新和健康检查摘流都有传播延迟，先睡一会儿，确保新流量不再路由进来，再退出处理存量请求。

```yaml
lifecycle:
  preStop:
    exec:
      command: ["sh", "-c", "sleep 10"]
terminationGracePeriodSeconds: 30
```

宽限时间必须大于 preStop 等待时间加上应用优雅关闭的耗时。应用自己关闭要 15 秒、preStop 睡 10 秒，宽限给到 30 秒才留得出余量；宽限设成 5 秒，preStop 还没睡完就被 SIGKILL，在途请求全断。怎么验证生效：`kubectl delete pod` 后观察容器终止时长，`kubectl describe pod` 的 Events 里能看到 Killing 与 grace period 记录，确认退出流程跑满了约定时间而不是被秒杀。

### 反例：liveness 指错依赖，一次抖动放大成连环重启

最典型的错误配置：liveness 探针去连数据库或下游 RPC。依赖服务抖两秒，探针连续失败，容器被重启；重启期间连接池重建、缓存预热，又增加负载，依赖压力更大，下一轮探针再失败，几轮之后整组 Pod 连环重启，局部小故障被放大成全站不可用。

正确的分工是：liveness 只查本地进程是否卡死（本地自检、端口是否监听、关键线程是否存活），不经过网络；依赖健康度交给 readiness——依赖不通时摘流量，等依赖恢复再接流量，不触发重启。另外探针不要只验返回 200 就完事，`/livez` 和 `/readyz` 后端实现也要分开：livez 快而轻，readyz 才检查下游连通性。

### 判断表：探针配置怎么取舍

| 场景 | 该配什么 | 别这么用 |
| --- | --- | --- |
| 依赖数据库、下游 RPC 的业务接口 | readiness 检查依赖，失败摘流量 | 把依赖检查放进 liveness 触发重启 |
| 冷启动几十秒的 Java、预热服务 | startupProbe 设足失败窗口 | 用大 initialDelaySeconds 硬等，期间 liveness 误杀 |
| 收到 SIGTERM 后需要排空在途连接 | preStop 摘流等待，宽限大于关闭耗时 | 直接退出，不做任何摘流等待 |
| 本地进程卡死但端口还在监听 | liveness 做本地关键线程自检 | 只探端口连通就判定存活 |
| 探针偶尔慢响应（GC、排队） | 放宽 timeoutSeconds 与 failureThreshold | period 2 秒、threshold 1 秒快速判死 |

### 本章要点

- readiness 失败只摘流量不重启，liveness 失败才重启，两者语义不能互换；摘流问题交给 readiness，重启动作必须保守。
- startupProbe 用来扛慢启动，窗口由 failureThreshold 乘 periodSeconds 算出；慢启动应用没有启动探针，liveness 极易在启动阶段误杀。
- 判死耗时按 periodSeconds、failureThreshold、timeoutSeconds 算账；参数越激进，一次 GC 或排队抖动就越容易演变成连环重启。
- preStop 在 SIGTERM 之前摘流等待，terminationGracePeriodSeconds 必须覆盖 preStop 等待加应用关闭耗时；宽限不够等于没有优雅停机。
- liveness 不查网络依赖，依赖抖动只摘流量不重启；把依赖放进 liveness，会把局部故障放大成整组 Pod 连环重启。
