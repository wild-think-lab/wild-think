---
title: K8s 排障速查
summary: 按 Pod 起不来、网络不通、服务 502、节点异常、存储挂不上五类现象跳命令，附状态对症表与端点判读。
group: 容器与 K8s
order: 7
tags: [k8s, 排障, kubectl]
---

### 基础命令

```bash
kubectl get pods -A -o wide | grep -v Running      # 先看哪些 Pod 不在跑
kubectl describe pod <pod> -n <ns>                  # Events 是最直接的线索
kubectl logs <pod> -n <ns> --previous               # 崩溃前一个容器的日志
kubectl get events -n <ns> --sort-by=.lastTimestamp | tail -20  # 事件按时间排序
kubectl get endpoints <svc> -n <ns>                 # 服务后端端点是否就绪
kubectl top pod -A --sort-by=memory | head -20      # 内存占用排行（需 metrics-server）
```

排障固定顺序：先 `get` 看状态，再 `describe` 读 Events，然后 `logs`（含 `--previous`）看应用说了什么，最后才进网络、节点、存储分层核查。不要一上来删 Pod，删除会带走退出码与事件。

### 常用组合

```bash
# ① Pod 起不来：状态 → 事件 → 上次日志 → 资源
kubectl get pod <pod> -n <ns>
kubectl describe pod <pod> -n <ns>
kubectl logs <pod> -n <ns> --previous
kubectl describe node <node> | grep -A5 'Allocated resources'

# ② 网络不通：从 Pod 内解析与连通，再看 DNS 与端点
kubectl exec -it <pod> -- sh -c 'getent hosts svc; nc -zv svc 80'
kubectl run -it --rm dns-test --image=busybox --restart=Never -- nslookup kubernetes.default
kubectl get endpoints <svc> -n <ns>

# ③ 访问 502/503：Ingress → Service → 后端逐层看
kubectl describe ingress <ing> -n <ns>
kubectl get endpoints <svc> -n <ns>
kubectl logs -n ingress-nginx deploy/ingress-nginx-controller | tail -30

# ④ 节点异常：状态条件、资源、kubelet 与运行时
kubectl describe node <node> | grep -A8 Conditions
systemctl status kubelet containerd
journalctl -u kubelet -n 100 --no-pager | grep -iE 'error|fail'

# ⑤ 存储挂不上：PVC、PV、存储类逐条核对
kubectl get pvc -A
kubectl describe pvc <pvc> -n <ns>
kubectl get pv; kubectl get sc

# ⑥ 容器里没有 shell：用临时调试容器挂进目标容器
kubectl debug -it <pod> --image=nicolaka/netshoot --target=<container>
```

### 输出怎么读

- `describe pod` 的 Events 从上到下按时间排列，最新事件在末尾；调度失败、拉镜像失败、探针失败、卷挂载失败都会写明原因与对象。
- 端点列表为空：要么 selector 标签没匹配上，要么后端 Pod 没通过就绪探针，或 Pod 正处于 Terminating。
- 容器状态里 `restartCount` 增长说明反复崩溃；`lastState` 给出上次退出码与原因，配合 `--previous` 日志定位。
- 节点 Conditions 看 `Ready`、`DiskPressure`、`MemoryPressure`、`PIDPressure`、`NetworkUnavailable`，异常条件会标出触发阈值。
- PVC 事件里 `Pending` 的原因通常直接写出：存储类不存在、无匹配 PV、供给器未运行或访问模式不匹配。

### Pod 状态对症

| 状态 | 首查方向 |
| --- | --- |
| `ImagePullBackOff` | 镜像名/tag 是否存在，imagePullSecret 是否正确，节点能否拉取 |
| `CrashLoopBackOff` | `--previous` 日志、启动命令、配置与密钥挂载 |
| `Pending` | describe 看资源不足、污点、亲和性、PVC 是否绑定 |
| `CreateContainerConfigError` | ConfigMap/Secret 缺失或 key 名写错 |
| `OOMKilled` | limits.memory 太小，对照容器真实内存用量 |
| `Terminating` 卡住 | finalizer 未释放，必要时 patch 清空 finalizers |

### 网络与入口排查

```bash
kubectl get endpointslice -n <ns> -l kubernetes.io/service-name=<svc>
kubectl get svc <svc> -o yaml | grep -A5 ports
kubectl get pod <pod> -o jsonpath='{.spec.containers[*].ports}'
```

- 502：上游 Pod 拒绝连接，常见于端口错、进程未起、探针过松。
- 503：没有可用 Endpoints。
- 404：路径或 rewrite 配置错，或 host 不匹配。
- 504：上游超时，查 `proxy-read-timeout` 与后端处理速度。

Service 的 `port`、`targetPort` 与容器 `containerPort` 要逐一对齐；targetPort 指错端口时端点可能存在但转发连不上。

临时容器调试时注意：`--target` 挂进目标容器的命名空间，只读文件系统与进程视图跟随目标；用完即删，不要把调试镜像长期留在业务命名空间。事件跨命名空间排查用 `kubectl get events -A --sort-by=.lastTimestamp | tail -30`，避免只盯着单个 ns 漏掉根因事件。

### 节点与存储

```bash
kubectl top node                      # 节点资源占用
df -h; df -i; free -m                 # 磁盘、inode、内存
kubectl get pvc -A; kubectl describe pvc <pvc> -n <ns>
```

| 现象 | 首查 |
| --- | --- |
| 节点 `NotReady` | 磁盘/inode 满、内存耗尽、containerd 挂、时钟漂移 |
| `DiskPressure` | 根分区占用，kubelet 驱逐阈值默认约 10% |
| Pod 被驱逐 | describe 看 `Reason: Evicted` |
| 调度不上 | 污点与容忍，`describe node | grep Taints` |
| PVC `Lost` | 底层存储被删，需重新核对卷与备份 |

### 五个坑

1. **不读事件直接删 Pod**：退出码、崩溃日志与调度原因随旧容器消失；先 describe 读 Events、logs --previous 取证，确认根因再处置。
2. **只看 Service 有 IP 不看端点**：ClusterIP 存在但后端无端点时请求照样打不通；排网络先查 endpoints 与 readiness。
3. **把 137 一律当应用崩溃**：OOM 回收与普通异常退出要区分，先核对 limits 与内存峰值，再回应用查泄漏。
4. **坏节点不隔离继续落新 Pod**：NotReady 节点应先 cordon 并排空，再登主机查运行时、网络与磁盘，修好后恢复接纳。
5. **存储挂不上只看 PVC**：Pending 要顺着存储类、供给器、PV 与后端存储逐层查；RWO 卷多节点挂载冲突也会让 Pod 卡 Pending。
