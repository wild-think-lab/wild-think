---
title: 容器退出码：137、143、1 分别意味着什么
description: Pod 五层排障：调度、拉镜像、启动、就绪探针、服务发现，每层判定命令，结合事件、描述关键段与历史日志。
date: 2026-08-28
tags: [Kubernetes,容器,排障]
---

### 起因：Pod 一直 Running 但服务不通，日志看不出问题，退出码反复出现

一个 Pod 反复重启或 Running 但业务不通，单看 logs 抓不到报错，退出码在 137、143、1 之间反复出现，分不清是调度不上、镜像拉不到、启动失败，还是探针没过、服务发现没对上。Pod 排障沿链路分层：调度、拉镜像、启动、就绪探针、服务发现，每层用一条判定命令确认卡点，结合 describe 关键段与历史日志定位。本文聚焦 Pod 自身链路，不展开节点故障与 debug 进阶。

### 第一层：调度是否成功

Pod 卡在 Pending 首先看调度。调度失败常见原因：资源不足、节点选择器或亲和性不匹配、污点容忍缺失、PVC 未绑定。`kubectl describe` 的 Events 段会记录调度器判定与失败原因，`kubectl get events` 按时间列出集群事件。

```bash
# 查看 Pod 状态与事件
kubectl get pod <pod> -o wide
kubectl describe pod <pod>

# 过滤调度相关事件
kubectl get events --field-selector involvedObject.name=<pod>
```

判定要点：Pending 且事件提示 Insufficient cpu/memory，是节点资源不够；提示 node(s) didn't match node selector / affinity，是选择条件不匹配；提示 taint 未容忍，是污点把 Pod 挡在节点外。调度成功后 Pod 进入 ContainerCreating，才轮到镜像与启动问题。先确认调度段通过，再往下一层查，避免在镜像或日志上反复找调度问题。

### 第二层：镜像能否拉取

调度到节点后，卡在 ContainerCreating 多为镜像拉取失败。常见原因：镜像名或标签写错、仓库需要认证而 secret 未挂载、节点到仓库网络不通、镜像在指定架构不存在。describe 事件会拉到 ImagePullBackOff、ErrImagePull 及具体错误。

```bash
# 查看镜像拉取事件与原因
kubectl describe pod <pod> | grep -A5 -i image
kubectl get events --sort-by=.lastTimestamp

# 核对 Pod 引用的镜像与拉取策略
kubectl get pod <pod> -o jsonpath='{.spec.containers[*].image}{"\n"}'
```

判定要点：报错 manifest unknown 或 not found，多为镜像名/标签错误；报错 pull access denied，是认证 secret 缺失或权限不足；报错 timeout/connection refused，是节点到仓库网络不通。镜像拉取成功后容器才进入启动阶段；拉取失败时不要急着看应用日志，先把镜像段打通。

### 第三层：容器是否正常启动

镜像就绪后容器开始运行，启动失败会反复退出。退出码携带信号语义：137 是被 SIGKILL 杀死，常见于 OOMKilled 或被强制终止；143 是收到 SIGTERM 正常终止信号；1 通常是应用自身初始化失败。`kubectl logs --previous` 看上一次崩溃前的日志，describe 的 Last State 记录退出码与原因。

```bash
# 当前与上一次容器日志
kubectl logs <pod>
kubectl logs <pod> --previous

# 查看 Last State、退出码与 OOM 原因
kubectl describe pod <pod> | grep -A10 -i "last state\|state\|reason"
```

判定要点：Reason 为 OOMKilled、退出码 137，是内存超 limit 被内核杀掉；退出码 1 且日志报配置缺失、依赖连不上，是应用初始化失败；143 多为收到终止信号后退出，要结合是否被探针或扩缩容驱逐。启动失败先读 previous 日志里的异常栈和报错，再核对配置、依赖与资源限额。

### 第四层：就绪探针是否通过

容器进程活着不等于服务可用。就绪探针（readinessProbe）探测失败，Pod 会从 Service 端点摘除，表现为 Running 但访问不通；存活探针失败则重启容器。探针失败常见原因：端口或路径写错、应用启动慢于探针初始延迟、健康检查依赖的后端不可用、容器内监听地址不是 0.0.0.0。

```bash
# 查看探针配置与端点状态
kubectl describe pod <pod> | grep -A8 -i probe
kubectl get endpoints <service>

# 进入容器内部探测端口与路径
kubectl exec <pod> -- curl -s http://localhost:<port>/<path>
```

判定要点：Pod 未出现在 Service 端点列表，先查就绪探针；探针一直失败看初始延迟、超时与失败阈值是否匹配应用启动速度；容器内只监听 127.0.0.1 会导致探针与外部访问失败。探针通过后 Pod 才被加入负载均衡，这一段不通，服务发现再正确也访问不到。

### 第五层：服务发现与端点对齐

最后一层是 Service 与后端端点是否对齐。Service 靠标签选择器匹配 Pod，标签不一致、端点为空、端口映射错误，都会让请求到不了后端。核对 Service 选择器、端口与 Pod 容器端口，以及端点列表里是否有就绪 Pod。

| 排障层 | 判定命令 | 常见异常 |
| --- | --- | --- |
| 调度 | describe / get events | 资源不足、选择器不匹配、污点未容忍 |
| 拉镜像 | describe 镜像段 / 事件 | 镜像名错、认证缺失、仓库网络不通 |
| 容器启动 | logs --previous / Last State | OOMKilled、初始化失败、信号终止 |
| 就绪探针 | describe 探针段 / endpoints | 端口路径错、启动慢、监听地址受限 |
| 服务发现 | get endpoints / 选择器 | 标签不匹配、端点为空、端口映射错 |

判定要点：Service 有选择器但端点为空，回到探针与启动层；端点有 Pod 但仍不通，核对 Service 端口与容器端口映射、网络策略是否拦截。跨命名空间访问还要确认名称与解析。沿五层从前往后定位，每一层用命令确认通过再进入下一层，避免把某一段的问题误归到别处。

排障记录要固化下来：记下 Pod 所在节点、镜像、退出码、失败层与最终根因，同类问题下次可直接对照退出码和事件段缩小范围。事件与 describe 输出有时效性，复现时尽快采集；反复重启的 Pod 先看 Last State 与 previous 日志，避免只读当前已被覆盖的输出。五层链路任一段不通，上层表现都是"服务不可达"，分层命令确认是避免跨层误判的关键。

退出码语义要和事件原因对照看：137 除 OOMKilled 外也可能是被外部强制终止，143 多为收到 SIGTERM 后正常退出，1 则是应用初始化或运行时报错。不要单凭退出码下结论，结合 describe 的 Reason、Last State 与日志内容判断。调度、镜像、启动、探针、发现五层逐层确认通过再进入下一层，哪一段卡住就停在哪一段深挖，避免把探针问题误判成服务发现故障。

### 本章要点

- 调度层看 Pending 事件：资源不足、节点选择器/亲和性不匹配、污点未容忍、PVC 未绑定
- 镜像层看 ImagePullBackOff/ErrImagePull：镜像名标签错、认证 secret 缺、节点到仓库网络不通
- 启动层读 previous 日志与 Last State：137 多为 OOMKilled，1 为应用初始化失败，143 为收到 SIGTERM
- 就绪探针失败会摘除端点：核对端口路径、初始延迟与监听地址，容器内只听 127.0.0.1 外部不可达
- 服务发现层核对选择器标签、端点列表与端口映射；端点为空回到探针与启动层排查
- 沿调度→镜像→启动→探针→发现逐层确认，每层一条判定命令，避免跨层误判
