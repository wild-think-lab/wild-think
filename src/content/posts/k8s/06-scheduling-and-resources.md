---
title: K8s 调度与资源：requests、limits 与 QoS 的真实行为
description: K8s 调度资源：requests 与 limits 机制，QoS 驱逐顺序，CPU 限流与内存 OOM 表现。
date: 2022-10-03
tags: [Kubernetes,调度,容量,排障]
---

### 起因：Pod 一直 Pending 或反复被杀，分不清是申请不足、节点放不下还是超限被处理

K8s 调度和容器限制分属两套机制：调度器看 requests 决定 Pod 放到哪个节点，运行时按 limits 用 cgroup 限制实际使用。排障常把二者混在一起，以为申请了内存就不会被杀，或设了 CPU 上限就等于调度预留。弄清二者行为，才能解释 Pending、限流、OOMKill 现象。

### requests 决定调度，limits 决定上限

requests 是调度承诺：调度器根据节点可分配量与所有 Pod 的 requests 总和挑选节点，节点上 requests 加起来超过可分配容量，新 Pod 就排不上去。limits 是运行上限：CPU 超了会被限流降速，内存超了会触发 OOMKill。二者不必相等，requests 保证基本可用余量，limits 限制突发上限。

```yaml
resources:
  requests:
    cpu: "250m"
    memory: "256Mi"
  limits:
    cpu: "500m"
    memory: "512Mi"
```

CPU 以毫核为单位，内存用 Mi、Gi 等单位。requests 设得过高会造成节点预留浪费，集群看起来没满却调度不上；limits 设得过低，正常突发就被限流或杀掉。压测拿到真实占用曲线后再调，不要直接按机器核数拍脑袋填。

### 三种 QoS 与驱逐顺序

K8s 根据 requests 与 limits 是否相等、是否设置，把 Pod 分成三类 QoS：`Guaranteed` 是 CPU 与内存的 requests 都等于 limits；`Burstable` 是设置了部分 requests 但未达到 Guaranteed；`BestEffort` 是完全没设 requests 和 limits。节点资源紧张时，驱逐倾向从 BestEffort 到 Burstable，Guaranteed 最后被处理。

| QoS 类别 | 判定条件 | 资源紧张时的驱逐倾向 |
| --- | --- | --- |
| Guaranteed | CPU、内存 requests 均等于 limits | 优先级最高，最后被驱逐 |
| Burstable | 设了 requests 但未满足 Guaranteed | 按内存用量相对 requests 排序处理 |
| BestEffort | 未设任何 requests/limits | 最先被驱逐，稳定性最弱 |
| 节点级保护 | 系统预留与 eviction 阈值 | 保留给系统组件与关键负载 |

驱逐排序不只看 QoS 类别，Burstable 内部还要比较实际内存用量超出 requests 的幅度。给关键服务配 Guaranteed 或合理 requests，能降低被节点紧张时波及的概率。

### CPU 限流与内存 OOM 的不同表现

CPU 超限的后果是节流：容器被限制在核数内运行，表现为延迟升高、请求排队，进程不会被直接杀死。内存超限则硬上限：超过 limit 的进程被 OOMKill，容器重启，表现为 CrashLoopBackOff 或退出码 137。两类问题现象不同，排查方向也不同。

```sh
kubectl top pods <pod> -c <container>
kubectl describe node <node>
```

看 CPU 是否被限流，结合容器运行时长与延迟曲线判断；看内存是否逼近上限，关注是否有缓存泄漏或未释放的大对象。退出码 137 通常对应 SIGKILL，多数是内存超限或被驱逐，需要对照事件与节点压力记录。

### describe node 的 Allocated resources 读法

节点描述里的已分配资源分两列：requests 与 limits，分别显示 CPU、内存以及可扩展资源的总量和占节点容量比例。看 requests 列判断调度余量，看 limits 列判断运行时上限总和。如果 requests 已占满而 limits 还有空间，节点会拒绝新 Pod，但存量容器仍可能突发到 limits。

```sh
kubectl describe node <node>
# 关注 Allocated resources 段：
#  CPU requests / limits 占容量百分比
#  memory requests / limits 占容量百分比
#  每个 Pod 的资源条目
```

再结合 `kubectl top` 看实际用量，区分“申请过高”还是“真实不足”。节点事件里记录驱逐、压力与镜像拉取等原因，配合资源条目一起判断。容量规划看 requests 预留水位，性能调优看 limits 与实际峰值的差距。

### 配置 requests/limits 的常见误区

常见误区一是不设 limits，容器可以吃光节点内存，影响同节点其他 Pod。误区二是 requests 与 limits 拉得过大，节点预留虚高，集群碎片严重。误区三是把 limits 当承诺配置，忽视它只是运行上限。还有一类是只按测试环境配置上线，没覆盖生产峰值与突发。

调整前先采集一段时间的实际 CPU、内存分布，按峰值余量定 limits，按稳态负载定 requests。不同工作负载区别对待：在线服务留突发余量，批处理可按任务峰值固定上限。定期复核资源条目，清理长期闲置的超配 Pod。

节点上的可分配容量还要扣除系统预留与守护进程占用，并不是整机核数内存全部分给业务 Pod。调度器在预留之后的余量上计算 requests 总和。节点压力达到驱逐阈值时，按 QoS 与实际用量排序回收，关键组件与预留资源优先保留。查看节点容量时同时关注可分配量与已分配比例。资源条目要和监控曲线成对核对，不能只凭配置数字判断余量，否则容易把长期超配误读成节点资源紧张。

CPU 限流容易被误判成应用慢：容器没有被杀，只是运行速度被压低，表现为相同请求耗时变长、队列堆积。对照容器运行时长与 CPU 使用率曲线，再看是否有限流指标。内存问题则更直接，超过上限进程被终止，重启次数与退出码是主要线索，结合日志判断是泄漏还是突发峰值。

配置资源时先采集稳态负载与峰值，requests 覆盖常态余量，limits 给突发留空间。批量任务与在线服务区别对待：批处理可按任务峰值固定，在线服务关注延迟余量。定期复核超配 Pod，把长期低于 requests 的条目下调，把频繁触限的条目上调，避免集群碎片与资源浪费并存。

调度失败事件里常见的资源不足、污点不匹配、卷未绑定，分别对应不同检查方向。资源不足看 requests 与节点余量，污点容忍看节点标签与容忍配置，存储绑定看 PVC 状态。不要一看到 Pending 就盲目调大资源，先定位是哪一类约束阻止了调度。

资源对象变更后观察新调度结果与运行状态，确认调整生效。把 requests、limits 与实际监控曲线定期对照，形成容量基线。节点压力事件纳入巡检，提前发现即将达到驱逐阈值的节点与负载偏高的 Pod。

调资源前后对比调度事件与运行指标，确认瓶颈确实在容量而非配置错误。

资源评估还要考虑突发与余量，在线服务避免把 limits 压到峰值边缘，批处理关注单次任务的资源占用。节点上混合部署不同 QoS 负载时，优先保障关键业务的预留与驱逐顺序。

资源条目调整后观察一段时间监控曲线，确认新配置既不浪费也不触限。

记录每次资源调整前后的监控对比，作为容量基线参考。

### 本章要点

- requests 用于调度预留，决定 Pod 能否落到节点；limits 是 cgroup 运行上限，二者机制不同、不必相等。
- Guaranteed、Burstable、BestEffort 三类 QoS 决定节点紧张时的驱逐倾向，关键负载优先配 Guaranteed 或合理 requests。
- CPU 超限表现为限流降速、延迟升高；内存超限触发 OOMKill，退出码常见 137，二者排查方向不同。
- describe node 的 Allocated resources 分别看 requests 调度余量与 limits 上限总和，再配合 top 对比真实用量。
- 按稳态定 requests、按峰值定 limits，定期复核超配与闲置，避免不设上限或预留虚高两类极端。
