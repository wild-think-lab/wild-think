---
title: 容器退出码：137、143、1 分别意味着什么
description: 读懂容器退出码背后的信号语义：137 是 SIGKILL（常为 OOMKilled）、143 是 SIGTERM、139 是段错误；结合 describe 的 Last State/Reason、OOMKilled 与 Evicted 的区别，以及排查顺序。
date: 2026-08-28
tags: [Kubernetes,容器,排障]
---

### 起因：Pod 一直重启，describe 里只看到 CrashLoopBackOff

排查 K8s 故障时，"Pod 又崩了"是一句无效描述。真正能定位问题的线索藏在退出码和 Last State 字段里：同样是重启，被 OOM 杀掉、收到终止信号、应用自身报错退出，成因和处理方向完全不同。先读懂退出码背后的信号语义，再顺着 describe、previous 日志、节点日志往下查。

### 退出码与信号：128 + 信号号 的换算

Linux 进程被信号终止时，退出码不是信号本身，而是 `128 + 信号编号`。常见信号：SIGKILL 是 9，SIGTERM 是 15，SIGSEGV 是 11。于是：

- 退出码 137 = 128 + 9，SIGKILL，进程被强制杀死，常见于 OOMKilled。
- 退出码 143 = 128 + 15，SIGTERM，进程收到优雅终止信号，可能是正常滚动更新，也可能是被探针或控制器终止。
- 退出码 139 = 128 + 11，SIGSEGV，段错误，通常是程序内存访问违规。
- 退出码 1：应用自身错误退出，业务代码抛异常后没有兜底。
- 退出码 0：正常退出；常驻服务退出码 0，要查启动命令是不是该一直挂着。

### 常见退出码对照表

| 退出码（信号/语义） | 常见成因 | 排查方向 |
| --- | --- | --- |
| 0（正常退出） | 主进程跑完就退出，本应常驻 | 查启动命令、entrypoint 是否缺前台进程 |
| 1（应用错误） | 业务异常、配置错误、依赖初始化失败 | 看日志首个错误堆栈 |
| 137（SIGKILL，128+9） | OOMKilled、被强杀、节点压力驱逐 | describe 看 Reason 与 OOMKilled，查 limits |
| 143（SIGTERM，128+15） | 滚动更新、探针终止、缩容 | 查部署抖动、探针配置与优雅停机 |
| 139（SIGSEGV，128+11） | 段错误、内存越界 | 查程序崩溃栈、依赖库与架构匹配 |
| 126/127（权限/命令不存在） | entrypoint 无执行位、命令路径错、镜像架构不符 | 查可执行位、PATH、镜像架构 |

### describe 里该看哪几个字段

`kubectl describe pod` 的 Events 之外，容器状态里有两组关键字段：`Last State` 记录上一次退出的状态，包含 `Exit Code`、`Reason`、`Signal`、退出时间；`State` 是当前状态。OOMKilled 会在 Last State 的 Reason 里写明。

```bash
kubectl describe pod <pod> | sed -n '/Last State/,/^$/p'
kubectl describe pod <pod> | grep -E 'Exit Code|Reason|OOMKilled|Signal'
```

只看 `CrashLoopBackOff` 状态名没有信息量，必须下钻到退出码和 Reason。`OOMKilled: true` 直接指向内存超限；Reason 为 `Error` 配合退出码 1，回到应用日志找首条报错。

### OOMKilled 与 Evicted 的区别

两个概念容易混：OOMKilled 是容器内存撞到 limits，被内核 OOM 机制杀掉，退出码 137，Pod 会重启；Evicted 是节点层面资源紧张（磁盘、内存压力），kubelet 把 Pod 驱逐出去，Pod 状态变为 Evicted，不再由容器重启拉起。

- OOMKilled：查容器 memory limits 是否低于实际需求，应用是否有内存泄漏；调 limits 前先看真实用量，不是一味放大。
- Evicted：看节点 `kubectl describe node` 的 Conditions 与压力原因（MemoryPressure、DiskPressure），区分是节点容量问题还是本地存储膨胀。
- 两者都可能表现为 Pod 消失或重启，但一个在容器内、一个在节点层，处理方向不同。

退出码 0 出现在常驻服务上，还要区分是不是主进程退出而 sidecar 仍在跑：多容器 Pod 里某个容器正常退出，Pod 状态不一定立刻变不健康，但主容器退出会触发重启策略。结合 `kubectl describe` 里每个容器各自的 State 分开看，不要把整个 Pod 的状态当成单一容器的结论。

### init 容器失败与排查顺序

Pod 里有 init 容器时，主容器还没起来就可能失败。init 容器失败会在 Events 里显示对应状态，日志要单独指定容器名查看：

```bash
kubectl logs <pod> -c <init-container-name>
# 崩溃的主容器看上一次实例日志
kubectl logs <pod> --previous --tail=100
```

固定排查顺序：先 `describe` 看状态、退出码、Reason 与 Events；再 `logs --previous` 找上一实例日志；仍定位不到时上节点看 kubelet 与运行时日志、`dmesg` 确认 OOM 记录。不要一上来就删 Pod 重建，重建会丢掉退出现场和上一份日志。

### 本章要点

- 退出码按 `128 + 信号号` 换算：137 是 SIGKILL（常见 OOMKilled），143 是 SIGTERM，139 是段错误，1 是应用错误
- 同样是重启，OOM、被终止、应用报错的成因不同，先读退出码再定方向
- describe 重点看 Last State 的 Exit Code、Reason、Signal 与 OOMKilled 标记，状态名本身没有信息量
- OOMKilled 是容器内内存超限被杀，Evicted 是节点资源压力驱逐，层级与处理方向不同
- init 容器失败要单独 `-c` 取日志，主容器崩溃用 `--previous` 看上一实例
- 排查顺序固定为 describe → previous 日志 → 节点 dmesg/kubelet 日志，别急着重建 Pod 丢现场
