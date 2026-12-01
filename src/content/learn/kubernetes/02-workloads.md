---
title: 第 2 章 · Pod 与工作负载：Deployment、StatefulSet、DaemonSet
module: 入门篇
summary: 理清工作负载三层管理关系，分清各类控制器适用场景，会查看发布状态并回滚。
minutes: 35
---

## 一、先弄懂它是什么

把工作负载想成一条工厂管理链：Deployment 是车间主任，手里攥着"要几个工位、什么配置"的编制；ReplicaSet 是班组长，负责把人数补到编制数；Pod 是工位上干活的工人，真正跑容器的是它。主任不直接管工人，班组长不擅自改编制，每层只管自己下一层。

一句话定义：工作负载控制器是一组管理 Pod 副本数、发布节奏与自愈行为的 K8s 对象；最常用的 Deployment 管无状态服务，StatefulSet 管需要稳定身份与存储的服务，DaemonSet 保证每个节点跑一份。边界：控制器不替你写业务代码，也不保证应用启动慢、探针配错时能顺利就绪；探针细节在后续生产章节展开。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| Pod | 最小调度单位，一个或几个容器共享网络、存储与生命周期；一般不单独手写 |
| ReplicaSet（RS） | 直接管 Pod 的控制器，保证任何时候有指定数量的 Pod 在运行 |
| Deployment | 管 ReplicaSet 的上层控制器，声明副本数与镜像，负责滚动更新与回滚 |
| 控制器 | 持续对比期望状态与实际状态、补齐差异的后台循环 |
| 标签（label） | 挂在对象上的键值对，selector 靠它挑出属于哪一组的 Pod |
| selector | 选择器，按标签条件圈定 Pod 范围；Deployment 与 Pod 模板标签必须对得上 |
| 副本（replica） | 同一份应用的一个实例；replicas 声明期望实例数 |
| 滚动更新 | 新副本逐步起、旧副本逐步停的发布方式，过程中服务不整体中断 |
| StatefulSet | 为有状态服务提供稳定网络名、稳定存储与有序启停的控制器 |
| DaemonSet | 保证每个符合条件的节点上跑一个 Pod 的控制器，常用于采集与代理 |
| rollout | Deployment 的发布动作线，可查状态、看历史、回滚到旧版本 |

## 二、动手：写第一个 Deployment 并看懂三层关系

**Step 1｜确认前提：当前命名空间与已有工作负载**

为什么：动手前先看清集群里已有哪些控制器，避免名字冲突；后面所有 YAML 都落在练习命名空间。

```bash
kubectl get deploy,rs,pods -n default
# 预期：列出 Deployment、ReplicaSet 与 Pod；空列表说明当前命名空间还没有工作负载
kubectl config view --minify
# 预期：显示当前默认命名空间；没有把握时后续命令都带上 -n default 显式指定
```

如果命令提示找不到资源类型，先确认集群可连通（见第 1 章 Step 1），再核对命令拼写。

**Step 2｜apply 一个完整 Deployment，声明三个副本**

为什么：Deployment 是日常最常用的工作负载；这个 YAML 把副本数、镜像、端口、资源请求和标签写全，能直接 `kubectl apply`。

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
# 预期：deployment.apps/order-api created；先不要急着看 Pod，等控制器补齐副本
```

selector 的 `matchLabels` 必须和 `template.metadata.labels` 完全一致；对不上时 apply 直接报错，不会创建任何副本。

**Step 3｜顺着三层关系往下看：Deployment → ReplicaSet → Pod**

为什么：理解谁管谁，出问题时才知道该查哪一层；`-o wide` 能看到 Pod 落在哪台节点、拿到什么 IP。

```bash
kubectl get deploy order-api
# 预期：DESIRED 3、CURRENT 3、UP-TO-DATE 3、AVAILABLE 3；AVAILABLE 是真正接流量的数量
kubectl get rs
# 预期：看到 order-api 对应的 ReplicaSet，DESIRED 列与 Pod 数量一致
kubectl get pods -o wide
# 预期：列出三个 Pod 的 IP 与所在节点；同一服务的 Pod 分散在不同节点上
```

层次对应：Deployment 的变动会生成或更新 ReplicaSet；ReplicaSet 保证 Pod 数量；Pod 是被调度的最小单位。一般不要直接手写 Pod——没有控制器兜底，Pod 被删或节点故障后不会自动重建。

**Step 4｜滚动更新：改镜像，看状态、历史与回滚**

为什么：发布靠改期望状态触发，`rollout` 子命令负责确认更新是否完成、留了哪些版本、出问题怎么退。

```bash
kubectl set image deploy/order-api api=registry.example.com/order-api:1.4.3
# 预期：deployment.apps/order-api image updated；旧 Pod 逐步终止、新 Pod 逐步就绪
kubectl rollout status deploy/order-api
# 预期：打印 replicas 已更新，最后一行 successfully rolled out；卡住不结束说明有新副本没就绪
kubectl rollout history deploy/order-api
# 预期：列出 revision 1、revision 2 两个版本号与各自镜像
kubectl rollout undo deploy/order-api
# 预期：回滚到上一版本；history 里再查会多出一条对应旧镜像的 revision
```

更新期间如果新 Pod 一直不就绪，`rollout status` 会卡住；先不要反复 undo，按 Step 5 读 Events 找到卡住的原因。

**Step 5｜读 describe 的 Events 段，判断 Pod 卡在哪一环**

为什么：副本数不对、Pod 反复重启时，`get` 一行看不出根因；Events 段按时间记录了调度、拉镜像、启动、终止的全过程。

```bash
kubectl describe deploy order-api
# 预期：底部 Events 列出扩容、创建 ReplicaSet、更新镜像等控制器动作
kubectl describe pod Pod名
# 预期：底部 Events 按时间倒序；先看最后几条，最新事件在最下面
```

按现象对号：`FailedScheduling` 是节点资源或约束不满足；`ImagePullBackOff` 是镜像地址、tag 或凭据问题；`CrashLoopBackOff` 是容器起来又退出，要看上一次崩溃的日志；`Unschedulable` 与 FailedScheduling 同类，指向没有节点能接这个 Pod。Events 只说"为什么被终止"，进程退出原因还要结合日志判断。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| apply 报 selector 与模板标签不一致 | `matchLabels` 和 `template.labels` 没写一致 | 对照 YAML 两段标签，改成完全相同的键值再 apply |
| Deployment 的 AVAILABLE 长期少于 DESIRED | 新副本没通过就绪检查或资源不足 | `kubectl get pods -o wide` 看 READY；`describe pod` 读 Events |
| Pod 一直 Pending、状态 Unschedulable | 节点资源不够或有调度约束 | `describe pod` Events 查 FailedScheduling；`get nodes -o wide` 看节点资源 |
| Pod 状态 ImagePullBackOff | 镜像名、tag 拼错或仓库没给凭据 | Events 看拉取失败消息；核对镜像地址与 imagePullSecret |
| Pod 反复重启、CrashLoopBackOff | 应用启动即退出（配置错、连不上依赖） | `kubectl logs Pod名 --previous` 看上一次崩溃日志，再看退出码 |
| `rollout status` 一直不结束 | 新副本不就绪，旧副本不敢全停 | 先 describe 新 Pod；修好就绪检查后更新会继续推进 |
| 回滚后行为还是旧版本 | 回滚到的 revision 不对，或配置残留 | `rollout history` 核对 revision；`rollout undo --to-revision=revision编号` 指定版本 |

## 四、五个坑

1. **绕过 Deployment 直接手写 Pod**：裸 Pod 没有控制器兜底，节点故障、Pod 被删后不会自动补回，副本数也不会被维持。练习时可以临时 `kubectl run` 验证镜像，正式负载一律交给 Deployment 这类控制器。
2. **把有状态数据库塞进 Deployment**：Deployment 的 Pod 名字随机、存储不固定，重建后数据身份对不上。数据库、消息队列这类需要稳定网络名和持久卷的服务，应选 StatefulSet。
3. **每台节点都要一份的服务却用 Deployment**：日志采集、监控代理、节点级代理这类组件，应该用 DaemonSet；用 Deployment 给固定副本数，新增节点时不会自动补上一份。
4. **改完镜像不看 `rollout status` 就宣布发布完成**：控制器可能还在逐步替换，新副本没就绪时你以为已经全量。每次发布固定跑一次 `rollout status`，看到 successfully rolled out 再往下走。
5. **以为三个副本挂一个也能照常滚动**：单实例扛不住峰值时，滚动更新期间可用副本还会更少。副本数要按峰值容量留余量；更新策略里 `maxUnavailable: 0` 能保证更新期容量不减，但需要多预留一份资源。

## 五、检查清单

```text
[ ] 能说清 Deployment 管 ReplicaSet、ReplicaSet 管 Pod，Pod 是最小调度单位
[ ] 知道正式负载不直接手写 Pod，裸 Pod 被删后不会自动重建
[ ] 能写出一个完整 Deployment YAML，selector 与模板标签保持一致并成功 apply
[ ] 会用 get deploy、get rs、get pods -o wide 依次核对三层对象、节点与 Pod IP
[ ] 会用 rollout status 确认更新完成，用 history 看版本，用 undo 回滚到指定 revision
[ ] 会 describe 控制器与 Pod，Events 按倒序从最后几条读起
[ ] 能按 FailedScheduling、ImagePullBackOff、CrashLoopBackOff、Unschedulable 对上大致根因
[ ] 分得清 Deployment、StatefulSet、DaemonSet 各自适合的服务类型，并在练习目录保留 YAML 副本
```
