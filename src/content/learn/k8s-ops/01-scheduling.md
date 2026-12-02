---
title: 第 1 章 · 调度、探针与资源
module: 入门篇
summary: 过滤与打分两阶段，三类探针差别，requests/limits 决定 QoS 档位与亲和性。
minutes: 45
---

## 一、先弄懂它是什么

把集群想成一个快递分拣站：新包裹（Pod）进来后，调度员先看哪些格口（节点）放得下、符合派送区域要求，再从合格格口里挑一个最合适的把包裹放进去；包裹上还要贴清楚“自己是不是活人、能不能接件”的标签，分拣站才知道该不该把它留下。

一句话定义：调度是把 Pod 绑定到满足条件的节点上的过程，分过滤与打分两阶段；探针决定容器是否被重启或摘流量，requests/limits 决定节点资源紧张时谁先被驱逐。边界：本章只讲单个工作负载的调度、探针与资源设置；跨节点网络、存储挂载在第 4 章讲，自动扩缩容在弹性章节讲。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 调度器 | 集群里负责给新 Pod 选节点的组件，默认 kube-scheduler |
| 过滤阶段 | 先筛掉资源不够、约束不满足的节点，也叫预选 |
| 打分阶段 | 在合格节点里按资源余量、亲和性等加权排序，取第一名 |
| liveness 探针 | 检查进程是否卡死，失败就重启容器 |
| readiness 探针 | 检查能否接流量，失败就从 Service 后端摘掉 |
| startup 探针 | 给慢启动应用一段宽限时间，成功前不跑 liveness |
| requests | 调度时保证的资源量，也是 QoS 与容量核算的口径 |
| limits | 运行上限，CPU 超了被限流，内存超了被杀 |
| QoS 档位 | Guaranteed / Burstable / BestEffort 三档，决定驱逐先后 |
| nodeAffinity | 用标签把 Pod 偏好或强制限定到某类节点 |
| podAntiAffinity | 让同一应用的副本尽量分散到不同节点 |

## 二、动手：把工作负载提交到合适的节点上

**Step 1｜前提：查看节点与标签，确认调度池**

为什么：调度只能在已有节点上发生，先看清有哪些节点、各自带什么标签，后面写亲和性才有依据。

```bash
kubectl get nodes -o wide
# 预期：列出全部节点与状态；每台 STATUS 应为 Ready
kubectl get nodes --show-labels
# 预期：看到 kubernetes.io/hostname 等内置标签；自定义标签如 disktype 也会列出
```

偏差排查：如果节点是 NotReady，先按第 5 章排查节点健康；没有可用节点时，后面的 Pod 一律 Pending。

**Step 2｜提交一份带资源与三类探针的清单**

为什么：requests 决定调度能不能放下，探针决定实例是否健康；一次写全，避免上线后被误杀或摘不掉流量。

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: app
spec:
  replicas: 3
  selector:
    matchLabels:
      app: app
  template:
    metadata:
      labels:
        app: app
    spec:
      containers:
      - name: app
        image: registry.example.com/app:1.0.0
        ports:
        - containerPort: 8080
        resources:
          requests:
            cpu: 100m
            memory: 256Mi
          limits:
            cpu: "1"
            memory: 512Mi
        livenessProbe:
          httpGet: {path: /healthz, port: 8080}
          initialDelaySeconds: 20
          periodSeconds: 10
          failureThreshold: 3
        readinessProbe:
          httpGet: {path: /ready, port: 8080}
          periodSeconds: 5
          failureThreshold: 3
        startupProbe:
          httpGet: {path: /healthz, port: 8080}
          periodSeconds: 2
          failureThreshold: 30
```

```bash
kubectl apply -f app.yaml
# 预期：Deployment 创建成功；副本逐步变为 Running
```

偏差排查：镜像拉不到先核对仓库地址与拉取凭据；探针立刻失败，先登容器用 `curl 127.0.0.1:8080/healthz` 确认端口与路径。

**Step 3｜观察调度结果，读懂 Pending 事件**

为什么：Pod 落在哪台节点由过滤加打分决定；Pending 时 describe 的事件段会写明被卡住的原因。

```bash
kubectl get pods -o wide
# 预期：3 个 Pod 分别落在节点上；NODE 列显示所在节点
kubectl describe pod 应用名 | grep -A10 Events
# 预期：正常时看到 assigned 事件；Pending 时会写清资源不足或约束不匹配
```

偏差排查：事件里出现 insufficient cpu 或 insufficient memory，说明 requests 总量超过节点可分配；出现 didn't match node selector，先核对标签键值。

**Step 4｜加节点亲和性与反亲和，控制副本分布**

为什么：nodeSelector 只能做硬匹配；nodeAffinity 可表达偏好，podAntiAffinity 把副本打散，避免一台节点故障整组全挂。

```yaml
spec:
  template:
    spec:
      affinity:
        nodeAffinity:
          requiredDuringSchedulingIgnoredDuringExecution:
            nodeSelectorTerms:
            - matchExpressions:
              - {key: disktype, operator: In, values: ["ssd"]}
        podAntiAffinity:
          preferredDuringSchedulingIgnoredDuringExecution:
          - weight: 100
            podAffinityTerm:
              topologyKey: kubernetes.io/hostname
              labelSelector:
                matchLabels: {app: app}
```

```bash
kubectl apply -f app.yaml
# 预期：新副本优先落在 SSD 节点，且同一节点上不重复放置同应用 Pod
```

偏差排查：反亲和生效后副本数上不去，通常是合格节点数量少于副本数；先放宽为 preferred 或增加节点再观察。

**Step 5｜故意把副本扩到超出余量，复现 Pending**

为什么：亲手制造一次资源不足，记住事件长什么样，生产遇到 Pending 时能第一时间对上号。

```bash
kubectl scale deploy app --replicas=10
# 预期：副本开始增加；资源紧张时多余 Pod 进入 Pending
kubectl describe pod 应用名 | grep -A5 Events
# 预期：事件写明 insufficient cpu / memory 或无法满足亲和性
```

偏差排查：Pending 一直不消失，回到 Step 3 对照事件关键词；不要靠删 Pod 解决，删了调度器仍会按同样约束再次卡住。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Pod 长期 Pending，事件写 insufficient cpu/memory | requests 总和超过节点可分配量 | `kubectl describe node 节点名` 看 Allocated resources |
| 事件写 didn't match node selector | 标签键值与 nodeSelector/亲和性不一致 | `kubectl get nodes --show-labels` 逐字核对 |
| 容器启动后反复重启 | liveness 探针把慢启动或依赖抖动误判为卡死 | `kubectl logs 容器名`；检查 startupProbe 与失败阈值 |
| Pod Running 但 Service 无流量 | readiness 未通过，实例被摘出 Endpoints | `kubectl get endpoints 服务名`；读 readiness 事件 |
| 节点内存紧张时某 Pod 先被杀 | 该 Pod 属 BestEffort 或低档位 QoS | `kubectl describe pod` 看 QoS Class；核对 requests/limits |
| CPU 响应延迟明显偏高 | 设了 CPU limit 被 CFS 限流 | `kubectl top pod` 对比用量与 limits；评估是否去掉 CPU limit |
| 多副本挤在同一节点 | 只配了反亲和偏好，或合格节点太少 | describe Pod 看 topologyKey；核对节点数量与标签 |

## 四、五个坑

1. **liveness 探针拿去查依赖是否可用**：探针本意只看进程是否卡死，数据库或下游抖动时反复重启自己，反而把可用实例打成崩溃循环。依赖可用性应交给 readiness，liveness 只做进程级探活。
2. **requests 不写，limits 随手填大**：没有 requests 的 Pod 落进 BestEffort 档，节点一紧张最先被驱逐；limits 写得过大又让调度看起来有余量、实际放不下。先按基线填 requests，limits 只对真实上限设置。
3. **把 nodeSelector 当成唯一调度手段**：硬匹配在节点标签缺失时直接 Pending，也无法表达“优先但不强制”。需要偏好时用 nodeAffinity 的 preferred 策略，需要打散副本时再加 podAntiAffinity。
4. **startupProbe 省略，慢启动应用被误杀**：应用启动超过 liveness 初始延迟与失败阈值，就会在还没起好时被重启，进入越重启越起不来的循环。慢启动场景必须先配 startupProbe，成功后再交棒给 liveness。
5. **反亲和配成 required 却不留节点余量**：强制反亲和要求每个副本落在不同节点，节点数少于副本数时新副本永远 Pending。先确认节点规模，强约束只给关键有状态服务使用。

## 五、检查清单

```text
[ ] 提交工作负载前会先 get nodes 查看状态与标签
[ ] 每个容器都写了 requests，limits 按真实上限设置
[ ] 能说清 Guaranteed、Burstable、BestEffort 三档的差别与驱逐顺序
[ ] liveness 只查进程健康，readiness 查依赖与可服务性，慢启动配 startupProbe
[ ] 会用 describe Pod 的 Events 区分资源不足、标签不匹配与亲和性冲突
[ ] 会写 nodeAffinity 与 podAntiAffinity，知道偏好与强制两种策略的边界
[ ] 能把多副本打散到不同节点，并在节点不足时判断是否该扩容
[ ] 有自己的练习清单，敢改探针与资源参数并观察调度结果
```
