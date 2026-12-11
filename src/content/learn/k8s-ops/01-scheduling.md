---
title: 第 1 章 · 调度、探针与资源
module: 入门篇
summary: 过滤与打分两阶段，三类探针差别，requests/limits 决定 QoS 档位与亲和性。
minutes: 45
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「k8s-ops」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

把集群想成一个快递分拣站：新包裹（Pod）进来后，调度员先看哪些格口（节点）放得下、符合要求，再从合格格口里挑最合适的放进去。调度是把 Pod 绑定到满足条件的节点上的过程，分过滤与打分两阶段；探针决定容器是否被重启或摘流量，requests/limits 决定节点紧张时谁先被驱逐。本章只讲单个工作负载的调度、探针与资源设置，QoS 三档分级细节不在本章展开。

### 调度器过滤与打分两阶段

调度器默认 kube-scheduler。过滤阶段（预选）先筛掉 requests 放不下、污点未容忍、选择器不匹配的节点；打分阶段在合格节点里按余量、亲和性加权排序取第一名。过滤后没有合格节点，Pod 长期 Pending。

### 节点选择：nodeSelector、亲和、反亲和与污点容忍

手段从简单到灵活依次是 nodeSelector、nodeAffinity、podAntiAffinity、污点容忍。nodeSelector 硬标签匹配，标签缺失直接 Pending；nodeAffinity 分 required 强制与 preferred 偏好；podAntiAffinity 把副本分散到不同节点。污点是节点侧排斥，容忍是 Pod 侧声明接受。硬匹配用 nodeSelector，偏好用 preferred，打散用反亲和。

### 探针三兄弟：liveness、readiness、startup

liveness 检查进程是否卡死，失败重启容器；readiness 检查能否接流量，失败从后端摘掉不重启；startup 给慢启动应用宽限时间，成功前不跑 liveness。liveness 误判会打成崩溃循环，readiness 失败只是摘流量，startup 缺失会让慢启动应用起好前被误杀。依赖可用性交给 readiness。

### requests 影响调度，limits 影响运行

requests 是调度时保证的资源量，调度器按它判断放不放得下；limits 是运行上限，CPU 超了被限流，内存超了被杀。requests 偏小会让节点超卖挤兑；limits 写过大让调度看起来有余量、实际放不下。内存 limit 是硬上限，超了直接 OOMKilled。

### Pending 事件判读

Pending 时 describe 事件段写明卡住原因：insufficient cpu/memory 是 requests 超节点可分配；didn't match node selector 先核对标签键值；污点未容忍指向污点与容忍不匹配；亲和性无法满足是合格节点少于副本数。

### 多副本分布与节点余量

反亲和生效后副本上不去，通常是合格节点少于副本数，先放宽 preferred 或增加节点。强制反亲和要求每副本落在不同节点，节点数少于副本数时新副本永远 Pending，强约束只给关键有状态服务。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 调度器 | 给新 Pod 选节点的组件，默认 kube-scheduler |
| 过滤阶段 | 先筛掉资源不够、约束不满足的节点，也叫预选 |
| 打分阶段 | 在合格节点里按余量、亲和性加权排序取第一名 |
| liveness 探针 | 检查进程是否卡死，失败重启容器 |
| readiness 探针 | 检查能否接流量，失败从后端摘掉 |
| startup 探针 | 给慢启动应用宽限时间，成功前不跑 liveness |
| requests | 调度时保证的资源量，容量核算口径 |
| limits | 运行上限，CPU 超限流，内存超被杀 |
| podAntiAffinity | 让同一应用副本尽量分散到不同节点 |

合格调度配置与凭感觉填参数的差别在两阶段理解、探针分工、资源口径与副本分布：

- 合格：先看节点标签再写亲和，liveness 只探进程，readiness 查依赖，requests 按基线填，副本打散留余量。
- 不合格：liveness 查依赖，requests 不写 limits 随手填大，nodeSelector 当唯一手段，慢启动省略 startup，反亲和配 required 不留余量。

**底线：过滤先于打分；硬匹配、偏好、打散、容忍按场景选；探针分工清楚；requests 管调度 limits 管运行；Pending 读事件不删 Pod 硬解；强约束前确认节点规模。**

## 二、动手：把工作负载提交到合适的节点上

1. 前提：查看节点与标签，确认调度池：

调度只能在已有节点上发生，先看清节点与标签。

```bash
kubectl get nodes -o wide
# 预期：列出全部节点与状态，每台 STATUS 应为 Ready；--show-labels 可看内置与自定义标签
```

节点 NotReady 先排查节点健康；没有可用节点时 Pod 一律 Pending。

2. 提交一份带资源与三类探针的清单：

```yaml
apiVersion: apps/v1
kind: Deployment
metadata: {name: app}
spec:
  replicas: 3
  selector: {matchLabels: {app: app}}
  template:
    metadata: {labels: {app: app}}
    spec:
      containers:
      - name: app
        image: registry.example.com/app:1.0.0
        ports: [{containerPort: 8080}]
        resources:
          requests: {cpu: 100m, memory: 256Mi}
          limits: {cpu: "1", memory: 512Mi}
        livenessProbe: {httpGet: {path: /healthz, port: 8080}, initialDelaySeconds: 20, periodSeconds: 10, failureThreshold: 3}
        readinessProbe: {httpGet: {path: /ready, port: 8080}, periodSeconds: 5, failureThreshold: 3}
        startupProbe: {httpGet: {path: /healthz, port: 8080}, periodSeconds: 2, failureThreshold: 30}
```

apply 后 Deployment 创建成功，副本逐步变为 Running。

探针立刻失败，先登容器 curl 本机健康端点确认端口与路径。

3. 观察调度结果，读懂 Pending 事件：

Pending 时 describe 事件段写明卡住原因。

```bash
kubectl get pods -o wide
# 预期：3 个 Pod 分别落在节点上，NODE 列显示所在节点；Pending 时 describe 事件写清资源不足或约束不匹配
```

事件出现 insufficient cpu/memory，说明 requests 总量超节点可分配；didn't match node selector 先核对标签键值。

4. 加节点亲和性与反亲和，控制副本分布：

nodeAffinity 表达偏好，podAntiAffinity 把副本打散。

```yaml
spec:
  template:
    spec:
      affinity:
        nodeAffinity:
          requiredDuringSchedulingIgnoredDuringExecution:
            nodeSelectorTerms:
            - matchExpressions:
              - {key: disktype, operator: In, values: ["ssd"]}
        podAntiAffinity:
          preferredDuringSchedulingIgnoredDuringExecution:
          - weight: 100
            podAffinityTerm:
              topologyKey: kubernetes.io/hostname
              labelSelector: {matchLabels: {app: app}}
```

apply 后新副本优先落在 SSD 节点，同一节点不重复放置同应用 Pod。

反亲和生效后副本上不去，通常是合格节点少于副本数；先放宽为 preferred 或增加节点。

5. 故意把副本扩到超出余量，复现 Pending：

亲手制造一次资源不足，记住事件长什么样。

```bash
kubectl scale deploy app --replicas=10
# 预期：副本开始增加；资源紧张时多余 Pod 进入 Pending，事件写明 insufficient cpu/memory 或无法满足亲和性
```

Pending 一直不消失，对照事件关键词；不要靠删 Pod 解决，删了调度器仍按同样约束再次卡住。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 长期 Pending，事件写 insufficient cpu/memory | requests 总和超过节点可分配量 | describe node 看 Allocated resources |
| 事件写 didn't match node selector | 标签键值与 nodeSelector/亲和性不一致 | get nodes --show-labels 逐字核对 |
| 容器启动后反复重启 | liveness 把慢启动或依赖抖动误判为卡死 | logs 看启动过程，检查 startupProbe 与失败阈值 |
| Running 但 Service 无流量 | readiness 未通过，实例被摘出 Endpoints | get endpoints 看后端，读 readiness 事件 |
| CPU 响应延迟明显偏高 | 设了 CPU limit 被 CFS 限流 | top pod 对比用量与 limits，评估是否去掉 CPU limit |
| 多副本挤在同一节点 | 只配了反亲和偏好，或合格节点太少 | describe Pod 看 topologyKey，核对节点数量与标签 |
| 节点紧张时某 Pod 先被杀 | 资源档位低，requests 缺失或限额宽松 | describe pod 看 requests/limits，核对资源设置 |

## 四、五个坑

1. **liveness 探针拿去查依赖是否可用**
   现象：数据库或下游抖动时反复重启自己，把可用实例打成崩溃循环。
   原因：探针本意只看进程是否卡死，依赖可用性不该由 liveness 判定。
   怎么避免：依赖可用性交给 readiness，liveness 只做进程级探活。

2. **requests 不写，limits 随手填大**
   现象：节点一紧张最先被驱逐；调度看起来有余量实际放不下。
   原因：没有 requests 的 Pod 资源档位低，limits 写过大误导容量核算。
   怎么避免：先按基线填 requests，limits 只对真实上限设置。

3. **把 nodeSelector 当成唯一调度手段**
   现象：节点标签缺失时直接 Pending，也无法表达优先但不强制。
   原因：硬匹配缺少偏好与打散能力。
   怎么避免：需要偏好用 nodeAffinity preferred，需要打散再加 podAntiAffinity。

4. **startupProbe 省略，慢启动应用被误杀**
   现象：还没起好就被重启，进入越重启越起不来的循环。
   原因：启动超过 liveness 初始延迟与失败阈值，被当作卡死。
   怎么避免：慢启动场景先配 startupProbe，成功后再交棒给 liveness。

5. **反亲和配成 required 却不留节点余量**
   现象：节点数少于副本数时新副本永远 Pending。
   原因：强制反亲和要求每个副本落在不同节点。
   怎么避免：先确认节点规模，强约束只给关键有状态服务使用。

## 五、检查清单

```text
[ ] 提交工作负载前会先 get nodes 查看状态与标签
[ ] 每个容器都写了 requests，limits 按真实上限设置
[ ] liveness 只查进程健康，readiness 查依赖与可服务性，慢启动配 startupProbe
[ ] 会用 describe Pod 的 Events 区分资源不足、标签不匹配与亲和性冲突
[ ] 会写 nodeAffinity 与 podAntiAffinity，知道偏好与强制两种策略边界
[ ] 能把多副本打散到不同节点，并在节点不足时判断是否该扩容
[ ] 理解 requests 管调度放置、limits 管运行上限的分工
[ ] 知道污点与容忍是节点侧排斥、Pod 侧声明接受的对应关系
[ ] Pending 先读事件关键词，不靠删 Pod 硬解
[ ] 强反亲和前确认节点规模，合格节点数不少于副本数
```
