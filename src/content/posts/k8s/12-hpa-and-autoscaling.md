---
title: 亲和性与拓扑分布：Pod 到底该摆在哪
description: 节点亲和硬软约束、Pod 反亲和打散副本、拓扑分布三参数、专用节点池容忍与摆位失败时的事件定位。
date: 2023-11-01
tags: [调度,高可用,Kubernetes]
---

### 起因：扩容到六个副本，监控一看全挤在一台节点上

大促前副本从三拉到六，CPU 水位看着平稳，节点视图一看，新扩的 Pod 大半落在同一台机器，那台快打满，旁边两台还空着。扩容成功了，但副本没打散，节点一故障半个服务同时受影响。这类问题单看 requests 和 limits 发现不了。调度一篇已讲过资源基础，这里只补摆位：偏好怎么表达、副本怎么按节点和可用区铺开、规则写太硬怎样卡住 Pending。

### 先分清：亲和管去哪台，打散管别扎堆

调度决策里两组字段解决不同问题。亲和决定 Pod 偏好或必须落在哪类节点：nodeAffinity 对节点标签提要求，podAffinity 偏好和某类 Pod 挨在一起；反亲和要求同类 Pod 不挨着。污点与容忍是节点侧的排斥条件，只有容忍的 Pod 能上去，专用节点池就是靠污点隔离、再用容忍放行目标工作负载。

本篇补打散的另一半：当反亲和规则不够表达"均匀分布"时，用拓扑分布约束把副本铺到不同节点、不同可用区。先判断问题属于哪一类：Pod 去错了节点类型，查亲和；副本扎堆、单点风险高，查拓扑分布。两类问题不要混在一条规则里解决。

### 硬约束与软约束：required 会 Pending，preferred 只尽力

nodeAffinity 和 podAntiAffinity 都分 required 与 preferred 两档。`requiredDuringSchedulingIgnoredDuringExecution` 是硬约束：满足不了就 Pending，调度器不会凑合找地方放；`preferredDuringSchedulingIgnoredDuringExecution` 是软约束，给一个权重，调度器在多个可行方案里优先选满足偏好的，实在满足不了照常调度。

硬约束用多了是 Pending 的常见来源：节点标签不全、可用区容量不足、反亲和把副本数限制得超过节点数，都会导致新 Pod 起不来。能用软约束表达的偏好，比如优先靠近同机房、优先某类机型，先写 preferred；只有合规、数据隔离这类必须满足的条件才上 required。

```yaml
affinity:
  nodeAffinity:
    preferredDuringSchedulingIgnoredDuringExecution:
    - weight: 50
      preference:
        matchExpressions:
        - key: topology.kubernetes.io/zone
          operator: In
          values: ["az-a"]
  podAntiAffinity:
    requiredDuringSchedulingIgnoredDuringExecution:
    - labelSelector:
        matchLabels:
          app: api
      topologyKey: kubernetes.io/hostname
```

### topologySpreadConstraints：maxSkew 与两种失败策略

拓扑分布约束按拓扑域控制副本的最大不均程度，核心字段有三个：topologyKey 是拓扑域标签键，hostname 按节点，zone 按可用区；maxSkew 是两个拓扑域之间副本数的最大差值，一表示尽量每个域只差一个以内；whenUnsatisfiable 是满足不了约束时的动作，DoNotSchedule 是硬打散，放不下就不调度，ScheduleAnyway 是软打散，尽力摊平，摊不平也放上去。labelSelector 按标签选中同应用副本。

```yaml
topologySpreadConstraints:
- maxSkew: 1
  topologyKey: topology.kubernetes.io/zone
  whenUnsatisfiable: DoNotSchedule
  labelSelector:
    matchLabels:
      app: api
- maxSkew: 1
  topologyKey: kubernetes.io/hostname
  whenUnsatisfiable: ScheduleAnyway
  labelSelector:
    matchLabels:
      app: api
```

先按可用区硬打散保住跨区冗余，再按节点软打散尽量铺开；节点层用 DoNotSchedule 容易在节点少时 Pending，软策略更稳。副本扩缩时，约束自动往最空的域补，各区数量不会长期偏斜。

### 污点容忍与专用节点池

专用节点池通过污点把节点从默认调度池中隔离出来：节点打上污点后，普通 Pod 不会被调度上去，只有声明对应容忍的工作负载能落进去。典型场景是高内存机器、GPU 节点、独立环境节点池，把这类节点留给明确用途的负载，避免与普通业务混部争抢资源。

| 场景 | 推荐配置 | 别这么用 |
| --- | --- | --- |
| 偏好某类机型或机房，不满足也能跑 | nodeAffinity 写 preferred 软约束 | 一律 required，满足不了就 Pending |
| 同应用副本不能落在同一节点 | podAntiAffinity 按 hostname 打散 | 只靠 requests 均衡，副本照样扎堆 |
| 跨可用区冗余是硬性要求 | zone 层 spread，DoNotSchedule，maxSkew 1 | 只用节点打散，副本全压在一个区 |
| 节点数少于副本数的小集群 | 节点层 spread 用 ScheduleAnyway | 硬打散导致新副本持续 Pending |
| 高内存或 GPU 专用节点池 | 污点隔离加对应容忍放行 | 普通 Pod 随意调度到专用节点 |

容忍要与节点标签、亲和规则配合检查：污点没配对，目标 Pod 上不去；污点配错了，非目标 Pod 也可能混进专用池。

### 摆位失败时的 describe 定位

新 Pod 一直 Pending 时，`kubectl describe pod` 的 Events 是第一手依据。逐条对照调度失败原因：是 required 亲和选不出匹配节点，反亲和把副本限制得超过现有节点数，拓扑 spread 在当前域内放不下，还是污点没有对应容忍。`kubectl get pod -o wide` 看副本落点分布，`kubectl describe nodes` 汇总各区节点与已分配情况，对照 Pod 分布表确认每个可用区都有副本、区之间差值在 maxSkew 以内。

常见误判是只看 CPU 水位不看副本分布：节点还有余量，但副本全挤在少数节点或单一可用区，故障时冗余不足。扩容后先核对分布，再看资源水位；出现 `0/6 nodes are available` 一类事件，按上面几类约束逐条排除。

nodeSelector 是最简单的节点标签匹配，只能等值匹配；nodeAffinity 表达能力更强，支持 In、NotIn、Exists 等操作符与软硬两档。podAffinity 让偏好与某类 Pod 同处一个拓扑域，适合缓存与计算邻近；podAntiAffinity 则把同类副本拉开，两者拓扑键不同，效果相反。

describe 事件会给出不可用节点的逐条原因：资源不足、污点未容忍、节点选择器不匹配、反亲和域已满、拓扑约束放不下。把事件原因与规则逐条对照，先确认是硬约束过严还是节点池容量不足；必要时放宽为软约束、扩容节点池，或调整副本数与拓扑域数量的匹配关系。

摆位规则上线前用现有节点分布验证：确认拓扑域数量不少于副本打散需求，标签与污点命名在节点池间保持一致，避免规则写好后才发现节点元数据不全。

### 本章要点

- 亲和解决"Pod 去哪类节点"，拓扑分布解决"副本别扎堆"，两类问题不要混在一条规则里。
- required 是硬约束，满足不了直接 Pending；preferred 是软约束只尽力优先，偏好类先用软约束。
- maxSkew 约束拓扑域副本差值，DoNotSchedule 放不下不调度，ScheduleAnyway 摊不平也照常放。
- 反亲和表达排斥不表达均衡，跨区数量接近要靠拓扑分布约束；专用节点池靠污点加容忍隔离。
- 摆位失败先 describe 看事件，逐条排除亲和、反亲和、拓扑与污点原因，不要只看 CPU 水位。
