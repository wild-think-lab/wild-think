---
title: 容器与 Kubernetes
en: CONTAINER & K8S
desc: 容器原理、Pod 生命周期、发布与存储，K8s 现场排障的标准答法。
order: 5
icon: container
accent: '#58a6ff'
---

## 容器和虚拟机的本质区别

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">原理</span></p>

**一句话：容器共享宿主内核，靠 namespace + cgroups 做隔离和限额；虚拟机靠 Hypervisor 虚拟化硬件，每个 Guest 带自己的完整内核。**

| 维度 | 容器 | 虚拟机 |
| --- | --- | --- |
| 内核 | 共享宿主内核 | 各自独立内核 |
| 隔离机制 | namespace + cgroups，隔离强度弱于 VM | Hypervisor + 硬件虚拟化 |
| 启动 | 秒级/毫秒级，本质是宿主上的进程 | 整机操作系统启动，耗时远长于容器 |
| 体积 | 镜像 MB 级 | 磁盘 GB 级 |
| 适用 | 同构应用打包、密度优先 | 异构系统、强隔离需求 |

```
namespace：PID / NET / MNT / UTS / IPC / USER，隔离视图
cgroups  ：CPU、内存、IO 等资源配额与硬上限
```

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：共享内核带来的隔离边界问题有哪些？</b>容器之间共享宿主内核，内核漏洞会波及同机所有容器；namespace 只隔离视图，权限逃逸还要靠 seccomp、用户命名空间等额外加固，不能当成虚拟机级隔离。</li>
<li><b>追问二：cgroups 只设内存限额够不够防邻居干扰？</b>CPU 超用只会节流、不会被杀，但磁盘 IO 与内核态资源没有默认强限额；判据是宿主机 CPU 与 IO 打满时邻居容器一起变慢，需要再配 IO 权重或带宽限制。</li>
</ul>
</div>

**速记**：隔离靠 namespace + cgroups、共享内核；VM 虚拟化硬件、独立内核。

## 镜像分层怎么实现的，镜像怎么瘦身

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">原理</span></p>

**镜像按 Dockerfile 指令逐层叠加，层只读、可跨镜像复用；改动命中上层才重建，瘦身就围绕减层、弃用基础包、多阶段构建。**

```dockerfile
FROM golang:1.22 AS build
COPY . /src && RUN go build -o /server /src
FROM distroless/static-debian12:nonroot
COPY --from=build /server /server
```

| 基础镜像 | 取舍 |
| --- | --- |
| alpine | 体积小，注意 musl libc 与 glibc 的兼容差异 |
| distroless | 体积小、无 shell，生产最小攻击面，调试不便 |

**排查命令**：`docker history <镜像>` 看每层大小；合并 RUN、清理包缓存，别把构建工具链带进运行镜像。

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：多阶段构建后运行镜像还可能残留什么？</b>调试符号、包管理器缓存、源码目录只有没被 COPY 进最终阶段才不会带进去；验证用 docker history 看每层大小，distroless 阶段内不应出现 shell 与包管理工具。</li>
<li><b>追问二：层共享对部署和回滚有什么副作用？</b>基础层被多镜像复用，基础镜像有漏洞就要批量重建所有上层镜像；拉取时未命中的层才重新下载，判据是 pull 输出里已有层跳过、仅新增层传输。</li>
</ul>
</div>

**速记**：分层只读可复用；瘦身靠多阶段构建 + 小基础镜像 + 清缓存。

## Service 的几种类型与 Ingress 的区别

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">对比</span></p>

**Service 是集群内四层负载均衡（kube-proxy 实现）；Ingress 是七层入口，按域名和路径做路由。**

| Service 类型 | 作用 |
| --- | --- |
| ClusterIP | 默认，集群内虚拟 IP，服务间互访 |
| NodePort | 在每个节点上开放同一端口，临时对外暴露 |
| LoadBalancer | 对接云厂商外部负载均衡，云上对外服务 |
| ExternalName | 映射成外部 DNS 名称，引用集群外服务 |

```
kubectl -n demo get svc
kubectl -n demo describe ingress web
```

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：ClusterIP 虚拟 IP 靠什么转发，跨节点怎么通？</b>kube-proxy 以 iptables 或 IPVS 规则把虚拟 IP 负载到后端 Pod；判据是跨节点 Pod 流量能到达对端节点上的 Pod，Service 解析异常时也可直接用 ClusterIP 连通。</li>
<li><b>追问二：Ingress 七层路由在什么场景不够用？</b>需要四层端口级转发、TCP 或 UDP 透传、对接云外部负载均衡时 Ingress 管不到，得用 NodePort 或 LoadBalancer；判据是协议不是 HTTP/HTTPS 时 Ingress 规则不生效。</li>
</ul>
</div>

**速记**：Service 管集群内四层转发，Ingress 按域名/路径做七层入口。

## Deployment 滚动更新与回滚怎么工作

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">原理</span></p>

**Deployment 按 maxSurge / maxUnavailable 逐步替换 Pod，每个版本保留一个 ReplicaSet，回滚就是切回旧 ReplicaSet。**

```
kubectl rollout status  deployment/web -n demo
kubectl rollout history deployment/web -n demo
kubectl rollout undo   deployment/web --to-revision=3
```

| 参数 | 含义 |
| --- | --- |
| maxSurge | 滚动过程中最多比期望副本多出多少 |
| maxUnavailable | 滚动过程中最多允许多少副本不可用 |

**机制**：新 ReplicaSet 逐步扩容、旧 ReplicaSet 逐步缩容；新 Pod 就绪探针通过后才接流量，探针不过会卡住滚动。

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：滚动卡住时先看哪个参数与探针？</b>新 Pod readiness 探针一直不过，maxUnavailable 允许的旧副本缩完后滚动就会停住；判据是 rollout status 卡在等待就绪，describe 里看新 Pod 事件与探针失败次数。</li>
<li><b>追问二：回滚版本历史为什么会丢？</b>revision 由保留的 ReplicaSet 承载，revisionHistoryLimit 控制留存数量，默认 10；超过上限的旧 ReplicaSet 被清理后，就无法再 rollout undo 到那个 revision。</li>
</ul>
</div>

**速记**：滚动靠 Surge/Unavailable 控节奏；回滚切回旧 ReplicaSet，版本历史可查。

## 存活、就绪、启动三种探针分别干什么

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">基础</span></p>

**三种探针后果不同：startup 保护慢启动，liveness 失败会重启容器，readiness 失败只摘流量、不重启。**

| 探针 | 检查时机 | 失败后果 |
| --- | --- | --- |
| startupProbe | 容器启动阶段 | 失败前不跑另外两个探针；持续失败则重启 |
| livenessProbe | 运行全程 | 失败重启容器 |
| readinessProbe | 运行全程 | 失败从 endpoints 摘除，不重启 |

```yaml
startupProbe:
  httpGet: { path: /health, port: 8080 }
  failureThreshold: 30
```

**避坑**：启动慢的应用先配 startupProbe，避免被 liveness 误杀；readiness 只影响流量分发，临时过载用它摘流而不是重启。

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：liveness 误杀慢启动应用怎么避免？</b>先用 startupProbe 给足启动宽限，宽限等于 failureThreshold 乘 periodSeconds，startup 通过前不跑 liveness；判据是应用启动耗时超过 liveness 初始延迟却被反复重启。</li>
<li><b>追问二：readiness 摘流后 Pod 还在，恢复条件是什么？</b>readiness 探针再次通过才重新加回 endpoints；判据是 Pod 状态 Running 但 endpoints 列表里没有它，过载恢复后探针连续成功才重新接流量。</li>
</ul>
</div>

**速记**：startup 护慢启动，liveness 失败重启，readiness 失败摘流。

## Pod 一直起不来怎么排查

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">排障</span></p>

**按"状态 → 事件 → 日志 → 依赖连通性 → 节点"五步走，先 describe 看事件，不要一上来就猜代码。**

```
kubectl -n demo describe pod web-xxx
kubectl -n demo logs web-xxx --previous
kubectl -n demo get events --sort-by=.lastTimestamp
kubectl -n demo exec -it web-xxx -- sh
```

| 状态 | 常见原因 |
| --- | --- |
| ImagePullBackOff | 镜像名/标签错、拉取凭证缺失 |
| CrashLoopBackOff | 启动即崩溃，看日志与 previous 日志 |
| Pending | 资源不足、亲和性/污点导致调度不了 |

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：Pending 与调度失败怎么区分？</b>describe 事件报 0/3 nodes available、Insufficient cpu 或 memory，说明资源、亲和性或污点挡住调度；判据是节点可分配资源与 Pod 的 requests 是否匹配。</li>
<li><b>追问二：CrashLoopBackOff 反复重启，previous 日志能看到什么？</b>崩溃发生在当前实例启动前，用 logs --previous 看上一次退出前的报错；判据是退出状态码，137 为 OOMKilled，其余非零退出且日志有启动异常属应用自身问题。</li>
</ul>
</div>

**速记**：get 看状态 → describe 看事件 → 日志含 previous → exec 测依赖 → 回头看节点。

## 容器网络有哪几种模式

<p class="q-tags"><span class="q-tag">进阶</span></p>

**单机看运行时本地网络模式，跨节点看 K8s CNI 插件方案，两层不要混着答。**

| 本地模式 | 说明 |
| --- | --- |
| bridge | 默认，veth 接网桥，容器间经 NAT 互通 |
| host | 直接复用宿主网络栈，无网络隔离 |
| none / container | 仅 lo 回环；或共享另一个容器的 netns |

```
K8s CNI 方案：
  Flannel：二层 overlay，跨节点隧道，配置简单
  Calico ：三层路由 + 网络策略，适合大规模与策略管控
  Cilium ：基于 eBPF，L3/L4/L7 策略与可观测性
```

**速记**：单机 bridge/host/none/container；跨节点靠 CNI（Flannel/Calico/Cilium）。

## requests 和 limits 怎么设，为什么会 OOMKilled

<p class="q-tags"><span class="q-tag">进阶</span></p>

**requests 用于调度与资源保障，limits 是 cgroup 硬上限；内存超过 limits 会被内核 OOM Kill，退出码 137。**

```yaml
resources:
  requests: { cpu: 100m, memory: 128Mi }
  limits:   { cpu: 500m, memory: 256Mi }
```

| 资源 | 超 limits 的后果 |
| --- | --- |
| 内存 | 不可压缩，超限直接 OOMKilled，容器被杀 |
| CPU | 只限流节流（throttle），不会杀进程 |

**口径**：137 = 128 + SIGKILL(9)；`kubectl describe pod` 里看 Last State 的 Reason 是否 OOMKilled，再查内存泄漏、堆上限与真实水位。

**速记**：requests 管调度，limits 管上限；内存超限 137，CPU 超限只节流。

## ConfigMap 与 Secret 的用法与边界

<p class="q-tags"><span class="q-tag">进阶</span></p>

**ConfigMap 放非敏感配置，Secret 放敏感信息；Secret 默认只是 base64 编码，不等于加密。**

| 对比 | ConfigMap | Secret |
| --- | --- | --- |
| 用途 | 环境变量、配置文件 | 密码、token、证书 |
| 存储 | 明文存 etcd | base64 编码存 etcd |
| 更新 | 挂载文件热更新，env 注入不自动刷新 | 同左 |

```
kubectl -n demo create cm app-config --from-file=app.yaml
kubectl -n demo create secret generic db-pass --from-literal=password=xxx
```

**边界**：生产配合 RBAC 限制 Secret 访问、开启 etcd 静态加密，敏感值纳入外部密钥管理，不写进镜像层或 Git 仓库。

**速记**：CM 放普通配置，Secret 放敏感信息；base64 是编码不是加密。

## PV、PVC 与 StorageClass 的关系

<p class="q-tags"><span class="q-tag">进阶</span></p>

**PV 是集群里的存储资源，PVC 是用户的存储申请，StorageClass 按模板动态创建 PV。**

```
动态供给：PVC → StorageClass（模板 + provisioner）→ 自动创建 PV → 绑定挂载
静态供给：管理员手工创建 PV，PVC 按容量与访问模式匹配绑定
```

| 对象 | 角色 |
| --- | --- |
| PV | 一块真实存储（NFS、云盘、本地盘等） |
| PVC | 申请容量与访问模式，对接业务 Pod |
| StorageClass | 动态供给模板，含 provisioner 与回收策略 |

**口径**：访问模式 RWO / ROX / RWX；回收策略 Retain 保留数据、Delete 随 PVC 删除；有状态服务先确认多节点读写能力。

**速记**：PVC 申请，PV 落地，SC 自动造 PV。

## HPA 和 PDB 怎么配合

<p class="q-tags"><span class="q-tag">场景</span></p>

**HPA 按指标自动扩缩容，PDB 保证同时不可用的副本数有下限，两者配合避免缩容或节点维护时把服务缩到不可用。**

```yaml
# HPA：按 CPU 利用率扩缩
minReplicas: 3
maxReplicas: 10
targetCPUUtilizationPercentage: 70
---
# PDB：同时不可用副本上限
minAvailable: 2
```

**配合口径**：HPA 缩容不能突破 PDB 约束；发布、节点驱逐时 PDB 拦截过量下线；副本冗余按容量规划留足，不能只压成本。

**速记**：HPA 负责按需伸缩，PDB 守住可用下限。

## 节点 NotReady 怎么排查

<p class="q-tags"><span class="q-tag">场景</span></p>

**先看节点 Conditions 与 kubelet 状态，再沿资源压力、容器运行时、磁盘、CNI 网络四条线缩小范围。**

```
kubectl describe node node-1
kubectl get node -o wide
kubectl -n kube-system get pod -o wide | grep node-1
journalctl -u kubelet --no-pager
```

| 方向 | 常见现象 |
| --- | --- |
| 资源压力 | 内存/磁盘/PID 耗尽，节点被压驱逐 |
| kubelet / 运行时 | 进程挂掉、容器运行时异常 |
| 磁盘 / 网络 | 容量或 inode 写满；CNI 插件异常 |

**速记**：describe node 看 Conditions → kubelet 与运行时 → 资源与磁盘 → CNI 网络。
