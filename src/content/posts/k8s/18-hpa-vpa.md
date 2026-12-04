---
title: K8s 自动扩缩容：HPA、VPA 与"扩容了但没用"
description: metrics-server 前提，HPA 算法与稳定窗，VPA/HPA 的 CPU 冲突，扩容无效五类原因。
date: 2024-11-28
tags: [Kubernetes,调度,容量]
---

### 起因：配了自动扩缩容，指标上去了副本也加了，业务还是慢

HPA/VPA 看似配置几行 YAML 就能自动伸缩，但实战中常出现"扩容了但没用"：副本增加，延迟没降，甚至资源更紧张。问题往往不在扩缩容本身，而在指标选择、容量余量、就绪速度与下游瓶颈。本篇讲清 metrics-server 前提、HPA 扩缩算法与稳定窗、VPA 与 HPA 的冲突边界，以及扩容无效的五类真实原因；不展开各云厂商托管组件细节。

### metrics-server 前提与指标来源

HPA 靠指标驱动，集群里要先有 metrics-server 采集 Pod CPU、内存等资源指标，否则 HPA 拿不到数据、无法计算副本数。自定义指标（QPS、队列长度）需要接入相应指标管道。先确认 `kubectl top pod` 能出数据，再谈扩缩容策略；指标链路不通，HPA 只会停在初始副本或报缺少指标。

```bash
kubectl top pod -l app=api
kubectl get deployment order -o jsonpath='{.spec.replicas}'
```

指标口径要和瓶颈对齐：CPU 高不代表请求积压，内存高也不一定是吞吐瓶颈。业务真正卡住可能在下游数据库、缓存或外部接口，这些资源不在 Pod 指标里。上线 HPA 前先观察基线：空闲、高峰、峰值各是什么指标水平，避免按默认百分比拍脑袋定目标值。

除资源指标外，HPA 还可接自定义与外部指标，如 QPS、队列长度、并发连接数；这类指标需要对应的指标适配器暴露给 HPA。选指标先回答瓶颈在哪：计算密集型看 CPU，内存敏感看内存，吞吐与排队更适合用请求数或队列深度。指标采样有间隔，突增流量在采集周期内不会立刻反映到副本数，短时尖峰要靠应用自身缓冲与限流吸收，不能指望 HPA 实时跟上。

指标缺失或适配器未就绪时，HPA 事件会报缺少 metric，副本保持初始值；排查先确认 metrics-server 或自定义指标管道健康，`kubectl top` 与 HPA 描述里能看到当前指标值。目标利用率不是越低越好：过低副本数虚高、浪费资源，过高则高峰来不及扩容。结合容量基线定目标值，留出应对突发的余量，再用压测验证伸缩响应是否跟得上业务曲线。

### HPA 扩缩算法与稳定窗

HPA 按公式计算期望副本：`desiredReplicas = ceil(currentReplicas * currentMetric / desiredMetric)`，同时受最小最大副本与指标类型约束。扩缩通过 `behavior` 配置稳定窗口：扩容可以较快响应，缩容用较长稳定窗避免抖动——指标短暂回落就缩副本，指标再涨又扩容，副本数来回横跳。

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: order
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: order
  minReplicas: 2
  maxReplicas: 10
  metrics:
  - type: Resource
    resource:
      name: cpu
      target:
        type: Utilization
        averageUtilization: 60
  behavior:
    scaleDown:
      stabilizationWindowSeconds: 300
```

算法只看当前指标与目标比例，不感知队列积压与下游能力。扩缩速率可设 `selectPolicy` 与窗口，扩容过快会把压力瞬间转移到下游，缩容过慢又占着资源。调参先在压测下观察副本曲线、指标回落与延迟变化，找到不抖动也不滞后的区间。

稳定窗分别作用于扩容与缩容：扩容窗口短一些，让流量上来时尽快加副本；缩容窗口拉长，避免指标短暂回落就撤副本、再次上涨又扩容形成抖动。窗口内取指标最值或平均值按策略计算，副本数变化还受 minReplicas、maxReplicas 上下限约束。HPA 每次调和基于当前观测值，历史趋势不参与预测，持续爬坡的流量要靠提前容量规划，而不是等指标触顶再扩。

扩缩容事件记录在 HPA 状态与事件里，能看到为什么加副本、加了多少。排查滞后先看指标采集间隔、稳定窗设置与副本上限是否触顶，再看新副本就绪时间。多指标并存时 HPA 按各自计算取期望副本的较大值，配置前确认哪条指标是主瓶颈，避免互相干扰。

### VPA 与 HPA 的冲突边界

VPA 调整的是 Pod 资源 requests/limits，HPA 调整副本数。两者同时基于 CPU 伸缩会互相打架：VPA 改 requests 改变 CPU 利用率计算，HPA 据此再加副本，目标反复漂移。官方建议：按 CPU 维度不要 HPA 与 VPA 同时用；VPA 更适合固定副本下的资源配额修正，HPA 适合靠加副本分摊负载的场景。

```bash
kubectl get vpa
kubectl describe hpa order
```

VPA 改资源配额可能触发 Pod 重建，重建期间有短暂中断；自动模式下要评估驱逐频率。选型判断：负载靠横向加实例分担用 HPA；单实例资源长期配错、需要自动修 requests 用 VPA。混合架构里可以分层：不同工作负载各选一种，而不是同一个 Pod 同时接两套伸缩。

VPA 分初始、自动、推荐三种模式：自动直接改 requests 并重建 Pod，推荐只给建议不改动，初始只在 Pod 创建时设置。它依据历史观测调整配额，不保证响应突发峰值；配额修得过高会浪费节点资源，过低仍会被 OOM。结合 HPA 使用时，通常让 VPA 管资源、HPA 管副本，但不要让两者都基于 CPU 同时动作，否则目标反复漂移、伸缩振荡。

判断某个工作负载该用哪种：无状态、可水平复制、瓶颈在计算吞吐的，HPA 加实例更直接；单实例内存或 CPU 长期偏离合理值、副本不宜随意扩的，先用 VPA 修配额。控制器侧同时记录 VPA 推荐值与实际 requests，定期复核推荐是否被业务接受。两者边界不清时，先压测看瓶颈落在单实例资源还是实例数量，再选伸缩方向。

### 扩容了但没用的五个原因

第一，requests 没设或设错：HPA 按利用率计算，资源配额缺失导致指标失真，副本加了也分不到实际容量。第二，指标选错：用 CPU 指标扩一个卡在 I/O 或下游等待的服务，CPU 不高但请求在排队。第三，就绪慢：新 Pod 启动、探针通过、加载缓存需要时间，副本数先上去，流量还接不住。第四，节点无余量：集群节点 CPU/内存已满，新 Pod Pending，HPA 想扩也排不上。第五，下游瓶颈：数据库、缓存、外部接口已打满，前端加副本只会把更多并发压到同一个瓶颈上。

| 环节 | 关键点 | 常见误区 |
| --- | --- | --- |
| 指标链路 | metrics-server 出数据后 HPA 才可算 | top 无数据就配 HPA，停在初始副本 |
| 扩缩算法 | 按当前/目标比例算期望副本 | 以为 HPA 能感知队列积压 |
| 稳定窗 | 缩容长窗口防抖动 | 指标一回落就缩，副本来回横跳 |
| 伸缩方式 | HPA 加副本，VPA 修配额 | 同一 Pod 同时用两套 CPU 伸缩 |

排查扩容无效先看新副本是否真就绪、是否 Pending，再看指标是否对应真实瓶颈，最后压下游依赖。容量规划要给节点留余量，HPA 最大副本不能超过集群可承载。扩缩容是把已有能力水平铺开，不能突破下游与节点的硬上限；副本曲线、延迟、下游指标一起看，才能判断扩容是否真的缓解了压力。

### 本章要点

- 先确认 metrics-server 出指标，`kubectl top pod` 有数后 HPA 才有计算依据；指标口径要对齐真实瓶颈。
- HPA 按 `current * currentMetric/desiredMetric` 算副本，behavior 稳定窗防止缩容抖动，扩容过快会压垮下游。
- VPA 修资源配额、HPA 加副本，不要对同一 Pod 同时按 CPU 用两套；VPA 重建 Pod 要评估中断。
- 扩容无效五因：requests 缺失、指标选错、就绪慢、节点无余量、下游瓶颈。
- 排查顺序：副本是否就绪/Pending → 指标是否对应瓶颈 → 压下游依赖，容量留节点余量。
- HPA 只铺开已有能力，突破不了下游与节点上限；副本曲线、延迟、下游指标结合判断效果。
