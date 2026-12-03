---
title: K8s 面试的现场题：十五分钟用 kubectl 定位一个故障
description: 给定一个 K8s 故障场景后，按 get/describe/logs/exec/events/top 的标准动作，梳理五类典型现象的判断路径、现场讲解要点与常见减分项。
date: 2025-03-15
tags: [面试,Kubernetes,排障]
---

### 起因：面试不是背概念，而是给你一套集群让你现场找问题

K8s 现场题常见形式：面试官给出一个现象（"这个服务访问不通，你看一下"），让你在 15 分钟里边敲命令边讲思路。这道题考的不是你能不能背出 Pod 生命周期，而是你有没有稳定的排查顺序：先确认现象和范围，再逐层定位，每一步根据输出判断下一步看哪里。把命令背得很熟但没有路径，容易在 describe、logs、exec 之间来回跳；有路径的人会先把现象分类，再按固定顺序收窄假设。下面这套动作和五类典型现象的判断路径，可以直接作为现场答题框架。

### 标准动作：从 get 到 top 的顺序

第一步先看全局：`kubectl get pods -o wide`，确认 Pod 在哪个节点、状态是什么、重启次数多少；再看同服务的其他 Pod 是否同样异常，判断是单点还是批量问题。第二步 `kubectl describe pod <name>`，重点看 Events 段：调度失败、镜像拉取、探针失败、挂载卷问题都会在这里留下原因。第三步看日志：`kubectl logs <pod>` 看当前容器，`kubectl logs <pod> --previous` 看崩溃前上一个容器的日志。第四步必要时 `kubectl exec` 进容器，验证进程、端口、配置和连通性。第五步 `kubectl get events --sort-by=.metadata.creationTimestamp` 看集群近期事件，第六步 `kubectl top pods` / `kubectl top nodes` 看资源使用。现场边敲边说："我先确认 Pod 状态和分布，再看 Events 定位卡在哪一步。"

```bash
kubectl get pods -o wide
kubectl describe pod <pod-name>
kubectl logs <pod-name> --previous
kubectl exec -it <pod-name> -- sh
kubectl get events --sort-by=.metadata.creationTimestamp
kubectl top pods
```

### Pending：调度没成功，先看 Events 的拒绝原因

Pod 一直 Pending 说明调度器没把它绑到节点上。describe 的 Events 里找调度原因：资源不足（CPU/内存 request 超过节点可用量）、污点未容忍、节点亲和不匹配、PVC 未绑定、节点处于 NotReady。对应验证：`kubectl describe node <node>` 看已分配资源和 Conditions；检查 taint 与 toleration；`kubectl get pvc` 看卷绑定状态。判断要点是 Pending 阶段容器还没启动，看 logs 没有意义，不要在日志上浪费时间。

### CrashLoopBackOff：容器在反复退出

Pod 能创建但反复重启，先看重启次数，再 `--previous` 日志找退出原因：应用启动报错、配置缺失、依赖未就绪、健康检查被误杀。区分两类情况：进程自己退出（看日志堆栈和退出码），还是探针失败被 kubelet 杀掉（describe Events 里有 Liveness 失败记录）。启动慢的应用可能被过严的 liveness 探针提前杀掉，这种情况要谈 startupProbe 的作用。进容器 `exec` 验证配置文件、环境变量和依赖连通性，不要只看一轮当前日志就下结论。

### ImagePullBackOff：镜像拉不下来

状态是 ImagePullBackOff 或 ErrImagePull，Events 里记录拉取失败原因：镜像名或 tag 写错、仓库需要认证但未配置 imagePullSecret、节点到镜像仓库网络不通、镜像不存在于对应仓库。验证：在节点上用容器运行时工具检查镜像能否拉取，核对仓库地址、tag 和密钥是否挂到对应命名空间。这类问题与应用本身无关，卡在镜像环节，logs 通常看不到业务信息。

### Service 不通：先分清是 Pod 问题还是转发问题

访问不通时先确认后端 Pod 是否 Ready：未 Ready 的 Pod 不会进 Endpoints。`kubectl get endpoints <svc>` 看后端列表是否为空；再从同节点 Pod 和跨节点 Pod 分别 curl，判断问题在本机还是跨节点网络。检查 NetworkPolicy 是否拦截、Service 端口与容器端口是否对齐、kube-proxy 是否正常。一个常考细节：ClusterIP 是虚拟 IP，ping 不通但 TCP 能通属于正常现象，不要把 ICMP 不通当成 Service 故障。

### 节点 NotReady：问题出在节点层

Pod 被驱逐或调度异常时，看 `kubectl get nodes` 的 Conditions：MemoryPressure、DiskPressure、PIDPressure、NetworkUnavailable。登到节点上检查 kubelet 状态与日志、容器运行时是否正常、磁盘是否写满（镜像和日志堆积是 DiskPressure 常见原因）、CNI 插件 Pod 是否健康。节点 NotReady 时其上 Pod 会被标记并在别处重建，先确认节点状态再看个别 Pod，避免在已失联节点上反复排查。

### 五类现象的判断路径

| 现象 | 判断路径（首看证据与命令） | 易误判点 |
| --- | --- | --- |
| Pending | Events 调度拒绝原因；describe node、get pvc | 容器未启动，看日志无效 |
| CrashLoopBackOff | 重启次数与 previous 日志；logs --previous、exec 验配置 | 探针误杀与自身退出要分开 |
| ImagePullBackOff | Events 拉取错误；核对镜像 tag、imagePullSecret | 与应用报错无关 |
| Service 不通 | Endpoints 是否有 Ready Pod；get endpoints、分节点 curl | ClusterIP 不通 ICMP 属正常 |
| 节点 NotReady | node Conditions；节点上查 kubelet、运行时、磁盘 | 先修节点再看个别 Pod |

### 常见减分项

现场答题的扣分点往往不在知识，而在习惯：跳过现象确认直接猜原因；只看当前日志不看 previous；把 Pending 当崩溃问题去翻应用日志；只复述命令不解释每一步在验证什么；发现一个错误就停止排查，不确认其他 Pod 和节点是否同类；把 ClusterIP ping 不通当成转发故障。加分项是先说清排查顺序和假设，每步用输出收窄范围，最后给出临时处置（重启、回滚、摘流量）和根因预防（探针配置、资源 request、镜像治理）。

### 本章要点

- 现场排查先确认现象范围：get -wide 看节点与重启次数，判断单点还是批量，再逐层深入
- 标准顺序：get → describe Events → logs/--previous → exec 验证 → events → top，每步按输出决定下一步
- Pending 看调度拒绝原因，容器尚未启动；CrashLoopBackOff 区分自身退出与探针误杀
- ImagePullBackOff 核对镜像 tag、仓库认证与节点网络；Service 不通先看 Endpoints 与 Ready 状态
- 节点 NotReady 先查节点 Conditions、kubelet、运行时与磁盘，再处理被驱逐的 Pod
- 答题要边敲边讲思路，按现象→定位→根因→处置→预防收尾，避免跳步猜因
