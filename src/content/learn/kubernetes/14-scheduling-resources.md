---
title: 第 14 章 · 调度与资源治理：让 Pod 落在该在的节点
module: 熟练篇
summary: 分清 requests 与实际用量，掌握调度亲和、污点容忍、HPA 前提与装箱率成本视角。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **集群**：有一个能用的集群（本地 kind / minikube，或云上托管 K8s），`kubectl get nodes` 能看到 `Ready`
- **kubectl**：已配置好 context，`kubectl config current-context` 有输出
- **前置章节**：[第 1 章](/wild-think/learn/kubernetes/01-what-is-kubernetes/) 已用 kind 起过集群

**还没有集群？** 两种方式：

- **本机（推荐练习）**：装 Docker 后 `kind create cluster --name lab`，5 分钟起一个。
- **云上**：用云厂商托管 K8s，把 kubeconfig 放到 `~/.kube/config`。

> 本章命令在 kind 单节点集群上验证；多节点集群的差异会在小节里注明。

## 一、先弄懂它是什么

把调度想成仓库排工位：任务按资源需求、节点约束与分布规则落到合适机器，治理则限定每个团队最多占多少、默认留多少，防止单机被挤爆。本章从治理视角讲配额、QoS 驱逐、分布约束与扩展资源，调度器过滤打分的基础机制另有章节。

一句话定义：本章讲 `ResourceQuota` 与 `LimitRange` 的分工、三档 QoS 与驱逐顺序、节点压力驱逐阈值、`topologySpreadConstraints` 与反亲和组合、大页/GPU 等扩展资源声明、`kubectl describe node` 看已分配与超卖。边界：不重复过滤/打分流程与探针基础。

### 资源治理要解决什么

没有治理时，单个业务可在命名空间占满 CPU 内存，节点超卖后整机压力陡增；小容器不设默认限额，调度预留也无从估算。治理分两层：配额限总量，限额规范单容器默认值。配合 QoS 驱逐顺序与节点压力阈值，资源紧张时按优先级牺牲低保障负载，保住关键服务。治理规则要按团队与环境落地，而不是全集群一刀切。

### ResourceQuota 与 LimitRange 分工

`ResourceQuota` 在命名空间层面限定总量：可申请的 CPU/内存总量、Pod 数量、服务与镜像拉取秘钥数量等；超出配额新 Pod 无法调度。`LimitRange` 给命名空间内容器设默认 requests/limits 与取值范围：未写资源的容器补默认值，或限制单容器最大最小额度。配额管"团队最多占多少"，限额管"单个容器默认留多少"；两者配合，既防整体挤占，又避免小容器无预留。

### QoS 三档与驱逐顺序

按 requests/limits 关系分三档 QoS：Guaranteed（requests=limits 且 CPU/内存都设）保障最高；Burstable（有 requests 但小于 limits）居中；BestEffort（不设 requests/limits）保障最低。节点内存压力下，kubelet 按 QoS 从低到高驱逐：先 BestEffort，再 Burstable 按超用程度，最后才动 Guaranteed。CPU 压力一般不直接驱逐，更多表现为限流。关键服务应争取 Guaranteed，避免资源紧张时先被牺牲。

### 节点压力驱逐阈值

节点内存、磁盘、PID 等达到阈值触发压力驱逐，阈值在 kubelet 配置：`memory.available`、`nodefs.available`、`imagefs.available` 等。驱逐分软阈值（宽限观察）与硬阈值（立即驱逐）。节点磁盘写满会让 Pod 无法写日志、运行时异常；PID 耗尽影响新进程启动。`describe node` 的 Conditions 与事件标出压力类型；驱逐后 Pod 被重调度，要看是否在其他节点落地。

### 亲和/反亲和与拓扑分布

反亲和把同服务副本分散到不同节点，避免单节点故障整组失联；`topologySpreadConstraints` 按节点、可用区等拓扑维度控制副本均衡，避免扎堆。反亲和约束副本不与同类副本同处一个拓扑域；拓扑分布约束定义最大不均衡度（maxSkew）与拓扑键。两者组合：反亲和防同点，分布约束保均衡。约束过严会导致小集群 Pod Pending，要结合节点规模调阈值。

### 扩展资源与装箱率超卖

GPU、大页（hugepages）、特殊网卡属于扩展资源，在 Pod 资源段显式声明，节点可分配量由 kubelet 上报。大页要在节点预留并按大小声明；GPU 按卡数申请，不与普通 CPU 混算。装箱率看已分配 requests 占节点可分配的比例，超卖指 requests 之和超过实际容量——CPU 可一定程度超卖（突发），内存超卖在压力时直接 OOM。`describe node` 的 Allocated resources 列 requests 与 limits 占比，据此评估装箱与超卖风险。

## 二、动手：看清用量、约束位置并算清成本

1. 看节点已分配与超卖：

describe node 读 Allocated resources，核对 requests 占比与扩展资源。

```bash
kubectl describe node <node>
# 预期：Allocated resources 列 CPU/内存 requests、limits 与百分比
kubectl describe node <node> | grep -A6 "Allocated resources"
# 预期：GPU/大页等扩展资源单独列在可分配与已分配行
```

```bash
kubectl get nodes -o custom-columns=NAME:.metadata.name,CPU:.status.allocatable.cpu,MEM:.status.allocatable.memory
```

2. 配命名空间配额与默认限额：

配额限总量，LimitRange 补默认 requests/limits 与范围。

```yaml
# resourcequota.yaml
apiVersion: v1
kind: ResourceQuota
metadata: { name: app-quota, namespace: app }
spec:
  hard:
    requests.cpu: "8"
    requests.memory: 16Gi
    pods: "20"
```

```yaml
# limitrange.yaml
apiVersion: v1
kind: LimitRange
metadata: { name: app-limit, namespace: app }
spec:
  limits:
  - type: Container
    defaultRequest: { cpu: "100m", memory: "128Mi" }
    default: { cpu: "200m", memory: "256Mi" }
    max: { cpu: "2", memory: "2Gi" }
```

```bash
kubectl apply -f resourcequota.yaml -f limitrange.yaml
kubectl get quota,limitrange -n app
# 预期：配额与限额在命名空间生效
```

3. 核对 Pod QoS 档位：

按 requests/limits 关系判断 Guaranteed/Burstable/BestEffort。

```bash
kubectl get pod <pod> -n app -o jsonpath='{.status.qosClass}'
# 预期：Guaranteed / Burstable / BestEffort
```

关键服务配成 Guaranteed；BestEffort 容器在内存压力下最先被驱逐。

4. 配反亲和与拓扑分布：

副本分散节点，按拓扑域均衡，约束匹配集群规模。

```yaml
spec:
  affinity:
    podAntiAffinity:
      requiredDuringSchedulingIgnoredDuringExecution:
      - labelSelector:
          matchLabels: { app: order-api }
        topologyKey: kubernetes.io/hostname
  topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: topology.kubernetes.io/zone
    whenUnsatisfiable: ScheduleAnyway
    labelSelector:
      matchLabels: { app: order-api }
```

```bash
kubectl get pods -n app -o wide
# 预期：副本分散在不同节点/可用区，无扎堆
```

5. 声明扩展资源并评估装箱：

GPU/大页按需申请，结合 requests 占比判断超卖。

```yaml
# 扩展资源声明片段
resources:
  requests:
    cpu: "1"
    memory: 2Gi
    nvidia.com/gpu: "1"
  limits:
    nvidia.com/gpu: "1"
```

```bash
# 节点压力 Conditions 与驱逐事件
kubectl describe node <node> | grep -A4 Conditions
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 新 Pod 一直 Pending | 配额打满、约束过严或节点余量不足 | describe pod Events，查 Quota、亲和约束与节点 Allocated resources |
| 内存紧张先丢关键服务 | 关键 Pod 是 BestEffort/Burstable | 查 qosClass，关键服务提为 Guaranteed |
| 同服务副本挤在一个节点 | 缺反亲和或分布约束 | get pods -o wide 看节点分布，补 antiAffinity/spread |
| 节点磁盘/内存压力驱逐 | 达 kubelet 驱逐阈值 | describe node Conditions，查可用资源与驱逐事件 |
| GPU Pod 调度不上 | 扩展资源未上报或声明不匹配 | 节点可分配 GPU 量与 Pod 申请卡数核对 |
| 小容器无预留估算不准 | 命名空间缺 LimitRange 默认值 | 补默认 requests/limits 与取值范围 |
| 装箱率虚高实际超卖 | requests 之和超容量，内存被高估 | 对照 Allocated resources，区分 CPU 超卖与内存 OOM 风险 |

## 四、五个坑

1. **命名空间不配配额放任占资源**
   现象：单个业务占满节点资源，连累同命名空间其他负载。
   原因：缺 ResourceQuota 总量约束。
   怎么避免：按团队配 CPU/内存/Pod 数量上限，超限阻止新调度。

2. **关键服务留成 BestEffort**
   现象：节点内存压力时关键 Pod 最先被驱逐。
   原因：没设 requests/limits，QoS 保障最低。
   怎么避免：关键服务 requests=limits 提为 Guaranteed。

3. **反亲和/分布约束配得过严**
   现象：小集群副本无处可放，Pod 持续 Pending。
   原因：拓扑域数量少于副本数，约束不可满足。
   怎么避免：结合节点与可用区规模调 maxSkew 与规则类型。

4. **把 CPU 超卖经验套到内存**
   现象：内存 requests 之和超容量，压力下批量 OOM。
   原因：混淆两类资源的超卖性质。
   怎么避免：CPU 可适度超卖，内存按实际预留，describe node 评估占比。

5. **扩展资源按普通资源申请**
   现象：GPU/大页 Pod 调度不上或资源对不上。
   原因：未在资源段显式声明扩展资源。
   怎么避免：按节点上报的扩展资源键名声明，核对可分配量。

## 五、检查清单

```text
[ ] ResourceQuota 限定命名空间 CPU/内存/Pod 总量
[ ] LimitRange 给容器默认 requests/limits 并设最大最小范围
[ ] 关键服务 qosClass 为 Guaranteed，BestEffort 容器有评估
[ ] 理解三档 QoS 驱逐顺序：BestEffort 先于 Burstable 先于 Guaranteed
[ ] 节点内存/磁盘/PID 驱逐阈值清楚，Conditions 可定位压力类型
[ ] 副本配反亲和分散节点，topologySpreadConstraints 保拓扑均衡
[ ] 约束阈值匹配集群节点与可用区规模，不导致 Pending
[ ] GPU、大页等扩展资源显式声明，与节点上报量一致
[ ] describe node 能读懂 Allocated resources 的 requests/limits 占比
[ ] 装箱率与超卖风险分开评估，内存预留不照搬 CPU 超卖
```
