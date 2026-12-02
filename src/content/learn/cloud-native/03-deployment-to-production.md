---
title: 第 3 章 · 从 Deployment 到能上生产：资源、探针、PDB 与滚动
module: 入门篇
summary: 把服务补到生产可用：取舍资源预留，分清三类探针，配好中断保护、优雅终止链路与滚动参数。
minutes: 40
---

## 一、先弄懂它是什么

把上线服务想成开一家需要排班的门店：每个工位要定好最低人手（requests）和最多能忙到什么程度（limits）；要有领班定时查岗，分清楚"人能不能接客"和"人还活着没"；装修或轮休时要保证店里始终有足够店员（PDB）；打烊时先挂牌停止迎客，把手头客人招待完，再清场（优雅终止）。Deployment 只是把副本拉起来，这些上生产要补的配置，决定了发布时掉不掉容量、故障时会不会雪崩。

一句话定义：本章从业务落地视角，把一份 Deployment 补成能承担线上流量的样子：资源预留决定调度与运行上限，三类探针分别管重启、摘流量与慢启动保护，PDB 守住自愿中断期间的可用副本，优雅终止链路保证下线不切断在途请求，滚动参数控制发布期间的容量变化。边界：调度打分算法与 QoS 三档判定在原理章节展开，本章只讲配什么、怎么取舍；数据库结构变更的回滚不归编排层管。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| requests | 容器向调度器预留的资源量，决定能不能被调度到节点，也是利用率计算的分母 |
| limits | 容器运行时的硬上限，CPU 超了被限流，内存超了被 OOMKill |
| QoS | 按 requests 与 limits 的匹配程度划分的服务质量档位，影响节点压力下的处置顺序 |
| livenessProbe | 存活探针，失败后重启容器，只判断进程自身是否正常 |
| readinessProbe | 就绪探针，失败后把副本从 Service 摘除，不重启容器 |
| startupProbe | 启动探针，成功前不执行存活与就绪探针，保护启动慢的应用 |
| PDB | PodDisruptionBudget，约束节点维护、drain 等自愿中断期间可用副本不低于下限 |
| preStop | 容器收到终止信号前执行的钩子，常用于等待端点规则更新 |
| SIGTERM | 停止信号，应用收到后应停止接新请求并处理完在途任务 |
| maxSurge / maxUnavailable | 滚动发布时最多额外起的副本数、最多允许不可用的副本数 |

## 二、动手：把 Deployment 补成能上生产的样子

**Step 1｜确认集群连通与目标命名空间**

为什么：先确认 kubectl 能连到集群、目标命名空间存在，避免后面 apply 时因前提缺失报错。

```bash
kubectl cluster-info
# 预期：打印控制面地址；取不到说明 kubeconfig 未配好或集群不可达
kubectl get ns prod
# 预期：列出 prod 命名空间；不存在时先确认命名空间再继续
```

偏差排查：报 The connection to the server was refused 时先查 kubeconfig 与网络连通，不要急着改业务 YAML。

**Step 2｜写资源预留：requests 与 limits 的取舍**

为什么：requests 是调度与利用率的依据，limits 是运行上限；两者怎么配，决定关键服务稳不稳、节点会不会被超卖。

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
        image: registry.example.com/order-api:sha-abc123
        ports: [{ containerPort: 8080 }]
        resources:
          requests: { cpu: 200m, memory: 256Mi }
          limits: { cpu: "1", memory: 512Mi }
```

```bash
kubectl apply -f deploy-order-api.yaml
kubectl describe deploy order-api -n prod
# 预期：Replicas 显示 3 个副本，资源段能读到 requests 与 limits 的取值
```

取舍判据：关键服务可让 requests 接近 limits，行为可预测；允许突发的服务可让 limits 高于 requests，但要接受被 CPU 限流的抖动；内存不设 limits 风险最大，泄漏可以吃光节点内存。requests 应接近历史实测的中位到高位用量，拍脑袋写大造成装箱浪费，写小造成节点超卖。

偏差排查：容器反复重启、退出码 137，先看内存是否超过 limits 被 OOMKill；CPU 周期性变慢，多为 limits 偏低被限流，结合 `kubectl top pod` 看用量曲线再调。

**Step 3｜配三类探针，按分工各探各的**

为什么：三类探针处置动作不同，混用会把摘流量误做成重启，或让没准备好的实例提前接流量。

```yaml
# 在 order-api 容器下补充探针
        readinessProbe:
          httpGet: { path: /readyz, port: 8080 }
          initialDelaySeconds: 5
          periodSeconds: 5
          failureThreshold: 2
        livenessProbe:
          httpGet: { path: /healthz, port: 8080 }
          initialDelaySeconds: 20
          periodSeconds: 10
          failureThreshold: 3
        startupProbe:
          httpGet: { path: /readyz, port: 8080 }
          periodSeconds: 5
          failureThreshold: 12
```

```bash
kubectl apply -f deploy-order-api.yaml
kubectl get pods -n prod
# 预期：副本进入 Running；readiness 未通过时 READY 列不到 1/1，liveness 失败会触发重启计数增长
```

分工边界：liveness 只判断进程自身是否正常，不要在里面查数据库，下游抖动会把全部实例误判死掉集体重启；readiness 通过要代表"能正确处理请求"，没连上依赖前不要放行；startupProbe 给慢启动应用留时间，成功前 liveness 与 readiness 不介入，避免启动阶段被误杀。

偏差排查：实例一启动就被重启，先看是不是缺 startupProbe 或 liveness 的 initialDelaySeconds 太短；READY 一直 0/1，查 readiness 端点是否把依赖未就绪也算成可服务。

**Step 4｜配 PDB 与优雅终止链路**

为什么：节点维护时要保住最小可用副本；下线时若先杀进程再摘端点，在途请求会被 reset。

```yaml
# pdb-order-api.yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata: { name: order-api, namespace: prod }
spec: { minAvailable: 2, selector: { matchLabels: { app: order-api } } }
```

```yaml
# 终止链路补充到容器所在 pod 模板
      terminationGracePeriodSeconds: 30
      containers:
      - name: order-api
        lifecycle:
          preStop:
            exec: { command: ["sh", "-c", "sleep 5"] }
```

```bash
kubectl apply -f pdb-order-api.yaml
kubectl get pdb order-api -n prod
# 预期：可用副本下限为 2；节点 drain 时控制器不会把可用副本压到下限以下
```

优雅终止链路：副本被标记 Terminating 后先从 Service 端点摘除，随后容器收到 SIGTERM，应用停止接新请求并处理完存量任务；超过 gracePeriod 仍未退出才收到 SIGKILL。preStop 里短暂等待，是为了给端点规则与流量更新留出时间，避免摘除与信号之间的竞态。PDB 只约束节点维护、drain、升级这类自愿中断；容器崩溃、被驱逐不在它的保护范围内。

偏差排查：下线时连接被 reset，先确认应用是否正确处理 SIGTERM、gracePeriod 是否长于最长在途请求；drain 长时间卡在驱逐副本，先核对 PDB 下限是否大于当前可用副本。

**Step 5｜配滚动参数，边打流量边发布并准备回滚**

为什么：发布期间容量不掉是零 5xx 的前提；先把滚动参数定好，再用持续探活验证发布过程，最后保留回滚路径。

```yaml
      strategy:
        type: RollingUpdate
        rollingUpdate: { maxSurge: 1, maxUnavailable: 0 }
```

```bash
# 一个窗口持续探活，记录状态码
while true; do curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8080/healthz; sleep 0.1; done
# 另一窗口发布并等待完成
kubectl set image deploy/order-api order-api=registry.example.com/order-api:sha-new -n prod
kubectl rollout status deploy/order-api -n prod
# 预期：rollout status 输出成功完成；探活输出里不出现 502、503 这类错误码
```

maxSurge=1 表示最多额外起一个过渡副本，maxUnavailable=0 表示发布期间不允许少一个可用副本；代价是发布时需要多一份过渡资源，资源紧张时才把 maxUnavailable 调到 1，接受容量短暂下降。回滚用 `kubectl rollout history` 查版本、`kubectl rollout undo` 退回；旧镜像 tag 与 digest 要保留，不要发布完就清掉，否则回滚时拉不到旧版本。

偏差排查：发布时 QPS 掉或出现错误码，先看是不是缺 maxSurge、maxUnavailable 过大，或 readiness 放行了未就绪实例；回滚失败先查旧镜像是否已被清理。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 容器反复重启，退出码 137 | 内存超过 limits 被 OOMKill | `kubectl top pod` 看内存曲线，核对 limits.memory 与应用泄漏 |
| CPU 没跑满但响应周期性抖动 | 被 CPU limits 限流 | 查看容器 throttle 指标，对比 limits.cpu 与实际突发需求 |
| 数据库抖动后全部实例集体重启 | liveness 里查了下游依赖 | 检查 liveness 端点，只保留进程自身健康判断 |
| 实例 Ready 后用户仍看到 5xx | readiness 未等依赖就绪就放行 | 核对 readiness 端点的依赖检查与失败阈值 |
| 启动慢的应用一启动就被重启 | 缺 startupProbe 或存活探针等待太短 | 补 startupProbe，调大 initialDelaySeconds 与失败次数 |
| 节点维护把服务整体打挂 | 没配 PDB，可用副本被一次排空 | `kubectl get pdb` 核对下限，对照当前副本数 |
| 下线瞬间连接被 reset | 应用未处理 SIGTERM，或宽限时间太短 | 查应用停止逻辑与 terminationGracePeriodSeconds 是否覆盖最长请求 |

## 四、五个坑

1. **只写 limits 不写 requests**：requests 是调度预留，也是 HPA 计算利用率的分母；缺了它调度没有明确依据，弹性口径也算不准。错了会怎样：节点按 limits 拍脑袋装箱，真实用量上来后限流或被驱逐；两者成对写，requests 按实测用量留余量。
2. **把 liveness 探针当成综合健康检查**：存活探针失败的动作是重启容器，一旦在里面检查数据库、缓存等下游，下游抖动就会触发集体重启。错了会怎样：一次数据库短暂抖动演变成全量重启雪崩；存活只探自身，依赖状态交给 readiness 判断。
3. **以为 PDB 能挡住所有中断**：PDB 只约束自愿中断，drain、节点升级这类由控制器发起的驱逐受它限制；容器崩溃、节点压力驱逐不在约束范围。错了会怎样：把 PDB 当高可用保险，真实故障时副本照样丢失；高可用仍要靠多副本、反亲和与应用幂等。
4. **优雅终止只靠默认宽限时间**：应用没处理 SIGTERM、宽限短于最长请求、没有 preStop 等待端点更新，下线时在途请求会被直接切断。错了会怎样：发布期间连接 reset、用户看到偶发报错；要让应用接信号停接新请求、处理完存量，宽限时间覆盖最长请求，preStop 留出规则更新窗口。
5. **发布完立刻清理旧镜像**：回滚依赖旧版本仍可拉取，镜像仓库把旧 tag 或 digest 清掉后，undo 只能拉到不存在的版本。错了会怎样：出问题时回滚失败，被迫带着故障继续排查；旧版本保留到稳定观察期之后再按策略清理。

## 五、检查清单

```text
[ ] 为每个容器写了 requests 与 limits，requests 接近历史实测用量而非拍脑袋翻倍
[ ] 能说清 liveness 重启容器、readiness 摘流量、startup 保护慢启动三者的分工
[ ] liveness 不检查下游依赖，readiness 放行前确认依赖就绪
[ ] 配了 PDB 且下限小于副本数，知道它只管自愿中断
[ ] 应用正确处理 SIGTERM，gracePeriod 覆盖最长在途请求，preStop 留出更新窗口
[ ] 滚动发布写明 maxSurge 与 maxUnavailable，关键服务优先保证容量不掉
[ ] 发布时持续探活记录状态码，旧镜像版本保留到观察期结束
[ ] 练习目录保留 Deployment、PDB 与探针 YAML，敢调大 limits 复现 OOM 再修回
```
