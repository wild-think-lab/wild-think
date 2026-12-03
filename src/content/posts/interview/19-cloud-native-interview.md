---
title: 云原生面试：从"用过"到"设计过"
description: 面试答题结构：结论到证据到命令；Pod 卡住、服务不通、502 三段现场题排障与判读，发布、网络与存储追问。
date: 2026-01-17
tags: [面试,云原生,Kubernetes]
---

### 起因：概念背得熟，一追问命令就卡住

一次云原生面试，候选人能说出"Service 是负载均衡""Pod 是最小调度单元"，但场景往前推一层：Pod Pending 先看什么？端点为空怎么排查？502 断在哪段？候选人只能重复概念，给不出命令与判读依据。岗位考的不是背诵定义，而是现场定位链条：结论、证据、命令与输出含义。本篇按 Pending、Service 不通、Ingress 502 三段展开，配排障命令与判读信号。

### 答题结构：结论 → 证据 → 命令 → 边界

云原生现场题的推荐作答顺序：先一句结论说最可能的方向，再说明用什么证据证实或排除，然后给出命令与预期输出，最后补边界条件与反例。空泛回答（"看日志、查网络"）会被继续追问；能落到命令和输出字段，才说明真排过障。

- **结论**：故障落在哪一层（调度、网络、服务发现、入口网关、存储）。
- **证据**：靠哪些对象状态、事件、指标或日志判断该层有问题。
- **命令**：具体 `kubectl` 子命令与参数，能说清输出里哪一行是关键。
- **边界**：什么情况下结论不成立，相邻层怎么排除。

准备面试时，每个高频考点都要能配一条亲手跑过的命令；只记命令名不记得输出判读，追问两轮就会露怯。

### 第一段：Pod Pending 怎么查

Pending 表示 Pod 还没被调度到节点，先看 describe 里的 Events，而不是先猜资源不足。

```bash
kubectl get pods -n order
kubectl describe pod <pod-name> -n order
```

Events 里的典型原因与判读：`0/3 nodes are available` 后跟缺内存、缺 CPU，是 request 超出可分配量；节点污点（taint）与 Pod 容忍（toleration）不匹配会提示污点无法容忍；亲和性（nodeSelector、nodeAffinity）选不出节点；PVC 一直 Bound 不了，Pod 卡在等待存储卷；镜像拉不下来属于另一个状态 `ImagePullBackOff`，不是 Pending。再往下核对节点资源：

```bash
kubectl describe nodes | grep -A 8 "Allocated resources"
kubectl get pvc -n order
kubectl get nodes -o custom-columns=NODE:.metadata.name,TAINTS:.spec.taints
```

追问方向：request 与 limit 的区别、为什么超卖靠 limit 而 request 决定调度；污点驱逐与节点压力（内存、磁盘）的关系；静态 Pod 与普通 Pod 在调度上的差异。

### 第二段：Service 不通怎么查

Pod 起来了但 Service 访问不通，先查端点是否生成。Service 靠 Endpoints/EndpointSlice 匹配带正确标签的健康 Pod，端点为空通常是标签选择器或 readiness 探针问题。

```bash
kubectl get svc <svc-name> -n order
kubectl get endpoints <svc-name> -n order
kubectl get pods -n order -o wide
kubectl describe svc <svc-name> -n order
```

判读链条：`endpoints` 列表为空，核对 Service 的 selector 与 Pod 标签是否一致；端点有 ip 但访问不通，看 Pod readiness 是否通过、容器端口是否与 Service `targetPort` 对齐；跨节点不通再查 CNI 与节点路由。集群内连通性可以直接进 Pod 测：

```bash
kubectl exec -it <pod-name> -n order -- nslookup <svc-name>
kubectl exec -it <pod-name> -n order -- curl -s -o /dev/null -w "%{http_code}\n" http://<svc-name>:<port>/health
```

追问方向：kube-proxy 的 iptables 与 IPVS 模式差异；ClusterIP 是虚拟 IP，DNAT 到 Pod IP；无头 Service（headless）用于 StatefulSet 的 DNS 记录；端点摘除与 readiness 探针的关系。

### 第三段：Ingress 502 怎么查

502 是入口网关收到上游无效响应，链路从 Ingress 控制器、Service、端点到 Pod 逐层往下排。先确认控制器本身活着，再看后端端点与 Pod 日志。

```bash
kubectl get pods -n ingress-nginx
kubectl describe ingress <ingress-name> -n order
kubectl get endpoints <svc-name> -n order
kubectl logs <ingress-controller-pod> -n ingress-nginx --tail=100
```

常见断点：Ingress 指向的 Service 选错端口或后端无健康端点；Pod readiness 没通过，端点已摘除；应用监听 localhost 而不是容器网卡；后端超时或崩溃；TLS 证书与后端协议（http/https）配置不符。控制器日志里能看到 upstream 地址与连接拒绝记录，据此判断是端点为空还是连上了但后端报错。

| 现场现象 | 先跑的命令 | 判读信号 |
| --- | --- | --- |
| Pod 一直 Pending | `describe pod` 看 Events | 资源不足、污点、亲和性或 PVC 未 Bound |
| Service 无端点 | `get endpoints` + 标签核对 | selector 与 Pod 标签不一致或探针未过 |
| 集群内 DNS 解析失败 | `exec` 内 `nslookup` | CoreDNS 异常或 Service 名/命名空间写错 |
| Ingress 返回 502 | 控制器日志 + 端点核对 | 后端无健康端点、端口错或应用未监听网卡 |
| 跨节点 Pod 不通 | `exec` 互访 + 节点路由 | CNI 插件异常、MTU 或封装配置问题 |

### 追问：滚动发布卡住在什么环节

滚动更新卡住，先看新旧 ReplicaSet 与每个新 Pod 的状态，不要只盯 Deployment 事件。

```bash
kubectl rollout status deploy/<name> -n order
kubectl rollout history deploy/<name> -n order
kubectl get replicasets -n order
kubectl describe deploy <name> -n order
```

卡点常见原因：新 Pod readiness 探针一直不过（依赖未就绪、配置错误）；`maxUnavailable: 0` 时 surge 副本起不来，旧副本不能下线；PDB 导致节点无法驱逐；新镜像启动崩溃进入 CrashLoopBackOff；接口或数据格式不兼容，新旧版本无法共存。回答时要讲清滚动更新的前提：探针真实可用、`preStop` 优雅退出、接口向前兼容、容量有 PDB 保护。回滚命令与判读也要能脱口而出：`kubectl rollout undo deploy/<name>`，再用 `rollout status` 确认回退完成。

### 追问：CNI 与存储的延伸考点

网络与存储是现场题最容易深挖的两块。CNI 方向：Pod 跨节点通信走 overlay（VXLAN 封装）还是 underlay（BGP 路由）；veth  pair、节点路由表与 Pod CIDR 的关系；VXLAN 封装后 MTU 要下调（常见 1450），MTU 不匹配表现为小包通、大包丢；跨节点不通时先同节点互访、再跨节点互访分层定位。

存储方向：PVC 挂不上先 `describe pvc` 看 Events；核对 StorageClass 是否匹配、CSI 插件 Pod 是否正常运行；访问模式 RWO/RWX 与后端能力是否一致；后端容量、权限与卷残留也是常见根因。有状态服务的卷可用性、快照与备份恢复，常和调度、网络题组合出现。回答这类追问时，能说出"先分哪一层、再用什么命令证实"，比背诵 CNI 插件名单更有说服力。

### 本章要点

- 现场答题按结论、证据、命令、边界展开，每条结论配一条亲手跑过的命令与输出判读。
- Pod Pending 先看 `describe pod` 的 Events：资源、污点、亲和性、PVC 绑定、镜像拉取分别对应不同状态。
- Service 不通先查端点：selector 标签对齐、readiness 探针、targetPort 端口，再进 Pod 做 DNS 与连通性验证。
- Ingress 502 从控制器日志、Service 端点、Pod 监听网卡逐层排，区分无健康端点与连上后后端报错。
- 滚动卡住看新旧 ReplicaSet、探针、surge 容量、PDB 与崩溃日志，前提是探针、优雅退出与前后兼容齐备。
- CNI 按同节点到跨节点分层定位，关注封装与 MTU；PVC 排查先看 Events、StorageClass、CSI 插件与访问模式。
