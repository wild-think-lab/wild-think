---
title: 第 2 章 · Pod 与工作负载：Deployment、StatefulSet、DaemonSet
module: 入门篇
summary: 理清工作负载三层管理关系，分清各类控制器适用场景，会查看发布状态并回滚。
minutes: 35
---

## 一、先弄懂它是什么

把工作负载想成一条工厂管理链：Deployment 攥着编制，ReplicaSet 把人数补到编制数，Pod 是干活的工人；每层只管下一层。本章讲 Deployment、StatefulSet、DaemonSet，顺带说明 Job/CronJob 的完成语义。控制器不替你写业务代码，也不保证启动慢、探针配错时能顺利就绪。

### Deployment 与 ReplicaSet 版本链

Deployment 管 ReplicaSet，不直接管 Pod。每次改镜像或模板，Deployment 生成新 ReplicaSet，旧 ReplicaSet 逐步收缩；回滚就是切回旧 ReplicaSet。Pod 是最小调度单位，ReplicaSet 保证副本数，Deployment 声明副本数、镜像并负责滚动更新与回滚。

### rollout 三命令与发布状态

`rollout status` 确认更新是否推进完成，卡住说明新副本没就绪；`rollout history` 列各 revision 与镜像；`rollout undo` 回滚，`--to-revision` 指定历史版本。发布完成以 status 打到 successfully rolled out、AVAILABLE 达 DESIRED 为准。

### StatefulSet 的稳定标识与有序扩缩

StatefulSet 为有状态服务提供稳定网络名（web-0、web-1）、稳定卷与有序启停，重建后仍挂回原来那块卷；副本间数据复制要应用自己完成。数据库、消息队列这类服务选 StatefulSet，而不是 Deployment。

### DaemonSet 节点全覆盖与容忍

DaemonSet 保证每个符合条件的节点跑一个 Pod，常用于日志采集、监控代理、节点级代理；新节点加入自动补一份。节点有污点或调度约束时，靠 tolerations 把 Pod 调度上去；它不维持固定副本数，副本数等于符合条件的节点数。

### Job 与 CronJob 的完成语义

Job 跑到指定数量 Pod 成功退出即完成，失败按策略重试；CronJob 按时间计划派生 Job，类似 crontab。长驻进程不该用 Job；定时任务、批处理才用 Job/CronJob，注意并发策略与历史 Job 保留数量。

### 选型判据与 maxSurge/maxUnavailable

无状态服务选 Deployment；有稳定身份与持久卷需求选 StatefulSet；每节点一份选 DaemonSet；一次性或定时任务选 Job/CronJob。滚动更新由 `maxSurge`（最多多出副本）与 `maxUnavailable`（最多不可用副本）控制，`maxUnavailable: 0` 保证更新期容量不减但要多预留资源。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| Pod | 最小调度单位，一个或几个容器共享网络、存储与生命周期，一般不手写 |
| ReplicaSet | 直接管 Pod 的控制器，保证任意时刻有指定数量 Pod 在运行 |
| Deployment | 管 ReplicaSet 的上层控制器，声明副本数与镜像，负责滚动更新与回滚 |
| StatefulSet | 为有状态服务提供稳定网络名、稳定存储与有序启停的控制器 |
| DaemonSet | 保证每个符合条件节点跑一个 Pod 的控制器，常用于采集与代理 |
| selector | 按标签条件圈定 Pod 范围，Deployment 与模板标签必须对得上 |
| rollout | Deployment 发布动作线，可查状态、看历史、回滚到旧版本 |
| maxSurge/maxUnavailable | 控制滚动更新期最多多出与最多不可用的副本数 |

合格选型与随手起 Pod 的差别在控制器匹配、版本链清楚、发布状态确认与选型边界：

- 合格：无状态用 Deployment、有状态用 StatefulSet、节点级用 DaemonSet，rollout status 确认完成。
- 不合格：绕过控制器手写 Pod，数据库塞进 Deployment，采集组件用固定副本 Deployment，改完镜像不看 status。

**底线：Deployment 管 RS、RS 管 Pod；发布以 AVAILABLE 达 DESIRED 为准；有状态选 StatefulSet、节点级选 DaemonSet；更新容量由 maxSurge 与 maxUnavailable 控制。**

## 二、动手：写第一个 Deployment 并看懂三层关系

1. 确认前提：当前命名空间与已有工作负载：

动手前先看清已有哪些控制器，避免名字冲突。

```bash
kubectl get deploy,rs,pods -n default
# 预期：列出 Deployment、ReplicaSet 与 Pod；空列表说明当前命名空间还没有工作负载
```

命令提示找不到资源类型时，先确认集群可连通，再核对拼写。

2. apply 一个完整 Deployment，声明三个副本：

副本数、镜像、端口、资源请求和标签一次写全，selector 与模板标签必须完全一致。

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: order-api
  namespace: default
spec:
  replicas: 3
  selector:
    matchLabels:
      app: order-api
  template:
    metadata:
      labels:
        app: order-api
    spec:
      containers:
      - name: api
        image: registry.example.com/order-api:1.4.2
        ports:
        - containerPort: 8080
        resources:
          requests:
            cpu: 100m
            memory: 128Mi
          limits:
            cpu: "1"
            memory: 512Mi
```

```bash
kubectl apply -f order-api.yaml
# 预期：deployment.apps/order-api created；等控制器补齐副本
```

selector 的 matchLabels 必须和 template.metadata.labels 完全一致，对不上时 apply 直接报错。

3. 顺着三层关系往下看：Deployment → ReplicaSet → Pod：

`-o wide` 能看到 Pod 落在哪台节点、拿到什么 IP。

```bash
kubectl get deploy order-api
# 预期：DESIRED 3、CURRENT 3、UP-TO-DATE 3、AVAILABLE 3；AVAILABLE 是真正接流量的数量
kubectl get pods -o wide
# 预期：列出三个 Pod 的 IP 与所在节点
```

Deployment 变动生成或更新 ReplicaSet，ReplicaSet 保证 Pod 数量；不要直接手写 Pod，没有控制器兜底，Pod 被删或节点故障后不会自动重建。

4. 滚动更新：改镜像，看状态、历史与回滚：

```bash
kubectl set image deploy/order-api api=registry.example.com/order-api:1.4.3
# 预期：旧 Pod 逐步终止、新 Pod 逐步就绪
kubectl rollout status deploy/order-api
# 预期：最后一行 successfully rolled out；卡住说明有新副本没就绪
kubectl rollout history deploy/order-api
# 预期：列出 revision 1、revision 2 与各自镜像
kubectl rollout undo deploy/order-api
# 预期：回滚到上一版本
```

新 Pod 一直不就绪，rollout status 会卡住；先读 Events 找原因。

5. 对照 StatefulSet、DaemonSet 的适用场景：

无状态、有状态、节点级三类负载分别对应 Deployment、StatefulSet、DaemonSet，按身份与卷需求选控制器。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| apply 报 selector 与模板标签不一致 | matchLabels 和 template.labels 没写一致 | 对照 YAML 两段标签，改成完全相同的键值再 apply |
| Deployment 的 AVAILABLE 长期少于 DESIRED | 新副本没通过就绪检查或资源不足 | get pods -o wide 看 READY，describe pod 读 Events |
| Pod 一直 Pending、Unschedulable | 节点资源不够或有调度约束 | describe pod Events 查 FailedScheduling，get nodes -o wide 看资源 |
| Pod 状态 ImagePullBackOff | 镜像名、tag 拼错或仓库没给凭据 | Events 看拉取失败消息，核对镜像地址与 imagePullSecret |
| Pod 反复重启、CrashLoopBackOff | 应用启动即退出，配置错或连不上依赖 | logs --previous 读上次崩溃日志，再看退出码 |
| rollout status 一直不结束 | 新副本不就绪，旧副本不敢全停 | 先 describe 新 Pod，修好就绪检查后更新继续推进 |
| 回滚后行为还是旧版本 | 回滚到的 revision 不对或配置残留 | rollout history 核对 revision，undo --to-revision 指定版本 |

## 四、五个坑

1. **绕过 Deployment 直接手写 Pod**
   现象：节点故障、Pod 被删后业务不补位，副本数也没人维持。
   原因：裸 Pod 没有控制器兜底，删除或节点异常后不会自动重建。
   怎么避免：正式负载一律交给 Deployment 这类控制器，临时验证镜像可用 kubectl run。

2. **把有状态数据库塞进 Deployment**
   现象：重建后 Pod 身份随机、卷对不上，数据连接错乱。
   原因：Deployment 的 Pod 名字随机、存储不固定，不满足有状态身份与持久卷要求。
   怎么避免：数据库、消息队列这类服务选 StatefulSet，配独立持久卷。

3. **每台节点都要一份的服务用 Deployment**
   现象：新增节点后采集或代理缺一份，监控出现空洞。
   原因：Deployment 维持固定副本数，不会随节点数自动补 Pod。
   怎么避免：节点级组件用 DaemonSet，由控制器按符合条件的节点全覆盖。

4. **改完镜像不看 rollout status 就宣布发布完成**
   现象：控制器还在逐步替换，新副本没就绪时误以为已经全量。
   原因：发布是否完成要看 AVAILABLE 达 DESIRED，而不是命令是否返回。
   怎么避免：每次发布固定跑 rollout status，看到 successfully rolled out 再往下走。

5. **以为三个副本挂一个也能照常滚动**
   现象：峰值时容量不足，更新期间可用副本更少，业务被打满。
   原因：单实例扛不住峰值，滚动更新期可用副本还会进一步减少。
   怎么避免：按峰值容量留副本余量；需要更新期容量不减就设 maxUnavailable: 0 并多预留资源。

## 五、检查清单

```text
[ ] 能说清 Deployment 管 ReplicaSet、ReplicaSet 管 Pod，Pod 是最小调度单位
[ ] 知道正式负载不直接手写 Pod，裸 Pod 被删后不会自动重建
[ ] 能写出完整 Deployment YAML，selector 与模板标签保持一致并成功 apply
[ ] 会用 get deploy、get rs、get pods -o wide 依次核对三层对象、节点与 Pod IP
[ ] 会用 rollout status 确认更新完成，history 看版本，undo 回滚到指定 revision
[ ] 会 describe 控制器与 Pod，Events 按倒序从最后几条读起
[ ] 能按 FailedScheduling、ImagePullBackOff、CrashLoopBackOff、Unschedulable 对上大致根因
[ ] 分得清 Deployment、StatefulSet、DaemonSet 与 Job/CronJob 各自适合的场景
[ ] 理解 maxSurge 与 maxUnavailable 对滚动更新期容量的实际影响
[ ] 在练习目录保留各控制器 YAML 副本，改动前先在测试命名空间验证
```
