---
title: 第 8 章 · 上生产的最后一公里：资源、HPA、PDB 与发布策略
module: 熟练篇
summary: 分清三种探针与 requests/limits，配好 HPA、PDB 与发布策略并验收。
minutes: 45
---

## 一、先弄懂它是什么

服务上生产像开业前的餐厅：先给每桌定好客流量预算（requests/limits），门口装三种监控探头（探针），忙时按客流加桌（HPA），装修换桌时保证总有桌能接待（PDB），上新菜先小份试卖再全量上架（发布策略）。少任何一项，平时看着正常，高峰期或发布时就会出事故。

一句话定义：生产就绪是把资源用量、健康检查、弹性伸缩、中断保护与发布策略配成一套可控机制，让服务在负载波动、节点维护和版本更新时都不掉链子。边界：本章讲集群层面的防护与发布参数；应用代码质量、数据备份和灾备演练不在本章范围。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 探针 | kubelet 对容器做的健康检查，分 liveness、readiness、startup 三种 |
| liveness 探针 | 失败即判定容器不健康，kubelet 重启该容器 |
| readiness 探针 | 失败就把容器从 Service 摘流量，不重启容器 |
| startup 探针 | 只在启动期生效，成功前不跑另外两种探针，保护慢启动应用 |
| requests | 容器预留的资源量，调度时据此决定落在哪个节点 |
| limits | 容器能用的资源硬上限，内存超了会被 OOMKilled，退出码 137 |
| OOMKilled | 内存超过 limits 被内核杀死的状态，终止原因记在 lastState 里 |
| HPA | HorizontalPodAutoscaler，按 CPU、内存等指标自动增减副本数 |
| PDB | PodDisruptionBudget，保证自愿中断期间可用副本不低于下限 |

## 二、动手：给一个服务配齐资源、探针、弹性与中断保护

**Step 1｜在 Deployment 里写齐 requests、limits 与三种探针**

为什么：requests 决定调度位置，limits 封死资源上限；三种探针各管一件事，混在一起会把临时抖动变成不必要的重启。

```yaml
# deploy-order-api.yaml
apiVersion: apps/v1
kind: Deployment
metadata: { name: order-api, namespace: prod }
spec:
  replicas: 3
  selector: { matchLabels: { app: order-api } }
  template:
    metadata: { labels: { app: order-api } }
    spec:
      containers:
      - name: order-api
        image: registry.example.com/order-api:v1.4.2
        resources:
          requests: { cpu: 100m, memory: 128Mi }
          limits: { cpu: 500m, memory: 512Mi }
        startupProbe: { httpGet: { path: /healthz, port: 8080 }, failureThreshold: 30, periodSeconds: 10 }
        livenessProbe: { httpGet: { path: /healthz, port: 8080 }, initialDelaySeconds: 10, periodSeconds: 10 }
        readinessProbe: { httpGet: { path: /readyz, port: 8080 }, periodSeconds: 5 }
```

```bash
kubectl apply -f deploy-order-api.yaml
kubectl get deploy order-api -n prod
# 预期：副本数逐步到位，READY 列最终等于 replicas；探针失败会在 describe 里留下事件
```

偏差排查：READY 长期 0/1 先看 readiness 端点；容器反复重启先看 liveness 与 startup 配置；慢启动应用必须先配 startup 探针，避免启动没完成就被 liveness 杀掉。被 OOMKilled 时用 `kubectl get pod <名> -o jsonpath='{.status.containerStatuses[*].lastState.terminated.reason}'` 读终止原因，配合退出码 137 判断是内存超限被杀。

**Step 2｜确认 metrics-server 可用，再配 HPA**

为什么：HPA 按"实际用量除以 requests"算利用率，没有 requests 或没有指标采集，HPA 都无法工作。

```bash
kubectl top pods -n prod
# 预期：能列出各 Pod 的 CPU 与内存用量；取不到数先修 metrics-server
```

```yaml
# hpa-order-api.yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata: { name: order-api, namespace: prod }
spec:
  scaleTargetRef: { apiVersion: apps/v1, kind: Deployment, name: order-api }
  minReplicas: 3
  maxReplicas: 12
  metrics:
  - { type: Resource, resource: { name: cpu, target: { type: Utilization, averageUtilization: 60 } } }
  behavior: { scaleUp: { stabilizationWindowSeconds: 60 }, scaleDown: { stabilizationWindowSeconds: 300 } }
```

```bash
kubectl apply -f hpa-order-api.yaml
kubectl get hpa order-api -n prod
# 预期：TARGETS 显示当前 CPU 利用率与阈值，副本数在 3 到 12 之间
```

偏差排查：TARGETS 显示 unknown 说明指标链路不通；已经顶到 maxReplicas 说明要调上限或查下游瓶颈；利用率涨了却不扩容，先回查容器有没有写 requests。

**Step 3｜配 PDB，保证节点维护时不断服务**

为什么：没有 PDB，`kubectl drain` 会把一台机器上的副本一次全赶走；PDB 约束自愿中断（节点维护、集群升级），保证可用副本不低于下限。

```yaml
# pdb-order-api.yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata: { name: order-api, namespace: prod }
spec:
  minAvailable: 2
  selector: { matchLabels: { app: order-api } }
```

```bash
kubectl apply -f pdb-order-api.yaml
kubectl get pdb order-api -n prod
# 预期：显示可用副本与 minAvailable 下限；minAvailable 必须小于 replicas
```

偏差排查：drain 节点一直卡住，先核对 minAvailable 是否等于副本数；两者相等时没有可中断的副本，驱逐会被 PDB 挡住。

**Step 4｜明确滚动更新参数，选定发布策略**

为什么：发布阶段最容易出现"数量没少但流量切到没预热好的实例"；先把滚动参数写清楚，再决定要不要蓝绿或金丝雀。

```yaml
# 滚动更新参数，写在 Deployment spec.strategy 下
strategy:
  rollingUpdate: { maxSurge: 1, maxUnavailable: 0 }
```

```bash
kubectl rollout status deploy/order-api -n prod
# 预期：滚动更新完成后返回；卡住时看新 Pod 探针事件与历史版本
kubectl rollout history deploy/order-api -n prod
# 预期：列出修订历史，出问题用 rollout undo 回到上一版
```

偏差排查：`maxUnavailable: 0` 只保证 Pod 数量不减；新 Pod 就绪瞬间缓存和连接池可能还没建好，readiness 端点要加入预热判断，未就绪前返回非 200。蓝绿用两套 Deployment 加切换 Service selector；金丝雀需要 Ingress 注解或服务网格按比例分流，单纯调副本比例不算金丝雀。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 容器被重启，终止原因 OOMKilled、退出码 137 | 内存超过 limits.memory | `kubectl top pod` 看用量；核对 limits，排查内存泄漏 |
| READY 长期 0/1，容器没重启 | readiness 探针失败，流量被摘除 | describe 的 Readiness 事件；容器内 curl 就绪端点 |
| 慢启动应用一上来就被 liveness 杀掉 | 启动还没完成，liveness 超时太短 | 加 startup 探针护启动期，再调 liveness 初始延迟 |
| HPA 的 TARGETS 显示 unknown | metrics-server 未部署或不可用 | `kubectl top pods` 能否出数；查 metrics-server Pod 状态 |
| HPA 不扩容 | 没设 requests，利用率无法计算；或已到 maxReplicas | 核对容器 requests；`kubectl get hpa` 看当前副本与上限 |
| drain 节点被 PDB 阻止 | minAvailable 等于或大于副本数，没有可中断副本 | 对照 replicas 调小 minAvailable，或调大副本数 |
| 新 Pod 刚接流量就慢或报错 | 预热未完成，readiness 就返回 200 | readiness 端点加入预热判断，未就绪前返回 503 |

## 四、五个坑

1. **liveness 与 readiness 配成同一个端点**：liveness 失败会重启容器，readiness 失败只摘流量；混用一个端点，一次临时抖动就把正在服务的 Pod 重启了。依赖外部服务的检查放 readiness，自身存活判断才放 liveness。
2. **只设 limits 不设 requests**：requests 决定调度和 HPA 利用率计算，limits 只是硬上限；漏写 requests 的 Pod 调度没有依据，HPA 也无法算出利用率。两者成对写，requests 留余量、limits 封上限。
3. **以为内存超限只会慢慢变慢**：内存超过 limits 会被内核直接 OOMKilled，退出码 137，不是再缓一缓就好。Java 类应用还要配合 JVM 内存参数，避免容器上限与堆上限不一致导致被杀。
4. **以为 PDB 能挡住崩溃**：PDB 只约束自愿中断（节点维护、drain、集群升级），容器自己崩溃、被驱逐不在它管辖范围内。崩溃兜底靠多副本与探针，不要把 PDB 当高可用保险。
5. **金丝雀靠副本数切流**：副本比例不等于流量比例；没有按比例分流的网关或服务网格，先上的少量副本仍按负载均衡分配流量。金丝雀要借助 Ingress 注解或 Mesh 的权重规则。

## 五、检查清单

```text
[ ] 能说清 liveness、readiness、startup 三种探针失败后的不同动作
[ ] 每个容器都写了 requests 与 limits，知道两者各自管什么
[ ] 认识 OOMKilled 与退出码 137，会查 lastState 与 top pod 用量
[ ] HPA 依赖 metrics-server，Pod 设了 requests，阈值落在 60 到 70 区间
[ ] 配了 PDB，minAvailable 小于副本数，不会把 drain 卡死
[ ] 滚动更新参数明确了 maxSurge 与 maxUnavailable
[ ] readiness 端点包含预热判断，未就绪时返回非 200
[ ] 上线前核对过镜像 tag、配置与回滚方式，有自己的验收记录
```
