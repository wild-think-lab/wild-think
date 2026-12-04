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

**原理一句话**：容器共享宿主内核，靠 namespace 隔离进程、网络、文件系统等视图，靠 cgroups 限额 CPU、内存与 IO；虚拟机在 Hypervisor 之上虚拟化整机硬件，每台 Guest 都跑自己独立的内核。容器本质是宿主上被隔离的进程，VM 是一台完整的虚拟电脑。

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

**数字口径**：容器启动只是 fork 一个受限进程，毫秒到秒级；VM 要拉起 Guest 内核和一套操作系统，通常十几秒到分钟级。容器镜像 MB 级，VM 每个都占独立磁盘镜像，密度低得多。

**现场场景**：同一台宿主上十几个容器打包同构服务，追求密度和发布速度；只有跑需要独立内核模块的老式应用，或多租户不可信负载、需要强隔离边界时才落到 VM。共享内核决定了它不能当成虚拟机级隔离。

收口到"共享内核 + namespace/cgroups 轻量隔离，VM 虚拟化硬件 + 独立内核强隔离"即可。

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

**原理一句话**：镜像按 Dockerfile 指令逐层叠加，每层只读、可跨镜像复用；改动命中某一层，从这层往下才重建，上层缓存继续复用。瘦身就围绕减层、弃用基础包、多阶段构建，把构建工具链挡在运行镜像之外。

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

**命令与口径**：`docker history <镜像>` 看每层大小定位最胖层；多个 `RUN` 用 `&&` 合并成一层并在同条命令里清包缓存。运行阶段只拷编译产物，不带源码和编译工具链。

**数字口径**：基础层被多镜像共享，基础镜像有漏洞要批量重建上层；拉取时未命中的层才下载。distroless 阶段里不应出现 shell 和包管理工具，否则说明构建依赖被带进去了。

**现场场景**：一个 Go 服务初版镜像近 800M，history 看到编译阶段把整个 SDK 和源码留在最终镜像；多阶段构建后只放静态二进制，降到 20M 以内。别靠在运行镜像里删文件减体积，删除只在上层打标记，底层仍占空间。

收口到"分层只读可复用，瘦身靠多阶段构建 + 小基础镜像 + 同层清缓存"即可。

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

**原理一句话**：Service 是集群内四层负载均衡，kube-proxy 以 iptables/IPVS 把虚拟 IP 转发到后端 Pod；Ingress 是七层入口，按域名、路径做 HTTP 路由，背后指向 Service。四层管端口协议，七层管 URL 域名。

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

**命令与口径**：`get svc` 看类型、端口与后端 Endpoints；`describe ingress` 看路由规则。Service 维护 Endpoints，Pod 就绪才加入；非 HTTP/HTTPS 协议 Ingress 不生效，走 NodePort/LB 四层透传。

**现场场景**：外部访问报 502，先确认 Service 有后端 Endpoints，再看 Ingress 路径与后端是否对得上；常见是指向错误 Service/端口、路径与 context-path 不一致。

收口到"Service 管集群内四层转发，Ingress 按域名/路径做七层入口"即可。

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

**原理一句话**：Deployment 按 maxSurge / maxUnavailable 逐步替换 Pod，每次版本生成一个新 ReplicaSet；新集扩容、旧集缩容，回滚就是切回旧 ReplicaSet。

```
kubectl rollout status  deployment/web -n demo
kubectl rollout history deployment/web -n demo
kubectl rollout undo   deployment/web --to-revision=3
```

| 参数 | 含义 |
| --- | --- |
| maxSurge | 滚动过程中最多比期望副本多出多少 |
| maxUnavailable | 滚动过程中最多允许多少副本不可用 |

**机制与口径**：新 Pod 就绪探针通过后才接流量，探针不过滚动卡住。`history` 列可回退 revision，`undo` 切回旧 ReplicaSet。`revisionHistoryLimit` 默认留 10 个旧集，超上限清理后无法再 undo。

**现场场景**：发布卡在中途，status 一直等待就绪，新 Pod readiness 反复失败；先修探针或回滚上一 revision，别手动扩新副本。回滚前确认目标 ReplicaSet 还在。

收口到"滚动靠 Surge/Unavailable 控节奏，回滚切回旧 ReplicaSet"即可。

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

**原理一句话**：三种探针后果不同——startupProbe 保护慢启动，通过前不跑另两个；liveness 失败重启容器；readiness 失败只从 Endpoints 摘除、不重启。重启解决"卡死"，摘流解决"暂时过载"。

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

**配置口径**：启动慢的应用先配 startupProbe 给足宽限，避免被 liveness 误杀；readiness 过载、依赖抖动时摘流不重启。宽限等于 `failureThreshold × periodSeconds`；startup 通过前另两个不生效。

**现场场景**：一个老服务冷启动要 40 秒，初版只配 liveness 被反复重启；补 startup 宽限到 60 秒后稳定。把 DB 探活放进 readiness，DB 短暂抖动时摘流、恢复后自动接回，属合理使用。

收口到"startup 护慢启动、liveness 失败重启、readiness 失败摘流"，三者后果不能混用。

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

**原理一句话**：按"状态 → 事件 → 日志 → 依赖 → 节点"五步走，先 `describe` 看事件状态，别一上来猜代码。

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

**排查口径**：`describe` 看 Conditions、事件和退出原因；`logs --previous` 看上一次崩溃前输出；`exec` 测依赖。137 = 128 + SIGKILL(9)，通常 OOMKilled；Pending 报资源不足是亲和污点挡调度。

**现场场景**：一批新 Pod 一直 Pending，事件显示 CPU 不足，requests 偏高、余量不够，调低或加节点后调度上；CrashLoopBackOff 则先看 previous 日志里的启动报错。

收口到"get 看状态 → describe 看事件 → 日志含 previous → exec 测依赖 → 回头看节点"即可。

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

**原理一句话**：单机看运行时本地网络模式，跨节点看 K8s CNI 插件方案，两层不要混着答。本地模式决定容器怎么接宿主网络栈；CNI 负责给跨节点 Pod 分配互通地址并下发网络策略。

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

**命令与口径**：`docker network inspect <网桥>` 看本地网桥和挂载容器；K8s 侧 `kubectl get pods -n kube-system` 找 CNI 插件 DaemonSet，`kubectl describe node` 看 PodCIDR。bridge 下容器通过 veth pair 连网桥，出宿主走 NAT；host 模式直接用宿主 IP 和端口，省掉 NAT 但隔离变弱；container 模式多用于边车共享网络命名空间。

**数字口径**：bridge 是单机默认，跨节点互通要靠 CNI overlay 或路由；host 模式容器端口和宿主端口直接占用，端口冲突风险高。Flannel 简单但策略能力弱，Calico 强在网络策略和三层路由，Cilium 靠 eBPF 在报文路径上做策略和观测，能力与复杂度依次上升。

**现场场景**：跨节点两个 Pod 互不通，先在各自节点上 ping 本机 Pod 确认本地网络正常，再查 CNI：Flannel 场景看隧道接口和节点 PodCIDR 是否冲突，Calico 场景看节点路由和 NetworkPolicy 是否把流量挡掉。host 模式下偶发端口占用导致容器起不来，本质是多个容器复用了同一宿主端口，不属于 CNI 故障。

收口到"单机 bridge/host/none/container，跨节点靠 CNI（Flannel/Calico/Cilium）"，本地模式与集群方案分层回答即可。

**速记**：单机 bridge/host/none/container；跨节点靠 CNI（Flannel/Calico/Cilium）。

## requests 和 limits 怎么设，为什么会 OOMKilled

<p class="q-tags"><span class="q-tag">进阶</span></p>

**原理一句话**：requests 用于调度和资源保障，决定 Pod 被排到哪台节点；limits 是 cgroup 硬上限。内存不可压缩，超过 limits 会被内核 OOM Kill；CPU 可压缩，超了只限流节流、不会杀进程。

```yaml
resources:
  requests: { cpu: 100m, memory: 128Mi }
  limits:   { cpu: 500m, memory: 256Mi }
```

| 资源 | 超 limits 的后果 |
| --- | --- |
| 内存 | 不可压缩，超限直接 OOMKilled，容器被杀 |
| CPU | 只限流节流（throttle），不会杀进程 |

**命令与口径**：`kubectl describe pod` 看 Last State 的 Reason 是否 OOMKilled，退出码 137；再查应用内存泄漏、堆上限和真实水位。requests 要按长期平均水位设，limits 按峰值余量设；只设 limits 不设 requests 时调度按 limits 估算，容易造成资源浪费。

**数字口径**：137 = 128 + SIGKILL(9)。未设 requests 时 Pod QoS 为 BestEffort，节点资源紧张时优先被驱逐；设了 requests 和 limits 进 Burstable，requests 等于 limits 进 Guaranteed。CPU 单位 `100m` 是 0.1 核；内存超出 limits 立刻被杀，CPU 超限只是把频率压下来。

**现场场景**：服务间歇性被杀，describe 显示 Last State Reason=OOMKilled、退出码 137，JVM 堆设得比容器 memory limits 还大，堆外和元空间再加进来就越界；把堆上限压到 limits 的七成左右并留出余量后稳定。另一类是节点内存紧张时 BestEffort Pod 先被驱逐，排查要看 QoS 等级而不只是单个容器被杀。

收口到"requests 管调度保障，limits 管硬上限；内存超限 137，CPU 超限只节流"，QoS 等级与驱逐顺序可以作为补充点。

**速记**：requests 管调度，limits 管上限；内存超限 137，CPU 超限只节流。

## ConfigMap 与 Secret 的用法与边界

<p class="q-tags"><span class="q-tag">进阶</span></p>

**原理一句话**：ConfigMap 放非敏感配置，Secret 放敏感信息；两者都可以挂成环境变量或挂载文件。Secret 默认只是 base64 编码存 etcd，不等于加密，拿到编码值可以直接解码。

| 对比 | ConfigMap | Secret |
| --- | --- | --- |
| 用途 | 环境变量、配置文件 | 密码、token、证书 |
| 存储 | 明文存 etcd | base64 编码存 etcd |
| 更新 | 挂载文件热更新，env 注入不自动刷新 | 同左 |

```
kubectl -n demo create cm app-config --from-file=app.yaml
kubectl -n demo create secret generic db-pass --from-literal=password=xxx
```

**命令与口径**：`create cm --from-file` 按文件建配置，`create secret generic --from-literal` 按键值建 Secret。挂载成文件的配置，更新后文件内容会逐步刷新；以 env 形式注入的变量，Pod 重启前不会自动更新。大配置项建议挂文件，小参数用 env。

**数字口径**：Secret 的 base64 是编码不是加密，任何能 get Secret 的人都能解码；etcd 开启静态加密才落盘加密。ConfigMap 和 Secret 都有大小上限（etcd 层面，具体以官方文档为准），大块内容不要塞进对象。挂载的文件在容器里按 key 成为子文件，权限位可单独设置。

**现场场景**：改了配置文件但 Pod 里读到的还是旧值，核对后发现是用 env 注入的，环境变量不会热更新，重启 Pod 才生效；改用挂载文件后后续变更能自动刷新。另一类风险是把数据库密码写进镜像层或 Git 仓库，镜像层即使删文件也可能被还原，敏感值必须走 Secret 或外部密钥管理。

收口到"CM 放普通配置，Secret 放敏感信息；base64 是编码不是加密"，热更新方式与访问权限是边界要点。

**速记**：CM 放普通配置，Secret 放敏感信息；base64 是编码不是加密。

## PV、PVC 与 StorageClass 的关系

<p class="q-tags"><span class="q-tag">进阶</span></p>

**原理一句话**：PV 是集群里的一块真实存储资源，PVC 是用户对存储的申请，StorageClass 是按模板动态创建 PV 的工厂。业务 Pod 只对接 PVC，由 PVC 去绑定 PV，静态供给由管理员手工建 PV，动态供给由 provisioner 自动造。

```
动态供给：PVC → StorageClass（模板 + provisioner）→ 自动创建 PV → 绑定挂载
静态供给：管理员手工创建 PV，PVC 按容量与访问模式匹配绑定
```

| 对象 | 角色 |
| --- | --- |
| PV | 一块真实存储（NFS、云盘、本地盘等） |
| PVC | 申请容量与访问模式，对接业务 Pod |
| StorageClass | 动态供给模板，含 provisioner 与回收策略 |

**命令与口径**：`kubectl get pv,pvc,sc` 看三者绑定关系；PVC 状态 Pending 说明没匹配到可用 PV 或 SC 未正确配 provisioner。访问模式 RWO 单节点读写、ROX 多节点只读、RWX 多节点读写；有状态服务先确认存储是否支持多节点读写。

**数字口径**：回收策略 Retain 保留数据，PVC 删除后 PV 仍在需手工清理；Delete 随 PVC 一起删除底层存储。存储类定义 provisioner、挂载选项和 reclaim policy；动态供给下 PVC 申请的容量要在 provisioner 支持范围内。云盘类存储通常只支持 RWO，跨节点共享要用 NFS 或分布式存储。

**现场场景**：一个有状态应用多副本调度到不同节点，挂载后报卷不能同时挂多个节点，核对访问模式是 RWO，而云盘只支持单节点挂载；改成 RWX 共享存储或把副本调度到同节点才解决。另一类是 PVC 一直 Pending，发现 StorageClass 的 provisioner 没装或后端存储凭证缺失，PV 根本没被创建。

收口到"PVC 申请、PV 落地、SC 自动造 PV"，访问模式和回收策略决定了多节点可用性与数据去留。

**速记**：PVC 申请，PV 落地，SC 自动造 PV。

## HPA 和 PDB 怎么配合

<p class="q-tags"><span class="q-tag">场景</span></p>

**原理一句话**：HPA 按指标自动扩缩容，PDB 保证同时不可用的副本数有下限。HPA 负责按需伸缩，PDB 守住可用性底线，两者配合避免缩容、发布或节点维护时把服务缩到不可用。

```yaml
# HPA：按 CPU 利用率扩缩
minReplicas: 3
maxReplicas: 10
targetCPUUtilizationPercentage: 70
---
# PDB：同时不可用副本上限
minAvailable: 2
```

**命令与口径**：`kubectl get hpa` 看当前副本、指标和目标值；`kubectl get pdb` 看 minAvailable 或 maxUnavailable 约束。HPA 缩容时不能突破 PDB 设定的可用下限；节点驱逐、滚动发布时 PDB 拦截过量下线。副本冗余要按容量规划留足，不能只压成本。

**数字口径**：HPA 支持 CPU、内存和自定义指标（如 QPS、队列长度）；`minReplicas` 是保底副本，`maxReplicas` 是上限。PDB 用 `minAvailable` 保证最少可用副本，或用 `maxUnavailable` 限制最多不可用比例。HPA 扩缩有冷却窗口，指标抖动不会立刻反复伸缩；PDB 不阻止缩容本身，只是要求过程中始终保住可用数。

**现场场景**：发布时想把旧副本全部下线换新版本，PDB 设了 minAvailable=2，系统只允许先摘到剩 2 个可用再继续，保证过程中服务不中断。另一类反例是 HPA 把副本缩到 1，恰逢节点维护被驱逐，服务直接不可用；设好 minReplicas 和 PDB 下限后，即使缩容也保留了容错余量。

收口到"HPA 负责按需伸缩，PDB 守住可用下限"，扩缩容节奏与发布/驱逐场景要一起考虑。

**速记**：HPA 负责按需伸缩，PDB 守住可用下限。

## 节点 NotReady 怎么排查

<p class="q-tags"><span class="q-tag">场景</span></p>

**原理一句话**：先看节点 Conditions 与 kubelet 状态，再沿资源压力、容器运行时、磁盘、CNI 网络四条线缩小范围。NotReady 是节点上 kubelet 上报的综合状态，背后可能是资源、运行时或网络任一环节异常。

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

**排查口径**：`describe node` 看 Conditions 里 MemoryPressure、DiskPressure、PIDPressure、Ready 是 True 还是 False；`get node -o wide` 看内网 IP 和就绪状态；系统日志查 kubelet 和容器运行时（containerd/docker）；CNI 异常时节点上 Pod 拿不到地址或跨节点不通。

**数字口径**：DiskPressure 不只看磁盘容量，inode 写满也会触发；内存压力下 kubelet 按 QoS 优先级驱逐 Pod。kubelet 与运行时之间通信异常会让节点状态异常；CNI 插件 DaemonSet 在该节点没起来，节点 Pod 网络不通但节点本身可能仍 Ready。

**现场场景**：一个节点 NotReady，describe 显示 DiskPressure，登录后发现日志分区 inode 耗尽，磁盘容量还有空间；清理小文件和旧日志后压力解除。另一类是 kubelet 进程退出，journalctl 看到与运行时握手失败，重启运行时和 kubelet 后恢复。网络方向则是 CNI Pod 处于异常，跨节点访问不通，需要查插件日志和节点路由。

收口到"describe node 看 Conditions → kubelet 与运行时 → 资源与磁盘 → CNI 网络"，四条线按 Conditions 提示优先切入。

**速记**：describe node 看 Conditions → kubelet 与运行时 → 资源与磁盘 → CNI 网络。
