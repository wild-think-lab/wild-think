---
title: 滚动更新参数：maxSurge、maxUnavailable 怎么配
description: maxSurge、maxUnavailable 怎么取舍，minReadySeconds 配探针，卡住怎么判定与回滚。
date: 2026-09-15
tags: [滚动发布, 部署策略, 副本管理, 回滚]
---

### 起因：一次发布卡住，新副本起不来，旧副本被逐个换下

傍晚发一个新版本，ReplicaSet 滚到一半卡住：新 Pod 一直 NotReady，旧副本被逐步替换，available 副本往下掉，监控开始报警。当时第一反应是回滚，但没人说得清滚动规则到底允许掉几个副本、卡住多久会被判失败。这类事故的根子不在应用，而在 Deployment 的滚动参数没配过——默认值在副本数少时很容易把发布变成缩容。集群版本升级的顺序与回退边界另写一篇，这一篇只讲工作负载本身的滚动更新参数怎么定。

### rollingUpdate 的两个核心参数

Deployment 的 `strategy.type` 默认是 `RollingUpdate`，下面 `rollingUpdate` 控制替换节奏：

- `maxSurge`：滚动期间允许比期望副本数多出来的副本数，可以是绝对值或百分比。
- `maxUnavailable`：滚动期间允许处于不可用状态的副本数，可以是绝对值或百分比。

两者一起决定"边加边换"还是"先加后换"。`maxUnavailable: 0` 表示任何时刻可用副本数不低于期望值，必须先把新副本跑起来、就绪之后再替换旧副本，代价是发布期间集群里多占一份资源；`maxSurge: 0` 表示不允许多出副本，只能先减后加，发布中间天然有容量空档。

```yaml
spec:
  replicas: 3
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  minReadySeconds: 10
  progressDeadlineSeconds: 600
  template:
    metadata:
      labels:
        app: api
    spec:
      containers:
      - name: api
        image: api:1.4.0
```

怎么验证生效：发布过程中 `kubectl get deploy <name>` 看 READY 副本数，配合 `kubectl rollout status deploy/<name>` 观察新旧 ReplicaSet 的替换顺序，确认是先起新副本再摘旧副本，而不是先缩旧副本。

### 百分比与绝对值：副本数少时怎么取舍

百分比参数在副本数少的时候要小心取整。`maxSurge: 25%`、4 个副本时四舍五入出 1 个；但只有 2 个副本时，25% 不足 1 个，调度器按向上取整处理，行为并不直观。副本数少时建议直接写绝对值，把数字意图写死，避免环境一变副本数就变、发布节奏跟着变。

`maxUnavailable` 的取值要结合容量判断。多副本、前端服务扛得住短时间掉一台，可以给 1；副本总数只有 2、或者服务对可用性极敏感，就配 0，用多占一份资源换"不掉可用副本"。反过来 `maxSurge` 写太大，发布瞬间多起一堆 Pod，节点资源不够会让新副本 Pending，发布一样卡住。怎么验证生效：对照 `kubectl describe deploy` 里的滚动事件，看 Surge 出来的副本数和不可用副本数是否落在配置范围内。

### minReadySeconds：什么时候才算真正准备好

探针通过只代表一次检查成功，`minReadySeconds` 要求新副本连续就绪满这个时长，才被视为可用并参与后续替换。没配这个参数，一个刚启动、内存还在涨、连接池没建完的 Pod 探针一绿就被挂上流量，前端表现为新副本接流量后短暂报错。

`minReadySeconds` 必须和探针配合看：readiness 探针负责"能不能服务"，minReadySeconds 负责"稳定了多久"。两者都满足，Deployment 才认为副本 ready，继续滚下一个。关键服务给 10 到 30 秒的稳定观察期；纯静态、无状态的接口可以压到 0。怎么验证生效：`kubectl describe pod <new-pod>` 里 Conditions 的 Ready 切换时间，与探针首次成功时间相减，差值应接近你设的 minReadySeconds。

### progressDeadlineSeconds：卡住多久判失败，卡住怎么回滚

`progressDeadlineSeconds` 是发布卡住的判定时限：超过这段时间 ReplicaSet 还没达到期望就绪副本数，Deployment 状态置为 Progressing 失败，事件里写出 progress deadline exceeded。注意它只标记卡住，不会自动回滚，需要人工或流水线触发 `rollout undo`。

发布卡住先按顺序看：新 Pod 卡在哪个阶段（Pending、ContainerCreating、CrashLoopBackOff、NotReady），探针失败原因是什么，资源配额或节点容量是否够。确认是本次变更引入的问题，直接回滚到上一个 ReplicaSet，再排查根因。

```bash
kubectl rollout status deploy/api
kubectl rollout history deploy/api
kubectl rollout undo deploy/api
```

怎么验证生效：故意制造一次镜像错误发布，观察超过 progressDeadlineSeconds 后 Deployment 事件与状态变化；回滚后 `kubectl rollout status` 显示成功，旧 ReplicaSet 副本恢复。

### 判断表：滚动参数怎么配

| 情况 | 推荐配置 | 别这么用 |
| --- | --- | --- |
| 副本少、可用性敏感的核心服务 | maxUnavailable: 0，先起新再换旧 | 允许中途掉可用副本 |
| 副本数 2 到 3 的小服务 | 写绝对值，不写百分比取整 | 用小百分比，取整行为不直观 |
| 启动后需要预热、连接池重建 | minReadySeconds 给 10 到 30 秒 | 探针一绿就接流量 |
| 节点资源紧张、多副本空间有限 | maxSurge 收小，分批替换 | surge 写大，新副本 Pending 卡死 |
| 发布长时间不就绪 | 设 progressDeadlineSeconds，超时即人工回滚 | 不设时限，卡在中间状态无人发现 |

### 本章要点

- maxSurge 控制多出来多少副本，maxUnavailable 控制能挂掉多少副本；两者决定发布是先加后换还是先减后加。
- 副本数少时用绝对值写滚动参数，百分比取整在小副本集上行为不直观，环境变化后节奏会跟着变。
- minReadySeconds 是就绪后的稳定观察期，必须和 readiness 探针配合；探针只回答一次成功，稳定时长由它补。
- progressDeadlineSeconds 只负责标记发布卡住，不会自动回滚；超时后先定位卡在哪一步，再 rollout undo 回到上一版。
- maxUnavailable: 0 的意义是任何时刻可用副本不低于期望值，用发布期多占一份资源换取不掉服务，副本越少越值得配。
