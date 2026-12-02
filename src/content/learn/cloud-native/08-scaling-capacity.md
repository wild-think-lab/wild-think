---
title: 第 8 章 · 弹性与容量：HPA、KEDA 与"扩容没用"
module: 熟练篇
summary: 讲清副本扩缩口径与预留分母、防抖窗口和自定义指标，对比事件驱动缩零代价，排查扩容无效。
minutes: 45
---

## 一、先弄懂它是什么

把弹性伸缩想成奶茶店按排队人数调吧台：排队变长就加一个工位，队伍变短就撤工位。调工位的依据是"人均负荷"，而人均负荷要先知道每个工位预留了多大操作面（requests）；预留面写大了，利用率永远偏低，预留面写小了，人一进来就挤。自动扩缩器每隔一段周期看一次指标，算一遍该有多少工位，再决定加还是撤。

一句话定义：HPA（HorizontalPodAutoscaler）按资源或自定义指标在最小与最大副本之间自动增减工作负载副本；KEDA 在 HPA 之上接事件源，按队列积压、消息数等触发扩缩，支持缩到零。边界：弹性只调副本数，不解决下游瓶颈、慢启动和容量碎片；扩不上去时先看前提与下游，不要只怪算法保守。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| HPA | 水平 Pod 自动扩缩器，按指标在 minReplicas 与 maxReplicas 之间增减副本 |
| 副本 | 同一工作负载同时运行的 Pod 数量，多副本分散流量并提供冗余 |
| requests | 容器向调度器预留的资源量，HPA 算 CPU 利用率时分母取它 |
| 利用率 | 当前实际用量除以 requests 的比值，不是除以 limits |
| 指标同步周期 | HPA 从指标源拉取最新数值并决策的间隔，默认约 15 秒 |
| 稳定窗口 | 扩缩决策前回看一段历史指标的时长，用来滤掉瞬时毛刺 |
| 自定义指标 | CPU、内存之外的业务指标，如 QPS、队列积压、延迟 |
| autoscaling/v2 | HPA 当前稳定 API 版本，支持资源、Pods、外部三类指标 |
| KEDA | 事件驱动自动扩缩器，把队列、消息流等事件源接到扩缩决策上 |
| scale-to-zero | 无负载时副本缩到 0，有新请求或新消息再从 0 拉起 |
| 冷启动 | 从 0 拉起容器到能接流量的全过程，含拉镜像、起进程、建连接 |
| maxReplicas | 副本数上限，超过它即使指标再高也不会继续扩容 |

## 二、动手：配一套口径正确、不抖动的弹性

**Step 1｜先核对弹性的三个前提**

为什么：指标链路、requests、指标口径缺一件，HPA 拿到的就是 unknown 或算错的利用率，后面调阈值都白搭。

```bash
kubectl top pod -n app
# 预期：列出各 Pod 实际 CPU、内存用量；取不到数说明 metrics-server 链路未通
kubectl describe deployment order-api -n app | grep -A4 "resources"
# 预期：容器段有 requests 与 limits；缺 requests 的容器无法算 CPU 利用率
kubectl get hpa -n app
# 预期：已有 HPA 时看 REFERENCE、副本数与指标列；TARGETS 为 unknown 先查前两项
```

偏差排查：`top` 没输出先修 metrics-server；有 top 但 describe 里没有 requests，先补资源预留，再谈 HPA。注意利用率分母是 requests，把 limits 当分母会得到偏低的利用率，扩容判断整体失真。

**Step 2｜写一个 autoscaling/v2 的 CPU 型 HPA，并读口径**

为什么：副本数由公式算出，理解公式才能判断"该扩几个"是否合理，而不是凭感觉调阈值。

```yaml
# hpa-order-api.yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata: { name: order-api, namespace: app }
spec:
  scaleTargetRef: { apiVersion: apps/v1, kind: Deployment, name: order-api }
  minReplicas: 3
  maxReplicas: 10
  metrics:
  - type: Resource
    resource:
      name: cpu
      target: { type: Utilization, averageUtilization: 60 }
```

```bash
kubectl apply -f hpa-order-api.yaml
kubectl describe hpa order-api -n app
# 预期：Events 与 Current Metrics 段显示当前利用率、目标利用率与计算出的副本数
```

口径：期望副本 = 向上取整（当前副本 × 当前指标值 / 目标值）。例如当前 3 副本、CPU 用量合计对应利用率 90%、目标 60%，期望副本为 ceil(3 × 90 / 60) = 5。利用率 = 当前用量 / requests，requests 写错，整个比例都错。

偏差排查：副本数一直贴在 minReplicas，先看当前利用率是不是真没到阈值；贴着 maxReplicas 且指标仍高，说明上限或节点容量不够，不是算法没扩。

**Step 3｜加防抖行为，压住指标毛刺带来的反复扩缩**

为什么：流量短时冲高、采集毛刺都会让指标上下跳；没有稳定窗口时副本跟着来回变，刚缩完又扩，抖动本身就消耗容量。

```yaml
# hpa-order-api-behavior.yaml
behavior:
  scaleUp:
    stabilizationWindowSeconds: 30
    policies:
    - { type: Percent, value: 100, periodSeconds: 15 }
  scaleDown:
    stabilizationWindowSeconds: 300
    policies:
    - { type: Pods, value: 1, periodSeconds: 60 }
```

```bash
kubectl apply -f hpa-order-api-behavior.yaml
kubectl describe hpa order-api -n app | grep -A6 "Behavior"
# 预期：看到扩容与缩容各自的稳定窗口与扩容速率策略
```

抖动机制：HPA 默认约 15 秒同步一次指标；扩容后缩容侧有一段稳定窗口（默认约 300 秒，可在 `behavior.scaleDown.stabilizationWindowSeconds` 调整），窗口内指标即使回落也不立刻缩，避免"刚缩完又来流量"。毛刺表现为副本数短时间内上下跳、Pod 反复拉起销毁；对策是拉长缩容稳定窗口、限制单次缩容数量，并核对指标采样是否平滑。

偏差排查：缩容过于激进就把 scaleDown 窗口调长、单次只缩 1 个；扩容过于迟钝才调 scaleUp 窗口，不要把两侧窗口都压到很短。

**Step 4｜把瓶颈对不上的服务换成自定义指标**

为什么：CPU 不高但用户感到慢，常见于等待下游、排队、I/O 密集；这时 CPU 指标反映不出瓶颈，要换成 QPS、队列长度或延迟这类业务指标。

```yaml
# hpa-order-api-custom.yaml
metrics:
- type: Pods
  pods:
    metric: { name: http_requests_per_second }
    target: { type: AverageValue, averageValue: 100 }
```

偏差排查：`kubectl get hpa` 的指标列应显示业务指标名与平均值；自定义指标要由指标适配器暴露到 HPA，取不到时 describe Events 会写 metric 缺失，先确认指标源在线、指标名与标签对得上。

**Step 5｜用 KEDA 接事件源，并评估缩到零的代价**

为什么：队列积压、任务消费这类场景有明确的"待处理量"，比 CPU 更适合做扩缩依据；KEDA 按事件源触发，可把副本缩到零。

```yaml
# scaled-worker.yaml
# keda.sh 是 KEDA 的 API 组，不是网址
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata: { name: mq-worker, namespace: app }
spec:
  scaleTargetRef: { name: worker }
  minReplicaCount: 0
  maxReplicaCount: 30
  triggers:
  - type: rabbitmq
    metadata:
      queueName: orders
      mode: QueueLength
      value: "20"
```

```bash
kubectl get scaledobject -n app
# 预期：看到 worker 的当前副本与触发指标；无积压时副本逐步降到 0
```

scale-to-zero 的代价：缩到零后，新消息进来要从 0 拉起，经历冷启动；队列里积压的消息不会丢（仍持久化在队列），但在新副本就绪前消费延迟会升高。对延迟敏感的在线服务应保留最小副本或预热实例，不要盲目缩零。

偏差排查：事件源连不上时 ScaledObject 事件会报鉴权或连接失败；积压很高却不扩容，核对阈值 `value`、maxReplicaCount 与下游消费者能力。

**Step 6｜按五个原因走一遍"扩了没效果"排查**

为什么：扩容无效大多不是 HPA 不工作，而是前提、上限、下游或冷启动问题，逐项排除最快。

```bash
kubectl describe hpa order-api -n app
# 预期：Events 写明指标缺失、已达上限或目标副本无法落地
kubectl get pods -n app | grep Pending
# 预期：有 Pending 说明新副本调度不上去；再 describe 看资源或亲和事件
```

五个原因依次核对：容器没写 requests，利用率算不出；maxReplicas 太小或节点资源不足，新副本 Pending；瓶颈在下游数据库连接池、缓存或第三方接口，加副本只是加压力；冷启动太长，扩容完成时高峰已过；指标滞后或指标与真实瓶颈不相关，扩错了方向。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| HPA 指标列一直 unknown | metrics-server 链路未通，或容器没写 requests | `kubectl top pod` 是否出数；describe Deployment 查 resources.requests |
| 利用率偏高却迟迟不扩容 | 指标口径错把 limits 当分母，或已达 maxReplicas | 核对 requests 与 limits；`get hpa` 看副本是否贴在上限 |
| 副本短时间内上下反复跳 | 指标毛刺，缩容稳定窗口太短 | describe HPA 的 Behavior；调大 scaleDown 稳定窗口与单次缩容数 |
| CPU 很低但用户仍喊慢 | 瓶颈在等待下游或排队，CPU 指标对不上 | 查下游连接池、延迟与队列长度；换 QPS/积压等自定义指标 |
| 副本数涨了但 Pod 一直 Pending | 节点资源不足、亲和不满足或配额打满 | `describe pod` 看 Events；`describe node` 看 Allocated resources |
| 缩到零后首批请求很慢 | 从 0 拉起的冷启动，含拉镜像、起进程、建连接 | 看冷启动时长；评估保留最小副本或预热实例 |
| 队列积压很高却不加副本 | KEDA 事件源鉴权失败、阈值过高或上限卡住 | 查 ScaledObject 事件、trigger 阈值与 maxReplicaCount |

## 四、五个坑

1. **把利用率分母当成 limits**：HPA 算 CPU 利用率时除以的是 requests，不是 limits。错了会怎样：按 limits 算出来的利用率整体偏低，该扩容时不扩，流量打满后限流或超时。写资源预留时先确认 requests 是按历史实测留的，再把 limits 设成突发上限。
2. **只配扩容不配缩容防抖**：默认策略在毛刺下会跟着短时冲高扩、跟着短时回落缩。错了会怎样：副本反复拉起销毁，刚缩完又扩，容量被抖动白白消耗，日志里全是启停事件。用 `behavior` 给缩容侧留稳定窗口、限制单次缩容数量，让扩缩都看一段历史再决策。
3. **用 CPU 指标治理 CPU 不高的慢服务**：I/O 等待、排队等下游阻塞时 CPU 往往空闲。错了会怎样：HPA 看着 CPU 正常就不扩容，用户侧延迟却持续恶化。先定位瓶颈类型，等待类、队列类服务换 QPS、积压长度或延迟指标。
4. **以为缩到零只省钱没代价**：scale-to-zero 省下闲置副本，但从 0 拉起有冷启动，积压消息虽不丢，消费延迟在新副本就绪前会升高。错了会怎样：在线接口首请求超时，或消息队列在大促瞬间堆积。延迟敏感场景保留最小副本，离线任务才考虑缩零。
5. **扩容前不评估下游容量**：HPA 加的是副本，数据库连接池、缓存、下游接口不会跟着扩。错了会怎样：副本越多打到下游的连接越多，下游先被压垮，上游加副本反而让故障更早爆发。扩容前先算下游连接上限与承载，必要时同步扩下游或限流。

## 五、检查清单

```text
[ ] 会跑 kubectl top 与 describe HPA，先确认 metrics-server、requests、指标口径三个前提
[ ] 能写出期望副本公式，并说清利用率分母是 requests 不是 limits
[ ] 会在 autoscaling/v2 里配 CPU 利用率指标，读懂 Current Metrics 与 Events
[ ] 知道默认约 15 秒同步一次指标，会用 behavior 稳定窗口压住毛刺抖动
[ ] 能为等待下游或排队类服务换成 QPS、积压长度等自定义指标
[ ] 会用 KEDA 接事件源，说清 scale-to-zero 省下什么、付出什么冷启动代价
[ ] 扩容无效时能按五个原因逐项核对：requests、上限与节点、下游瓶颈、冷启动、指标相关性
[ ] 练习目录里保留 CPU 型与自定义型两份 HPA YAML，敢调阈值复现扩缩判断
```
