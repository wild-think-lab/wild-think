---
title: 第 14 章 · 调度与资源治理：让 Pod 落在该在的节点
module: 熟练篇
summary: 分清 requests 与实际用量，掌握调度亲和、污点容忍、HPA 前提与装箱率成本视角。
minutes: 50
---

## 一、先弄懂它是什么

把集群调度想成分拣中心派工位：新包裹（Pod）进来，先筛掉放不下的工位（Filter），再给剩下的工位打分排队（Score），最后把包裹放上某个工位（Bind）。工位预留面积（requests）决定放不放得下，包裹实际占多大地方（实际用量）要靠现场测量才知道；预留写大了工位空着浪费，写小了包裹挤不下被搬出去。

一句话定义：调度器负责决定 Pod 落在哪台节点，先按资源、亲和、污点等条件过滤，再打分绑定；资源预留决定调度位置，弹性伸缩与中断保护围绕这份预留展开。边界：调度只保证"放上去"，不保证"跑得好"，运行时是否稳定要看 limits、探针、节点容量与成本规划。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| requests | 容器向调度器预留的资源量，调度按它算节点剩余可分配量 |
| limits | 容器能用的资源硬上限，CPU 超了被限流，内存超了被 OOMKill |
| metrics-server | 采集各节点与 Pod 实际 CPU、内存用量的组件，`kubectl top` 的数据来源 |
| nodeSelector | 最简节点挑选项，按标签要求节点带某个键值 |
| nodeAffinity | 节点亲和，分硬要求与软偏好，比 nodeSelector 表达力强 |
| podAffinity | Pod 亲和，要求本 Pod 尽量和某类 Pod 落在同一节点或同一拓扑域 |
| podAntiAffinity | Pod 反亲和，要求同类副本尽量分散到不同节点 |
| taint / toleration | 污点让节点拒绝普通 Pod，容忍声明该 Pod 接受这个污点 |
| HPA | HorizontalPodAutoscaler，按指标在最小与最大副本数之间自动伸缩 |
| PDB | PodDisruptionBudget，保证节点维护等自愿中断期间可用副本不低于下限 |
| DaemonSet | 每个节点跑一个副本，节点新增时自动补上，用于 agent、监控采集 |
| Job / CronJob | Job 跑一次性任务到完成；CronJob 按时间表定时生成 Job |
| 装箱率 | 节点上已分配 requests 占可分配容量的比例，反映资源有没有被装满 |

## 二、动手：看清用量、约束位置并算清成本

**Step 1｜确认 metrics-server，对比实际用量与 requests**

为什么：`kubectl top` 反映的是实际占用，requests 是调度预留，两者是两套数字；先确认指标链路通，才能判断预留写得合不合理。

```bash
kubectl top node
# 预期：列出各节点 CPU、内存实际用量；取不到数说明 metrics-server 未装或不可用
kubectl top pod -n default
# 预期：列出各 Pod 实际用量；这是运行时实测值，和 YAML 里写的 requests 不是一回事
```

偏差排查：`top` 报 Metrics not available 时，先查 kube-system 里 metrics-server Pod 状态与指标链路，不要去改业务 YAML。requests 写得比实际用量大很多，节点按预留值算余量，表面空闲却装不下新 Pod；requests 写得比实际用量小，节点被超卖，真实用量上来后会限流或被驱逐。

**Step 2｜写一组调度约束：节点选择、亲和反亲和与容忍**

为什么：不同手段各管一件事：nodeSelector 与 nodeAffinity 挑节点，podAffinity 要求和谁靠近，podAntiAffinity 要求同类副本分散，toleration 让专用节点上的 Pod 被允许进入。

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
      nodeSelector: { disktype: ssd }
      affinity:
        nodeAffinity:
          requiredDuringSchedulingIgnoredDuringExecution:
            nodeSelectorTerms:
            - matchExpressions: [{ key: zone, operator: In, values: [zone-a] }]
        podAffinity:
          preferredDuringSchedulingIgnoredDuringExecution:
          - weight: 50
            podAffinityTerm: { labelSelector: { matchLabels: { app: cache } }, topologyKey: kubernetes.io/hostname }
        podAntiAffinity:
          preferredDuringSchedulingIgnoredDuringExecution:
          - weight: 100
            podAffinityTerm: { labelSelector: { matchLabels: { app: order-api } }, topologyKey: kubernetes.io/hostname }
      tolerations: [{ key: dedicated, operator: Equal, value: gpu, effect: NoSchedule }]
      containers:
      - name: order-api
        image: registry.example.com/order-api:v1.4.2
        resources: { requests: { cpu: 200m, memory: 256Mi }, limits: { cpu: 500m, memory: 512Mi } }
```

```bash
kubectl apply -f deploy-order-api.yaml
kubectl get pods -o wide -n prod
# 预期：副本分散在不同节点，且落在带 ssd 标签、zone-a 的节点上
```

偏差排查：Pod 一直 Pending 时执行 `kubectl describe pod <名>`，Events 会直接写"不满足亲和条件"或"污点未容忍"；nodeSelector 与 nodeAffinity 条件互相矛盾时，没有节点能同时满足，副本永远放不上去。

**Step 3｜配 HPA，并核对弹性的三个前提**

为什么：HPA 能不能扩容，取决于指标链路、requests 和指标口径三件事；缺一件，扩缩容都不会按预期发生。

```yaml
# hpa-order-api.yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata: { name: order-api, namespace: prod }
spec:
  scaleTargetRef: { apiVersion: apps/v1, kind: Deployment, name: order-api }
  minReplicas: 3
  maxReplicas: 10
  metrics:
  - { type: Resource, resource: { name: cpu, target: { type: Utilization, averageUtilization: 60 } } }
```

```bash
kubectl apply -f hpa-order-api.yaml
kubectl get hpa order-api -n prod
# 预期：TARGETS 显示当前 CPU 利用率与阈值，副本数在 3 到 10 之间
```

三个前提缺一不可：metrics-server 在线，`kubectl top` 能出数；工作负载容器写了 requests；指标口径明确，CPU 利用率是实际用量除以 requests，不是除以 limits。TARGETS 显示 unknown 先查前两件，利用率涨了却不扩容再核对口径与上限。

```yaml
# pdb-order-api.yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata: { name: order-api, namespace: prod }
spec: { minAvailable: 2, selector: { matchLabels: { app: order-api } } }
```

`kubectl apply -f pdb-order-api.yaml` 后用 `kubectl get pdb order-api -n prod` 核对可用副本不低于下限；minAvailable 必须小于副本数，否则 drain 会被挡住。PDB 只约束节点维护、drain、升级这类自愿中断，容器崩溃或被驱逐不在它管辖范围。

```bash
kubectl get ds -n kube-system    # 预期：DaemonSet 各节点一个副本，常用于日志、监控等节点 agent
kubectl get jobs -n default      # 预期：Job 跑完后 Pod 处于 Completed，不保证长期副本，一次性任务用 Job
kubectl get cronjob -n default   # 预期：CronJob 按时间表生成 Job，时间表写错先看调度规则本身
```

偏差排查：把长期服务写成 Job，任务跑完副本就没了；需要常驻自愈的服务应回到 Deployment 或 StatefulSet。DaemonSet 要落到带污点的专用节点上，必须在模板里加对应容忍。

**Step 4｜看装箱率，故意把 requests 写大一次观察代价**

为什么：成本视角下，requests 是向节点"占座"的依据；预留虚高会让节点装不满，集群被迫多买节点。

```bash
kubectl describe node 192.0.2.10
# 预期：Allocated resources 段列出各 Pod 申请的 requests 与节点容量，两者之比就是装箱率
kubectl top node
# 预期：实际用量往往远低于已分配 requests，差值就是预留浪费
```

偏差排查：把某容器 `requests.cpu` 写成 `"8"` 再 apply，新副本会 Pending，Events 报资源不足；改回合理值后才调度成功。装箱率长期偏低说明 requests 拍脑袋写大了，应按 top 的历史用量重新估算，而不是直接把 limits 抄成 requests。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `kubectl top` 取不到数，报 Metrics not available | metrics-server 未装或异常，指标链路不通 | `kubectl get pods -n kube-system` 查 metrics-server；`kubectl top node` 能否出数 |
| Pod Pending，Events 报 didn't match node affinity | 节点亲和条件不满足，或条件互相矛盾 | `kubectl describe pod <名>` 看亲和事件；`kubectl get nodes --show-labels` 核对节点标签 |
| 节点看着空闲，Pod 却 Pending | 污点未容忍、资源碎片，或命名空间配额打满 | 查节点 Taints 与 Allocated resources；`kubectl get resourcequota -A` |
| HPA 的 TARGETS 显示 unknown | metrics-server 不通，或容器没写 requests | 先跑 `kubectl top pod`；核对容器 resources.requests 是否存在 |
| 多个副本全挤在同一节点 | 没配 podAntiAffinity 或拓扑分布约束 | `kubectl get pods -o wide` 看节点分布；补反亲和与 topologyKey |
| CPU 周期性变慢，日志见 throttling | CPU 被 cgroup 限流，requests 或 limits 偏低 | `kubectl top pod` 看用量曲线；核对 limits.cpu 与应用突发需求 |
| Job 跑完后 Pod 一直显示 Completed | 一次性任务的正常状态，Job 不保留长期副本 | 确认该对象本就是 Job；需要常驻服务改用 Deployment |

## 四、五个坑

1. **把 requests 当成实际用量来填**：调度器只看 requests 预留，top 才反映实际占用。requests 写大，节点按预留算余量，实际很空却装不下新 Pod，装箱率低、同样业务要买更多节点；requests 写小，节点超卖，用量上来后被限流或驱逐。预留要按历史实测用量留余量，不是拍脑袋翻倍。
2. **只写 limits 不写 requests**：requests 既是调度依据，也是 HPA 算利用率的分母；漏写 requests 的 Pod 调度没有明确依据，HPA 也无法算出利用率。limits 只是运行时硬上限，不能替代 requests，两者成对写。
3. **亲和条件互相矛盾导致永远 Pending**：nodeSelector 要求 hdd 盘，nodeAffinity 又要求 ssd，没有节点能同时满足，副本放不上去却看不出报错。写之前先用 `get nodes --show-labels` 确认目标标签真实存在，条件之间不要打架。
4. **以为污点会把已有 Pod 赶走**：`NoSchedule` 只挡新调度，已经在节点上运行的 Pod 不受影响；要让现有 Pod 迁出，需要 `NoExecute` 污点配合驱逐。专用节点的隔离边界要分清"新 Pod 进不来"和"旧 Pod 会被赶出去"是两件事。
5. **把 Job、CronJob 当长期服务用**：Job 的目标是把一次性任务跑到完成，Pod 结束后停在 Completed，不保证副本常驻；CronJob 只是定时生成 Job。需要常驻、自愈、滚动更新的服务用 Deployment，有状态服务用 StatefulSet，别用 Job 扛线上业务。

## 五、检查清单

```text
[ ] 会跑 kubectl top node/pod，知道数据来自 metrics-server，与 requests 不是一回事
[ ] 能说清 requests 决定调度预留、limits 决定运行时上限，两者不一致各自的后果
[ ] 会用 nodeSelector、nodeAffinity、podAffinity、podAntiAffinity、tolerations 把副本放到指定位置并分散开
[ ] 配 HPA 前确认 metrics-server 在线、容器写了 requests、利用率口径是实际除以 requests
[ ] 能区分 DaemonSet、Job、CronJob 在调度与副本生命周期上的差别
[ ] 会在 describe node 的 Allocated resources 段估算装箱率，能指出 requests 虚高的成本代价
[ ] Pod Pending 时先看 describe pod 的 Events，再查污点、亲和与配额
[ ] 练习目录里保留调度约束与 HPA 的 YAML 副本，敢写大 requests 复现 Pending 再修回
```
