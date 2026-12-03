---
title: 推理服务扩缩容：按什么指标扩才不浪费
description: 排队长度与 KV Cache 才是真信号：vLLM 指标接 HPA 的配置、冷启动空窗与拒绝策略的取舍。
date: 2026-05-15
tags: [AI,推理,容量]
---

### 起因：大促前把副本加到三倍，P99 还是 8 秒

周四晚，智能问答转圈十几秒才出第一个字。值班同学看 QPS 与上周同一时段持平、GPU 利用率只到 70%，判断"副本不够"，把服务从 6 个副本拉到 18 个。二十分钟后 P99 只从 9.2 秒降到 8.4 秒，TTFT 仍在 4 秒以上。第二天复盘看清两件事：单请求输入从 800 token 涨到 2600，同样 QPS 意味着近三倍 prefill；新副本加载 14 GB 权重花了四分半，扩容生效时高峰已过。

### 先分清三种"慢"：排队、prefill、decode

先把那次事故拆开：慢发生在哪一段，决定了该看哪个指标。一次推理请求在计算上分两段，扩缩容必须对准真正排队的那一段：

- prefill：把输入 prompt 一次性算完，产出第一个 token。计算量与输入长度成正比，吃的是算力。
- decode：逐 token 生成，每一步都要把 KV Cache 读一遍，吃的是显存带宽。
- 排队：请求已经到达，但没有空闲的 batch slot，或显存里没有足够的 KV blocks 可分。

三者的表象不同：TTFT 高而每 token 时间（TPOT）正常，通常是 prefill 太重或排队太长；TTFT 正常但输出很慢，多半是 decode 阶段 batch 太大或显存带宽吃满；两者一起高，才是副本真的不够。

vLLM 启动时会打印两行关键日志，它们就是"显存能撑多少并发"的物理上限，比任何估算都准：

```
$ kubectl logs deploy/vllm-llama3-8b | grep -E "KV cache size|Maximum concurrency"
GPU KV cache size: 1,118,668 tokens
Maximum concurrency for 4,096 tokens per request: 15.61x
```

按这行输出算：4096 token 的请求，单副本最多同时 15 个。如果业务 P95 输入是 2600 token，实际并发上限会更高；但只要插进来一个 12k 的长请求，就会挤掉十几个短请求的 KV 空间，表现为"短请求突然一起变慢"。

### 该扩的信号：从 QPS 换成排队与 KV Cache

QPS 在推理场景几乎必然失真，因为一次请求的成本由 token 数决定，不由次数决定。

| 场景 | 该看的信号 | 为什么 QPS 会骗人 |
| --- | --- | --- |
| 输入突然变长（RAG 召回条数变多） | 在途 token 数、prefill 耗时 | QPS 完全不变，每请求算力翻了近三倍 |
| 输出长度两极分化 | decode 阶段的 KV Cache 占用 | 20 token 与 2000 token 在同一个 QPS 下成本差几十倍 |
| 流量平稳但 P99 爬升 | num_requests_waiting 的 P95 | 排队反映"并发不够"，与到达率无关 |
| 扩容后延迟不降 | 每副本 max-num-seqs 与 batch 上限 | 副本翻倍但每副本只放 1 个请求，总吞吐没变 |
| 夜间高、白天正常 | 共享后端（向量库/数据库）连接数 | 瓶颈不在推理侧，扩副本只会加重后端 |

三个指标的优先级：排队长度（最直接）> KV Cache 使用率（最贴近物理上限）> 单副本吞吐（用来判断参数是否配错）。

### 动手：把 vLLM 的指标接进 HPA

vLLM 默认在 8000 端口暴露 Prometheus 指标。先确认本机到底叫什么名字——这个指标在不同版本改过名，一律以本机输出为准：

```
$ kubectl exec deploy/vllm-llama3-8b -- curl -s localhost:8000/metrics \
    | grep -E "^vllm:(num_requests_waiting|num_requests_running|kv_cache_usage_perc|gpu_cache_usage_perc)"
vllm:num_requests_waiting 7.0
vllm:num_requests_running 15.0
vllm:kv_cache_usage_perc 0.93
```

老版本里 KV Cache 指标叫 `gpu_cache_usage_perc`，新版本改成了 `kv_cache_usage_perc`；脚本里两条都匹配，升级时才不会突然取不到值、静默变成"永远不扩"。

接着在 prometheus-adapter 里把它暴露成 Pod 级指标，再让 HPA 按"平均每副本排队数"扩：

```
# prometheus-adapter 自定义规则片段
- seriesQuery: 'vllm:num_requests_waiting{namespace!="",pod!=""}'
  resources:
    overrides:
      namespace: {resource: "namespace"}
      pod: {resource: "pod"}
  name:
    matches: "^(.*)$"
    as: "vllm_waiting"
  metricsQuery: 'avg(<<.Series>>{<<.LabelMatchers>>}) by (<<.GroupBy>>)'
```

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: vllm-llama3-8b
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: vllm-llama3-8b
  minReplicas: 4
  maxReplicas: 20
  metrics:
    - type: Pods
      pods:
        metric:
          name: vllm_waiting
        target:
          type: AverageValue
          averageValue: "2"
  behavior:
    scaleUp:
      stabilizationWindowSeconds: 0
      policies:
        - type: Percent
          value: 100
          periodSeconds: 60
    scaleDown:
      stabilizationWindowSeconds: 600
      policies:
        - type: Pods
          value: 1
          periodSeconds: 120
```

改完先确认指标真的能被 API 读到，再看 HPA 的推荐值：

```
$ kubectl get --raw "/apis/custom.metrics.k8s.io/v1beta1/namespaces/infer/pods/*/vllm_waiting" | head -c 200
$ kubectl describe hpa vllm-llama3-8b | tail -4
AbleToScale  True  ReadyForNewScale  recommended size: 9, current size: 6
```

`averageValue: "2"` 的意思是平均每个副本排队超过 2 个就扩。这个数不能拍脑袋：先看历史数据里 P95 排队到多少时 TTFT 仍在 SLA 内，把它当阈值。缩容窗口给 10 分钟、每次只缩 1 个，是因为模型加载慢，缩错一次要四分钟才补得回来——缩容过快会变成"刚缩完又来流量"的反复启停，比不扩更糟。

### 扩展指标扩不动的四个硬约束

1. 副本启动时间远大于流量爬升时间。8B 模型十几 GB 权重，从节点拉镜像到权重进显存通常 3–6 分钟。按"P99 超阈值才扩"必然滞后，要么提前按趋势扩，要么常驻最小副本。
2. 显存是并发的天花板，不是 CPU。同一张 80 GB 卡，`--gpu-memory-utilization 0.90` 留 10% 给碎片后 KV blocks 数量就固定了；`--max-num-seqs` 设得过大只会触发 preemption（请求被踢出重算），延迟反而抖动。
3. 副本数与每副本并发是乘法关系。`--max-num-seqs 8` 时 3 副本就是 24 并发；副本加到 6 但参数没改，只有 48 的一半不到，于是"扩了没效果"的结论，其实是参数没跟上。
4. 共享后端往往先被打满。向量库连接池上限 100，18 个副本各开 10 个连接就是 180，直接超限报错。扩推理副本之前，先把后端连接池与限流算一遍。

### 冷启动与预热：扩容空窗怎么填

- 常驻池：`minReplicas` 取峰值的三成左右，大促期间不缩到 0；从 0 扩到 5 在推理场景通常来不及。
- 预热探针：Pod 起来后先打一次 1 token 的 dummy 请求，确认权重真的进了显存再置 Ready；readinessProbe 指向 `/health`，不要用 `/v1/models`——后者在加载过程中也可能返回。
- 前缀缓存：开启 `--enable-prefix-caching`，系统提示词、few-shot 示例这类相同前缀可以复用 prefill 结果，长系统提示的场景能省掉相当一部分首 token 时间。
- 应急池：大促前把 `maxReplicas` 提前调高并预热，避免 GPU 节点池没有空卡、HPA 扩出来全是 Pending。
- 拒绝要早：把排队上限设成"P95 排队 3 秒对应的人数"，超了立刻返回 429 并给出重试提示。让用户等 30 秒再超时，既占着 KV 又拿不到结果，是最贵的排队方式。

### 三档容量：常驻、弹性、应急各管什么

- 常驻池：覆盖日常基线，`minReplicas` 固定不参与弹性，作用是"任何时刻都有人接"。它的成本是固定的，但换来了不需要等模型加载。
- 弹性池：按排队指标扩，上限受 GPU 节点池配额约束；评估窗口 60 秒一次，扩得快、缩得慢，避免来回抖。
- 应急池：大促、发布会这类可预知峰值，提前把 `maxReplicas` 调到上限并预热到目标副本数，峰值过后按天为单位收回，而不是一过峰就缩。
- 还有一档不叫池：降级。把长文总结、批量生成这类非核心功能的并发上限压到平时的三分之一，把 KV 让给主链路。削峰比扩容便宜，也比扩容快——扩容要等四分钟，降级一个开关就能生效。

空窗期到底该扩还是该降级，判断依据只有一条：这波流量是"短时尖峰"还是"台阶式上涨"。尖峰优先降级加排队上限，台阶式上涨才值得加机器并调整常驻池。
### 本章要点

- 判断该不该扩看排队长度与 KV Cache 使用率，QPS 在长输入场景会严重失真
- 先分辨慢在 prefill、decode 还是排队：TTFT 高多为 prefill 或排队，TPOT 高多为 decode 或 batch 过大
- HPA 阈值来自"排队到多少时 TTFT 仍达标"，缩容窗口必须覆盖模型加载时间
- 总并发等于副本数乘以每副本 max-num-seqs，只加副本不改参数等于没扩
- 扩副本之前先算后端连接池，向量库与数据库通常比推理先被打满
- 扩容有分钟级空窗，靠常驻池、预热探针与大促前预留填平