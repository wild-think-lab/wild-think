---
title: 第 10 章 · 集群侧排障：Pod 起不来与"都正常但业务不通"
module: 进阶篇
summary: 按工作负载状态机对照根因，走通服务到入口的链路定位，掌握排障看不出时的四种补充手段。
minutes: 50
---

## 一、先弄懂它是什么

排障像急诊分诊：病人先按症状归类，再走对应科室的检查路径。Pod 起不来时，状态列已经给出大类——还没排上、正在拉起、反复崩溃、镜像拉不到、被节点赶走；业务不通时，再沿请求从入口到后端的链路逐段掐断定位。先归类再查命令，比从头到尾翻日志快得多。

一句话定义：本章把集群侧故障分成两类，一是 Pod 生命周期异常，按状态机对照根因；二是 Pod 都 Running 但请求不通，按 Service、Endpoints、端口、策略、Ingress 的链路逐段定位。边界：应用代码级缺陷、业务逻辑错误仍要回到开发环境调试；本章只覆盖集群调度、网络与工作负载层面的问题。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| Pending | Pod 还没调度到节点，常见于资源不足、亲和不满足或卷未绑定 |
| ContainerCreating | 已调度，正在拉镜像、挂卷或配网络，尚未进入运行 |
| CrashLoopBackOff | 容器启动即退出，被控制器按退避策略反复重启 |
| ImagePullBackOff | 反复拉取镜像失败后的退避状态，含义是镜像拿不到 |
| Evicted | 节点出现资源压力时主动把 Pod 驱逐出去 |
| OOMKilled | 容器内存超过 limits 被内核杀死，原因记在 lastState 里 |
| Endpoints | Service 选中的就绪后端 Pod 列表，为空说明没有可转发实例 |
| EndpointSlice | Endpoints 的分片实现，按规模拆分后端实例列表 |
| NetworkPolicy | 命名空间级网络策略，放行或拦截 Pod 间、Pod 到外部的流量 |
| readiness 探针 | 就绪检查，失败的 Pod 会被移出后端列表，不接流量 |
| Events | 集群记录的近期事件，按时间排序能看出调度与拉起过程 |
| 调试容器 | 临时拉起的工具容器，用于在 Pod 内或网络中做连通性检查 |

## 二、动手：从状态归类走到链路定位

**Step 1｜先看状态列，把故障归到状态机的某一类**

为什么：状态是控制器给出的第一手线索，不同状态对应完全不同的排查方向，先归类避免乱翻日志。

```bash
kubectl get pods -n app
# 预期：STATUS 列显示 Pending、ContainerCreating、CrashLoopBackOff、ImagePullBackOff 或 Running
kubectl get pods -n app -o wide
# 预期：看到节点分配与 Pod IP；Pending 的 Pod 节点列为空
```

状态对照：Pending 查调度资源、亲和与卷绑定；ContainerCreating 查镜像、存储挂载与 CNI；CrashLoopBackOff 查上次退出日志与退出码；ImagePullBackOff 查仓库凭据、镜像名与网络；Evicted 查节点压力条件；Running 但不通则进入链路定位。

偏差排查：状态在几个值之间快速切换，先抓 `get events` 看完整过程，不要只看某一瞬间的状态列。

**Step 2｜describe 读 Events，崩溃场景取上次日志**

为什么：describe 的 Events 段记录调度、拉镜像、挂卷的真实报错；崩溃原因常留在上一次进程里，当前容器可能还没输出就退出。

```bash
kubectl describe pod order-api-0 -n app
# 预期：Events 段按时间列出调度、拉取、挂载与探针失败等事件及原因
kubectl logs order-api-0 -n app --previous --tail=50
# 预期：上一次退出前的日志；先找启动失败的第一行错误，而不是末尾堆栈
```

偏差排查：`--previous` 也为空，说明进程没来得及输出就被杀，回 describe 看退出码、探针事件与 lastState 终止原因。

**Step 3｜业务不通时沿 Service 到 Ingress 逐段定位**

为什么：Pod 都 Running 不代表流量能到，请求要经过 Service 选择后端、端口匹配、策略放行、入口路由四段，逐段掐断最快定位断点。

```bash
kubectl get endpoints order-api -n app
# 预期：ENDPOINTS 列出就绪后端地址；为空说明没有可转发的就绪实例
kubectl get endpointslice -n app -l kubernetes.io/service-name=order-api
# 预期：分片后的后端列表；与 Endpoints 互为印证
kubectl get svc order-api -n app -o jsonpath='{.spec.ports[0].targetPort}{"\n"}'
# 预期：打印后端端口；核对容器实际监听端口是否一致
```

```bash
kubectl describe ingress order-ing -n app
# 预期：列出 host、path、后端 Service 与 IngressClass；404 多为规则未匹配
kubectl get networkpolicy -n app
# 预期：列出策略；有策略时核对是否放通了访问该 Service 的来源
```

链路顺序：先看 Service selector 与 Pod 标签是否一致，再看后端是否通过 readiness 进入列表，接着核对 targetPort 与容器监听端口，然后查 NetworkPolicy 是否拦截，最后看 Ingress 的 host、path 与后端。内部 curl 通而外部 404，问题在入口规则；外部 502，问题在后端无就绪实例。

偏差排查：标签对得上但 Endpoints 仍为空，查 readiness 探针是否失败把 Pod 移出了列表。

**Step 4｜describe 看不出时用四种补充手段**

为什么：有些问题 describe 只给表象，需要日志历史、事件全貌、节点侧状态或临时工具容器才能看清。

```bash
kubectl logs order-api-0 -n app --previous
# 手段一：取上次崩溃日志，定位退出前的首行错误
kubectl get events -n app --sort-by=.lastTimestamp
# 手段二：按时间排序看事件全貌，补 describe 只显示近期事件的不足
kubectl describe node 192.0.2.10 | grep -A8 Conditions
# 手段三：节点侧检查，看 kubelet、运行时、磁盘与网络压力条件
kubectl run netshoot --image=registry.example.com/netshoot:latest -n app --rm -it -- bash
# 手段四：临时调试容器，在集群内做 DNS、连通性与端口探测，用完即删
```

四种手段分工：上次日志看进程退出原因；排序事件看调度与拉起全过程；节点侧排除 kubelet、容器运行时与磁盘网络问题；调试容器从集群内部验证服务名解析、端口连通与策略放行。

偏差排查：调试容器也连不通，再从节点侧与 CNI 插件往下查；调试容器能通而真实 Pod 不通，对比两者标签、命名空间与策略归属。

**Step 5｜复现一次标签不匹配，读懂无 Endpoints 的表现**

为什么：Service 选不中后端是最常见的"都正常但不通"，亲手改一次标签能记住现象与核对点。

```bash
kubectl label pod order-api-0 -n app app=legacy --overwrite
# 预期：Pod 标签被改掉；稍后 endpoints 中该地址消失
kubectl get endpoints order-api -n app
# 预期：ENDPOINTS 为空或少了一个地址，Service 无就绪后端可转发
```

修回后核对：标签恢复、Pod 通过 readiness、地址重新进入 Endpoints。偏差排查：改标签后 Endpoints 未立刻恢复，先看 readiness 探针是否通过，再等控制器同步。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Pod 一直 Pending，节点列为空 | 资源不足、亲和不满足或卷未绑定 | describe pod 的 Events；`describe node` 看 Allocated resources |
| ContainerCreating 卡住不动 | 镜像拉取慢、卷挂载失败或 CNI 未就绪 | Events 中拉镜像、挂载与网络相关事件；查 CSI 与 CNI 状态 |
| CrashLoopBackOff，当前日志为空 | 进程启动即退出，原因在上一次进程 | `logs --previous`；核对退出码、探针与缺环境变量 |
| ImagePullBackOff，报 unauthorized | 缺私有仓库拉取凭据 | describe pod 看 Failed to pull 字样；核对 imagePullSecret |
| ImagePullBackOff，报 not found | 镜像名或 tag 不存在 | 核对仓库路径与不可变 tag；`top` 与仓库清单对照 |
| Service 的 Endpoints 为空 | selector 与标签不匹配，或后端未通过 readiness | 对比 Service selector 与 Pod 标签；查 readiness 探针 |
| 外部 404，内部 curl 正常 | Ingress 的 host 或 path 未匹配 | describe Ingress 核对规则、IngressClass 与后端端口 |
| 外部 502，后端 Pod 都 Running | 后端无就绪实例，或策略拦截 | get endpoints；查 NetworkPolicy 与 readiness 状态 |

## 四、五个坑

1. **CrashLoop 只盯当前日志**：重启后的新进程还没输出，当前日志往往是空的。错了会怎样：对着空日志猜启动命令，方向越偏越远。崩溃场景先带 `--previous` 取上次退出日志，找首行错误再修。
2. **看到 Running 就认为链路没问题**：Running 只代表容器进程在跑，不代表通过了 readiness、被 Service 选中或策略放行。错了会怎样：在应用代码里反复找原因，实际断点在标签、端口或网络策略。先查 Endpoints 与 targetPort，再碰业务代码。
3. **把 404 和 502 当成一类问题**：404 是入口规则没匹配上，请求可能根本没到后端；502 是后端没有就绪实例。错了会怎样：404 去改应用接口，502 去调入口路由，两边都修不到点上。按返回码先判断断点在入口还是后端。
4. **describe 看不出就放弃集群侧**：有些问题 describe 只显示表象，日志历史、事件全貌、节点状态和临时调试容器才给得出线索。错了会怎样：卡在表象反复重启，问题依旧。按四种手段依次补查，不要只依赖一个 describe。
5. **忽视节点压力导致的 Evicted**：节点磁盘、内存或 PID 压力会主动驱逐 Pod，单看 Pod 状态容易误判成程序崩溃。错了会怎样：在被驱逐的 Pod 里找代码问题，实际根因在节点容量与压力条件。Evicted 先 describe node 看 Conditions，解除压力后再让 Pod 重新调度。

## 五、检查清单

```text
[ ] 会按 Pending、ContainerCreating、CrashLoopBackOff、ImagePullBackOff、Evicted 归类根因
[ ] 排障先 describe pod 读 Events，崩溃场景记得带 logs --previous
[ ] 业务不通会沿 selector、Endpoints、targetPort、NetworkPolicy、Ingress 逐段定位
[ ] 能区分 404（规则未匹配）与 502（后端无就绪实例）
[ ] describe 看不出时会用上次日志、排序事件、节点侧检查、临时调试容器四种手段
[ ] 会核对 readiness 探针是否把 Pod 移出后端列表
[ ] 能从 EndpointSlice 与标签对照判断 Service 是否选中就绪实例
[ ] 练习目录里保留一份排障命令清单，遇到新案例回填现象、根因与修法
```
