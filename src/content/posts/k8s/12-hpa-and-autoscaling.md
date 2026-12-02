---
title: 亲和性与拓扑分布：Pod 到底该摆在哪
description: 亲和硬软约束怎么取舍，反亲和与拓扑分布约束怎么打散副本，跨可用区摆放，以及扩容后副本扎堆的排查。
date: 2023-11-01
tags: [调度, 亲和性, 拓扑分布, 高可用]
---

### 起因：扩容到六个副本，监控一看全挤在一台节点上

大促前扩容，副本从 3 拉到 6，CPU 水位看着平稳。拉节点视图一看，新扩出来的 Pod 大半落在同一台机器上，那台机器 CPU 快打满，旁边两台还空着。扩容本身成功了，但副本没打散，节点一故障，半个服务同时受影响。这类"扩了但没摆对"的问题，单看 requests 和 limits 发现不了。调度与资源那一篇已经讲过 requests、limits、QoS 以及亲和、污点的基础写法，这一篇只补剩下的部分：偏好怎么表达、副本怎么按节点和可用区均匀铺开、规则写太硬会怎样把新 Pod 卡在 Pending。

### 先分清：亲和管去哪台，打散管别扎堆

调度决策里两组字段解决不同问题。亲和（affinity）决定 Pod 偏好或必须落在哪类节点：`nodeAffinity` 对节点标签提要求，`podAffinity` 偏好和某类 Pod 挨在一起；反亲和（podAntiAffinity）要求同类 Pod 不挨着。污点与容忍是节点侧的排斥条件，只有容忍的 Pod 能上去，这些基础写法在调度与资源篇里已经展开，这里不重复贴完整示例。

本篇要补的是打散的另一半：当反亲和规则不够表达"均匀分布"时，用拓扑分布约束把副本铺到不同节点、不同可用区。先判断问题属于哪一类：Pod 去错了节点类型，查亲和；副本扎堆、单点风险高，查拓扑分布。两类问题不要混在一条规则里解决。

### 硬约束与软约束：required 会 Pending，preferred 只尽力

nodeAffinity 和 podAntiAffinity 都分 required 与 preferred 两档。`requiredDuringSchedulingIgnoredDuringExecution` 是硬约束：满足不了就 Pending，调度器不会凑合找个地方放；`preferredDuringSchedulingIgnoredDuringExecution` 是软约束，给一个权重，调度器在多个可行方案里优先选满足偏好的，实在满足不了照常调度。

硬约束用多了是 Pending 的常见来源：节点标签不全、可用区容量不足、反亲和把副本数限制得超过节点数，都会导致新 Pod 起不来。能用软约束表达的偏好（优先靠近同机房、优先某类机型），先写 preferred；只有合规、数据隔离这类必须满足的条件才上 required。下面是软偏好的写法骨架：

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

怎么验证生效：`kubectl get pod -o wide` 看新副本落点，再 `kubectl describe pod` 看 Events；如果出现 `0/6 nodes are available` 一类的调度失败事件，逐条对照是哪条 required 约束满足不了。

### topologySpreadConstraints：maxSkew 与两种失败策略

拓扑分布约束按拓扑域控制副本的最大不均程度，核心字段有四个：

- `topologyKey`：拓扑域的标签键，`kubernetes.io/hostname` 是按节点，`topology.kubernetes.io/zone` 是按可用区。
- `maxSkew`：两个拓扑域之间副本数的最大差值，1 表示尽量每个域只差 1 个以内。
- `whenUnsatisfiable`：满足不了约束时的动作，`DoNotSchedule` 是硬打散，放不下就不调度；`ScheduleAnyway` 是软打散，尽力摊平，摊不平也放上去。
- `labelSelector`：约束作用于哪些 Pod，按标签选中同应用副本。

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

先按可用区硬打散保住跨区冗余，再按节点软打散尽量铺开；节点层用 DoNotSchedule 容易在节点少时 Pending，软策略更稳。怎么验证生效：`kubectl get pod -o wide` 看副本落在哪些节点与可用区，`kubectl describe pod` 的 Events 里能看到调度失败或被拒绝的拓扑原因。

### 跨可用区摆放：为什么反亲和不够用

podAntiAffinity 的 topologyKey 选 zone 也能做跨区，但它表达的是"不放在同一个区"，本质是排斥，不是均衡。两个可用区时，反亲和能做到一区别一台；三个区、副本数变化时，它保证不了各区数量接近。拓扑分布约束的 maxSkew 直接约束差值，副本扩缩时自动往最空的域补，扩容后各区数量才不会长期偏斜。

摆错的典型实例：6 个副本配了按节点的硬反亲和，集群只有 4 个可调度节点，第 5、6 个 Pod 直接 Pending；或者只做了节点打散、没做可用区约束，所有副本全在一个区，区故障时整体不可用。多区部署至少把 zone 层的 spread 配上，节点层按容量决定软硬。怎么验证生效：`kubectl describe nodes` 汇总各区节点，对照 Pod 分布表，确认每个可用区都有副本、区之间差值在 maxSkew 以内。

### 判断表：打散策略怎么选

| 场景 | 推荐做法 | 别这么用 |
| --- | --- | --- |
| 偏好某类机型或机房，不满足也能跑 | nodeAffinity 写 preferred 软约束 | 一律 required，满足不了就 Pending |
| 同应用副本不能落在同一节点 | podAntiAffinity 按 hostname 打散 | 只靠 requests 均衡，副本照样扎堆 |
| 跨可用区冗余是硬性要求 | zone 层 spread，DoNotSchedule，maxSkew 1 | 只用节点打散，副本全压在一个区 |
| 节点数少于副本数的小集群 | 节点层 spread 用 ScheduleAnyway | 硬打散导致新副本持续 Pending |
| 扩容后各区数量长期偏斜 | 检查 topologyKey 与 maxSkew 配置 | 只看 CPU 水位，不看副本分布 |

### 本章要点

- 亲和解决"Pod 去哪类节点"，拓扑分布解决"副本别扎堆"；去错节点类型查亲和，单点风险高查打散，两类问题不要混在一条规则里。
- required 是硬约束，满足不了直接 Pending；preferred 是软约束只尽力优先。偏好类需求先用软约束，隔离类必须条件才上硬约束。
- maxSkew 约束拓扑域之间的副本差值，DoNotSchedule 放不下就不调度，ScheduleAnyway 摊不平也照常放；可用区层适合硬约束，节点层适合软约束。
- 反亲和表达排斥不表达均衡，跨区数量接近要靠 topologySpreadConstraints；扩容后各区偏斜，先查 spread 配置而不是看 CPU。
- 多区部署至少配 zone 层打散，节点层软硬按集群容量定；硬打散在节点数不足时会把新副本全部卡在 Pending。
