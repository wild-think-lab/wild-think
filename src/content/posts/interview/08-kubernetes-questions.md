---
title: Kubernetes 面试题：从"会用"到"能答到点上"
description: 工作负载、调度、网络、存储、排障、安全六组面试骨架，每题结论加机制，标出追问高发点与答错即暴露的陷阱题。
date: 2022-12-17
tags: [面试,Kubernetes,求职]
---

### 起因：会敲命令不等于答得到点上，面试追问常卡在机制与边界

面试 Kubernetes，背过 YAML 和常用命令只是入门；面试官真正想听的是对象之间的引用关系、调度约束、网络与存储边界，以及排障时的判断链路。本篇按工作负载、调度、网络、存储、排障、安全六组给知识骨架：每题一句结论加一句关键机制，标出追问高发点和答错即暴露经验的陷阱题；目的是把"会用"组织成"能答到点上"，不是逐条背诵标准答案。

### 工作负载与对象类

对象类先理清 Pod 是最小调度单元，Deployment 管副本与滚动更新，Service 用标签选择器把流量绑到一组 Pod，ConfigMap/Secret 挂配置与凭据，Namespace 做隔离与配额。结论要落到引用关系：Deployment 创建 ReplicaSet 再拉起 Pod，Service 靠 selector 匹配 Pod 标签，配置变更是否生效取决于挂载方式与重启策略。

```bash
kubectl get deploy,rs,pod -l app=order
kubectl describe svc order
```

追问高发点：Deployment 与 StatefulSet 区别（稳定网络标识、有序部署、持久卷模板）；DaemonSet 适用场景；一个 Pod 里多个容器怎么共享存储。陷阱题："Pod 重启后 IP 变不变"——结论是 Pod IP 会变，访问应走 Service 而非 Pod IP；答成固定 IP 说明没理解服务抽象。

Deployment 滚动更新靠 ReplicaSet 版本交替，maxSurge 与 maxUnavailable 控制新旧副本比例，回滚是切回上一 ReplicaSet。StatefulSet 为每个副本生成固定身份与有序名字，配合 volumeClaimTemplates 给稳定存储，有状态数据库、队列这类需要稳定网络标识和顺序部署的场景才用。DaemonSet 在每个匹配节点上跑一个副本，适合日志采集、监控代理、节点级 agent。多容器 Pod 用 emptyDir 或共享卷在容器间传文件，同 Pod 内容器共享网络命名空间，可用 localhost 互访。

### 调度与网络类

调度类讲清节点选择链路：kubelet 上报资源与状态，调度器过滤不可用节点再打分选优，亲和、污点容忍、资源 requests/limits 都参与过滤。网络类要回答 Pod 跨节点互通靠 CNI 插件，Service 分 ClusterIP/NodePort/LoadBalancer，kube-proxy 维护转发规则；Ingress 是七层入口。结论上，调度受资源与约束约束，网络连通受 CNI 与策略控制。

```bash
kubectl describe node node-1
kubectl get pods -o wide
```

追问高发点：requests 与 limits 区别、OOM 依据哪个值；污点与容忍怎么搭配；Service 找不到后端 Pod 看什么（selector 与标签）。陷阱题："设了 limits 就不会超用 CPU 吗"——CPU 超限会被限流，内存超限则 OOM 终止；把 limits 当硬隔离是常见误解。另一个陷阱是把 Ingress 当成四层负载，答不出七层路由规则即暴露。

调度过滤先排除资源不足、污点未容忍、节点选择不匹配的节点，再按资源利用率与亲和规则打分；requests 是调度依据，limits 是运行上限，OOM 按内存 limits 判定，CPU 超限只被限流不杀进程。Service 的 ClusterIP 只在集群内可达，NodePort 对外开端口，LoadBalancer 对接云厂商负载均衡；后端是否就绪看 endpoint 列表，selector 与标签对不上就没有后端。Ingress 按域名与路径把七层流量转发到不同 Service，本身不做四层端口映射。

### 存储与排障类

存储类：PV 是集群资源，PVC 是申请，StorageClass 动态供给；accessModes 表达挂载共享能力，RWO 不等于文件锁。排障类按链路定位：先看 Pod 状态与重启次数，再 describe 看 Last State 与退出码，`logs --previous` 看崩溃前输出，最后查探针、资源与下游依赖。结论是排障从现象分层下钻，不靠重启碰运气。

```bash
kubectl describe pod <pod>
kubectl logs <pod> --previous
kubectl get pvc
```

追问高发点：静态 PV 与动态供给区别；PVC 绑定失败的常见原因；退出码 137（被 OOM 或 SIGKILL）与 143（SIGTERM）含义。陷阱题："卷挂载不上先改什么"——先看 PVC 状态、存储类与节点余量，而不是直接重启 Pod。答不出退出码与 PVC 排查顺序，容易被判定只做过演示环境。

PV 集群级静态卷与 PVC 绑定，StorageClass 按模板动态创建 PV；绑定失败常因没有可用卷、存储类不存在、访问模式不匹配或节点无余量。退出码 137 多为 OOM Killer 或被强制 SIGKILL，143 是收到 SIGTERM 优雅终止，1 是应用自身报错，127 是命令找不到。排障顺序固定：状态与重启次数 → describe 上次状态与退出码 → previous 日志 → 探针与资源 → 下游依赖，每一步记录证据，不跳到重启。

### 安全与高频追问陷阱

安全类：ServiceAccount 给 Pod 身份，RBAC 授权最小化；默认关闭自动挂载令牌；NetworkPolicy 默认拒绝再放行；镜像来自可信仓库并做扫描。结论上，集群安全从身份授权、网络隔离、镜像供应链与运行时行为几层收敛。追问常落到特权容器、hostPath、capabilities 风险，以及 Pod Security 三档限制。

ServiceAccount 是 Pod 在 API 上的身份，RBAC 按 Role/ClusterRole 绑定授予资源与动词；默认挂载的令牌能访问 API，非必要关闭令牌自动挂载开关。NetworkPolicy 不创建策略时 Pod 全通，先默认拒绝再按命名空间、标签、端口放行。镜像固定 tag、来自可信仓库，准入拦截高危漏洞与未签名镜像；特权容器、hostPID、hostNetwork、挂 hostPath 都扩大宿主风险，安全上下文去掉特权与提权。

| 方向 | 结论骨架 | 追问高发点 |
| --- | --- | --- |
| 工作负载 | Deployment 管副本，Service 按标签选 Pod | StatefulSet 标识、多容器共享卷 |
| 调度网络 | 过滤打分选节点，CNI 保跨节点互通 | requests/limits、污点容忍、Service 后端 |
| 存储排障 | PV/PVC/StorageClass 分层，按退出码下钻 | 绑定失败原因、137/143 语义 |
| 安全隔离 | 身份授权最小化，网络默认拒绝 | 特权容器、令牌自动挂载、镜像扫描 |

整体答题方法：先给结论，再补机制与边界，最后举一个实际观察点。遇到不会的题，说清已知环节与需要查证的部分，比硬背概念更可信。面试前按六组自查能否画出对象引用图、调度链路与排障顺序，把命令背后的流程讲出来，才是从"会用"到"答得到点上"的关键。

### 本章要点

- 对象类讲清 Pod、Deployment、Service、ConfigMap/Secret、Namespace 的引用关系，配置生效取决于挂载与重启策略。
- 调度经过过滤与打分，requests/limits 参与约束；网络跨节点靠 CNI，Service 与 Ingress 分四七层。
- 存储分清 PV、PVC、StorageClass 与访问模式；排障按状态、退出码、上次日志、探针与依赖分层下钻。
- 安全从 ServiceAccount 身份、RBAC 最小授权、NetworkPolicy 默认拒绝、可信镜像与运行时行为收敛。
- 陷阱题集中在 Pod IP 可变、limits 非硬隔离、Ingress 七层、退出码语义，答错即暴露只做过演示。
- 答题先结论后机制再观察点，画得出引用图、调度链路与排障顺序，才算把命令理解成系统。
