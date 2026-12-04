---
title: kubectl 速查
summary: 看状态、查日志、进容器、排 Pending 与崩溃循环、改配置回滚、抓事件与核对上下文，附状态判读与误用五个坑。
group: 容器与 K8s
order: 4
tags: [Kubernetes, kubectl, 排障]
---

### 基础命令

```bash
alias k=kubectl
alias kg='kubectl get'
alias kd='kubectl describe'
alias kl='kubectl logs -f --tail=200'
alias kx='kubectl exec -it'

k get pods -A -o wide                       # 全部命名空间，带节点与 IP
k get pods -o wide --sort-by=.status.startTime
k get deploy,sts,ds -A
k get events -A --sort-by=.lastTimestamp | tail -40
k get nodes -o wide
k top pods --sort-by=memory | head
k top nodes
```

查"为什么没起来"永远先 `describe`：Events 段比容器日志更有信息量，调度失败、镜像拉取、健康检查失败这些原因都会先出现在事件里。日志只反映进程自身输出，事件才反映集群调度与探针行为。

### 常用组合

```bash
# ① Pod Pending：先看调度事件与条件消息
k describe pod pod-x | sed -n '/Events/,$p'
k get pod pod-x -o jsonpath='{.status.conditions[?(@.type=="PodScheduled")].message}'
k get nodes -o wide

# ② CrashLoopBackOff：看上个已死容器的日志与终止原因
k logs pod-x --previous
k get pod pod-x -o jsonpath='{.status.containerStatuses[*].lastState.terminated}'
k get pod pod-x -o jsonpath='{.status.containerStatuses[*].lastState.terminated.reason}'

# ③ 进容器排查：多容器先指定容器，必要时起临时调试容器
k exec -it pod-x -- sh
k exec -it pod-x -c app -- sh
k exec -it pod-x -- curl -sv localhost:8080/healthz
k run tmp --rm -it --image=curlimages/curl --restart=Never -- sh

# ④ 改镜像、扩缩与回滚
k set image deploy/api api=registry/api:1.4.2
k rollout status deploy/api
k rollout history deploy/api
k rollout undo deploy/api --to-revision=3
k scale deploy/api --replicas=6

# ⑤ 服务不通：查 endpoints 与集群内连通性
k get endpoints api -o wide
k port-forward svc/api 8080:80
k get svc api -o jsonpath='{.spec.clusterIP}{"\n"}'
```

### 输出怎么读

`get pods` 的 `STATUS` 是第一判据：`Running` 正常常驻；`Pending` 还没调度上节点；`ContainerCreating` 在拉镜像或建容器；`CrashLoopBackOff` 进程反复退出；`ImagePullBackOff` 拉镜像失败；`Evicted` 被节点驱逐。`RESTARTS` 持续增长说明容器在反复重启，哪怕当前 STATUS 是 Running 也要追历史原因。

退出码配合终止原因一起看：

| 码 | 含义 |
| --- | --- |
| 0 | 正常退出（非预期时说明进程自行结束了） |
| 1 | 应用报错退出 |
| 137 | 被 SIGKILL，常见 OOMKilled |
| 143 | SIGTERM，优雅退出没走完 |
| 126/127 | 命令不可执行 / 找不到命令 |

`describe` 的 Events 段按时间倒序或正序列出调度、拉镜像、探针、挂载等事件；`Reason` 字段如 `FailedScheduling`、`OOMKilling`、`Unhealthy` 直接给方向。jsonpath 取字段比整段 yaml 翻找快，适合脚本化判断。

```bash
k get pod pod-x -o yaml
k get pod pod-x -o jsonpath='{.spec.nodeName}'
k get pod -A -o custom-columns='NS:.metadata.namespace,NAME:.metadata.name,NODE:.spec.nodeName,IP:.status.podIP'
k explain pod.spec.containers.resources --recursive
```

`kubectl explain` 是离线字段字典，写清单前查字段结构比翻文档快；`custom-columns` 能按需挑列输出，避免宽表刷屏。

### 改配置与回滚

```bash
k edit svc/api
k patch deploy/api -p '{"spec":{"template":{"spec":{"containers":[{"name":"api","resources":{"limits":{"memory":"1Gi"}}}]}}}}'
```

`kubectl edit` 改的是集群里的活对象，不会回写到 Git 清单；真正的变更流程是改仓库清单再 `apply`，否则下次发布被覆盖。`rollout history` 看修订版本号，`undo --to-revision` 回到指定版本；回滚前先确认当前 revision，避免回错版本。

### 资源、网络与上下文

```bash
k get all -n ns
k get ingress -A
k config get-contexts
k config use-context prod
k config view --minify
k get ns
k cluster-info
```

误操作最大的来源是 context 用错：在生产集群上执行删除或扩缩。建议把 context 改成醒目名字，或在命令提示符里显示当前 context；切环境前先 `config get-contexts` 确认当前指向。

```bash
k delete pod pod-x --grace-period=0 --force
k delete ns old-ns --timeout=60s
k get pv | grep Released
```

`--force` 只删 API 里的记录，真实进程可能还留在节点上成为孤儿容器；能等优雅终止就等，不要一卡住就 force 删。

### 常用排查补充

```bash
k logs deploy/api --tail=200 -f
k logs pod-x -c init-container          # 多容器指定 init 容器
k cp pod-x:/tmp/dump.txt ./dump.txt      # 从容器拷出文件
k get pvc -A
k describe node node-x | grep -A 20 Conditions
```

多容器 Pod 必须用 `-c` 指定容器，否则日志和 exec 都落到默认第一个容器；init 容器失败会让主容器一直不启动，单独看 init 容器日志能定位依赖初始化问题。Pod 调度不出来时除了看事件，还要核对节点资源压力、污点容忍和 PVC 是否已绑定。

临时排查优先用 `k run --rm -it` 起干净容器，比往业务 Pod 里装 curl、iproute 更干净，用完即删。需要从容器取现场文件用 `k cp`，不要在业务容器里保留调试工具。

### 五个坑

1. **context 用错集群**：删除、扩缩、改镜像前先确认当前 context 和命名空间；生产环境用醒目 context 名或提示符展示，避免在 prod 上跑测试命令。
2. **只看当前日志漏了上一次**：容器重启后日志默认只保留当前实例，`--previous` 才能看已死容器的输出；CrashLoop 排查第一步就该带上这个参数。
3. **`edit` 不落 Git**：直接改集群活对象，下次清单 apply 会被覆盖；变更要改仓库清单再发布，`edit` 只用于临时排障。
4. **把 OOM 当应用报错**：退出码 137 加 `OOMKilled: true` 是内存超限被内核杀，不是代码崩溃；先核对 resources limits 和实际占用，再调代码。
5. **force 删除留下孤儿容器**：`--grace-period=0 --force` 绕过优雅终止，节点上可能残留进程；优先等 Terminating，必须强删后再到节点核对残留。
