---
title: HPA/VPA 速查
summary: HPA 命令与指标类型，防抖参数，VPA 模式，扩不动排查顺序，指标采集依赖与版本变更五个坑。
group: 容器与 K8s
order: 2
tags: [Kubernetes, 弹性, 容量]
---

### 查看与关键行

HPA（水平自动伸缩）按指标调整副本数，VPA（垂直自动伸缩）调整单 Pod 的资源配额。先看 HPA 当前副本、期望副本与指标取值，再判断为什么扩或缩。

```bash
kubectl get hpa                              # 列出所有 HPA
kubectl describe hpa app-hpa                 # 详情：指标、条件、事件
kubectl get hpa app-hpa -o yaml             # 完整清单，看 behavior 与指标源
kubectl top pods -l app=myapp                # 核对 Pod 实际资源用量
```

`describe` 里重点看四组信息：当前副本与期望副本、Metrics 指标取值与目标、Conditions 伸缩条件、Events 扩缩容记录。`ScalingLimited=True` 表示已到 min 或 max 边界，不是 HPA 没工作。`kubectl top` 依赖 metrics-server，取不到数时先确认采集组件正常。

### 指标类型

HPA 支持三类指标：Resource 用 Pod 上的 CPU/内存利用率，Pods 用自定义指标按 Pod 平均，Object 用对象级指标（如 Service 的 QPS）。

```yaml
metrics:
- type: Resource
  resource:
    name: cpu
    target: {type: Utilization, averageUtilization: 60}
- type: Pods
  pods:
    metric: {name: qps}
    target: {type: AverageValue, averageValue: 100}
- type: Object
  object:
    metric: {name: requests_per_second}
    describedObject: {apiVersion: v1, kind: Service, name: svc}
    target: {type: Value, value: "500"}
```

Resource 利用率按 Pod 的 `requests` 计算，没设 request 算不出利用率。Pods 指标是每个 Pod 的平均值，Object 指标挂在指定对象上。指标来源可以是 metrics-server（CPU/内存）或 Prometheus Adapter / External Metrics 服务（自定义指标）；自定义指标取不到时，HPA 会显示 `<unknown>`。

### behavior 防抖

默认伸缩容易在阈值附近反复横跳，`behavior` 配置稳定窗口与扩缩策略，让扩容快、缩容慢。

```yaml
behavior:
  scaleUp:
    stabilizationWindowSeconds: 30
    policies:
      - {type: Percent, value: 100, periodSeconds: 15}
  scaleDown:
    stabilizationWindowSeconds: 300
    policies:
      - {type: Pods, value: 2, periodSeconds: 60}
```

`scaleUp` 窗口短、策略激进，高峰快速补副本；`scaleDown` 窗口长，避免流量回落立刻缩容造成抖动。策略 `type` 支持 Percent（百分比）与 Pods（固定个数），`periodSeconds` 是每段策略生效周期。 stabilization 窗口内取最保守的值作为决策依据。

### VPA 三种模式

VPA 调整单 Pod 的 CPU/内存配额，`updateMode` 决定是否自动改。三种模式：`Off` 只给建议不改动，`Initial` 只在 Pod 启动时应用，`Auto` 自动更新（需要重建 Pod）。

```yaml
apiVersion: autoscaling.k8s.io/v1
kind: VerticalPodAutoscaler
spec:
  updatePolicy: {updateMode: "Off"}
```

```bash
kubectl describe vpa app-vpa | grep -A5 "Container Recommendations"
```

VPA 推荐值分 request 与 limit，`Off` 模式下只看推荐、人工调整。VPA 与 HPA 不要在同一 CPU/内存指标上同时用，两者会互相打架：HPA 加副本、VPA 调配额，决策相互抵消。VPA 自动改配额会触发 Pod 重建，有中断窗口，生产常用 `Off` 拿建议。

### 常用组合：扩不动排查链路

```bash
# ① 指标是否真的高：先看 Pod 实际用量
kubectl top pods -l app=myapp

# ② HPA 指标有没有值：<unknown> 说明采集失败
kubectl describe hpa app-hpa | grep -A5 Metrics

# ③ 是否撞到边界：ScalingLimited 看 min/max
kubectl describe hpa app-hpa | grep Conditions

# ④ 扩容后 Pod Pending：查节点资源与 request
kubectl get pods -l app=myapp
kubectl describe pod <pending-pod> | grep -A5 Events

# ⑤ 核对 request 是否设置（利用率指标依赖 request）
kubectl get deploy app -o yaml | grep -A4 resources
```

排查顺序固定为：指标真不高 → HPA 取不取得到值 → 是否触达 min/max → 节点有没有资源 → request 设没设 → metrics-server 是否正常。瓶颈不在 CPU 时，单纯靠 CPU 指标扩容无效，应改用 QPS、队列长度等自定义指标。

### 输出怎么读

`kubectl get hpa` 的 `TARGETS` 列口径是"当前值/目标值"：CPU 显示百分比，自定义指标显示数值。当前值 `<unknown>` 表示指标采集不到；当前值高于目标但副本没涨，查 Conditions 与边界。

| 输出项 | 正常值 | 异常含义 |
| --- | --- | --- |
| TARGETS 当前值 | 有具体数值 | `<unknown>` 采集失败或 request 缺失 |
| Desired replicas | 随指标变化 | 长期等于 min 或 max 看是否撞边界 |
| ScalingActive | True | False 时指标源不可用，HPA 不决策 |
| ScalingLimited | False | True 表示已到 min/max，无法继续伸缩 |
| `kubectl top` | 有 CPU/内存值 | 无数据先查 metrics-server |

Conditions 里 `AbleToScale` 表示能否伸缩，`ScalingActive` 表示指标是否活跃，`ScalingLimited` 表示是否受限。三个条件组合判断比单看副本数准确。

### 判据表

| 现象 | 原因方向 | 处置 |
| --- | --- | --- |
| Metrics `<unknown>` | metrics-server 或 request 缺失 | 修采集组件，补 Pod request |
| ScalingLimited=True | 触达 min/max | 放宽副本范围，或确认瓶颈容量 |
| 扩容后 Pod Pending | 节点资源不足 | 加节点或降低 request/limit |
| 反复扩缩 | 缺稳定窗口 | 配 behavior 的 stabilizationWindow |
| 扩容无效 | 瓶颈不在 CPU | 改用排队/QPS 等自定义指标 |

### 五个坑

1. **不设 request 就用 CPU 利用率**：HPA 按 request 算利用率，没设 request 时指标为 `<unknown>`，HPA 无法决策；资源配额要随容器一起声明。
2. **VPA 与 HPA 同指标并用**：一个加副本、一个调配额，决策相互抵消；同指标只留一种伸缩方式，另一种用于观察建议。
3. **只扩副本不看冷启动**：副本刚拉起需要预热，高峰已过新 Pod 才就绪；结合启动时间与队列指标提前扩容。
4. **minReplicas=1 且单点依赖**：唯一副本所在节点故障会瞬间无服务；关键业务至少保留多副本，HPA 下限不要压到 1。
5. **API 版本与采集组件不匹配**：HPA 经历过 `autoscaling/v2beta2` 到 `v2` 的 API 变更，字段结构有差异；集群版本升级后核对 HPA 清单版本，自定义指标还依赖对应的 Adapter 或 External Metrics 服务，具体兼容矩阵以官方文档为准。
