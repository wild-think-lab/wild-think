---
title: 第 20 章 · 集群排障案例集：十个高频故障
module: 进阶篇
summary: 按十个不重复故障维度，逐案走现象、查什么、根因与修法，建立可复用的排障路径。
minutes: 50
---

## 一、先弄懂它是什么

这套案例像急诊分诊：病人不会先报病名，而是先按科室归类——资源、镜像、服务发现、存储、节点、DNS、路由、扩缩、证书，每个科室有自己的检查路径。先判断眼前现象属于哪个维度，再走该维度的查法，比从头到尾乱翻日志快得多。

一句话定义：本章把十个高频故障按互不重复的维度整理成案例，每案写清现象、第一条该敲的命令、根因类别与修法，遇到时按关键词对号入座。边界：第 6 章的五步法与 Events 读法不再重复，本章聚焦各维度独有的判别特征和处置动作；应用代码级问题仍要回到开发环境调试。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| OOMKilled | 容器内存超过 limits 被内核杀死，退出原因记在 lastState 里 |
| Evicted | 节点出现内存、磁盘或 PID 压力时，Pod 被主动驱逐 |
| CrashLoopBackOff | 容器启动即退出、被反复重启的退避状态 |
| ImagePullBackOff | 反复拉取镜像失败后的退避状态，含义是镜像拉不到 |
| Endpoints | Service 选中的后端 Pod 列表，为空说明没有可转发的就绪实例 |
| PVC Pending | 持久卷申领还没绑定到任何可用 PV 的状态 |
| NotReady | 节点未通过就绪检查，新 Pod 不会再被调度上去 |
| Ingress | 集群入口规则，按 host 与 path 把外部流量转到后端 Service |
| HPA | 水平 Pod 自动扩缩器，按指标增减工作负载副本数 |
| 证书过期 | apiserver、kubelet 等组件证书到期，握手报 x509 错误 |

## 二、动手：十个案例逐个定位与处置

**Step 1｜案例一：OOMKilled 或被 Evicted（资源维度）**

为什么：内存超限和节点压力都会让 Pod 消失，但判别字段不同，先看终止原因再看节点压力。

```bash
kubectl get pod <pod> -o jsonpath='{.status.containerStatuses[0].lastState.terminated.reason}{"\n"}'
# 预期：打印 OOMKilled；为空则看 Pod 是否被 Evicted
kubectl top pod <pod>
# 预期：当前内存与 CPU 用量；对照 limits.memory 判断是否逼近上限
kubectl describe node <节点> | grep -A5 Conditions
# 预期：看到 MemoryPressure、DiskPressure 等压力条件
```

根因：limits.memory 偏小或进程内存泄漏；节点资源不足触发驱逐。修法：先调大 limits 并排查泄漏点，再核对节点容量与 requests 设定；被驱逐的 Pod 重新调度前先解除节点压力。

**Step 2｜案例二：CrashLoopBackOff（启动崩溃维度）**

为什么：崩溃原因留在上一次进程里，当前日志常常是空的，必须取上次日志。

```bash
kubectl logs <pod> --previous --tail=50
# 预期：上一次退出前的日志；找启动失败的第一行错误而非末尾堆栈
```

根因：启动命令或参数错误、缺环境变量、依赖未就绪、配置文件读不到、探针过激误杀。修法：按首行错误补齐配置或依赖；init 容器先单独跑通；探针失败阈值放宽后再观察。偏差排查：`--previous` 也为空，说明进程没来得及输出就被杀，回 describe 看 Events 与退出码。

**Step 3｜案例三：ImagePullBackOff（镜像拉取维度）**

为什么：拉取失败分凭据、标签、网络三类，报错字样直接对应类别，不必瞎猜。

```bash
kubectl describe pod <pod> | grep -A3 "Failed to pull"
# 预期：看到 unauthorized、not found 或 timeout 等字样
```

根因：`unauthorized` 是缺 imagePullSecret；`not found` 是镜像名或 tag 不存在；`timeout` 是仓库网络不通。修法：为私有仓库补拉取凭据，核对不可变版本 tag，排查到 registry.example.com 的网络连通性。

**Step 4｜案例四：Service 没有 Endpoints（服务发现维度）**

为什么：Service 配好却无流量，先看后端列表是否为空，再判断是标签没选中还是实例没就绪。

```bash
kubectl get endpoints <svc>
# 预期：ENDPOINTS 列为空，说明没有可转发的就绪 Pod
kubectl get pods --show-labels
# 预期：核对 Pod 标签是否与 Service selector 一致
```

根因：selector 与 Pod 标签不匹配；Pod 未通过 readiness 探针被移出 Endpoints。修法：对齐标签键值，修好就绪探针；注意未就绪的实例不会进入 Endpoints。

**Step 5｜案例五：PVC Pending（存储维度）**

为什么：卷没绑定通常卡在供给环节，describe 的事件段会写明缺哪一类资源。

```bash
kubectl describe pvc <pvc>
# 预期：Events 报找不到可用 PV、StorageClass 不存在或容量不足
```

根因：无匹配 PV、StorageClass 未配置或动态供给失败、访问模式不匹配、存储配额不足。修法：核对 StorageClass 名称、PV 容量与 accessModes，确认存储插件在正常供给。

**Step 6｜案例六：节点 NotReady（节点维度）**

为什么：节点问题影响其上所有 Pod，先看 Conditions 判定是运行时、磁盘还是时间问题。

```bash
kubectl describe node <节点> | grep -A8 Conditions
# 预期：看到 KubeletNotReady、PLEG is not healthy 或磁盘压力等条件
```

根因：kubelet 或容器运行时无响应、磁盘写满、PLEG 不健康、节点时钟漂移。修法：登节点查看 kubelet 状态与日志，清理磁盘空间，校准系统时间后再让节点恢复。偏差排查：单节点 NotReady 先看本机系统服务，多节点同时异常再怀疑控制面或网络。

**Step 7｜案例七：DNS 解析失败（域名解析维度）**

为什么：集群内服务名解析走 CoreDNS，先确认容器解析配置，再判断是 DNS 服务、策略还是插件问题。

```bash
kubectl exec -it <pod> -- cat /etc/resolv.conf
# 预期：看到 nameserver 指向集群 DNS 地址与 search 域
kubectl exec -it <pod> -- nslookup kubernetes.default
# 预期：能解析出集群服务地址；超时或 NXDOMAIN 再往下查
```

根因：CoreDNS Pod 异常、NetworkPolicy 拦截了 53 端口、CNI 插件异常、ndots 导致大量无效查询。修法：查 kube-system 中 CoreDNS 状态与日志，放通 DNS 端口策略，核对网络插件。

**Step 8｜案例八：Ingress 返回 404（入口路由维度）**

为什么：404 说明请求到了入口但没匹配到规则，和后端不可用的 502 不是一类问题。

```bash
kubectl describe ingress <ingress>
# 预期：列出 host、path、后端 Service 与 IngressClass
kubectl get endpoints <后端 svc>
# 预期：确认后端有就绪实例；无 Endpoints 会表现为 502 而非 404
```

根因：host 或 path 与规则不匹配、后端 Service 无 Endpoints、IngressClass 选错、rewrite 路径改写错误。修法：核对请求域名、路径与规则逐项对齐，确认后端实例就绪，检查路径改写注解。

**Step 9｜案例九：HPA 不扩容（扩缩维度）**

为什么：自动扩缩有三个前提，缺一个指标就取不到，副本数纹丝不动。

```bash
kubectl get hpa
# 预期：看到 REFERENCE、当前副本、目标指标与副本上下限
kubectl describe hpa <hpa>
# 预期：事件段指出指标缺失、取不到 metrics 或已达 max 上限
kubectl top pod
# 预期：需要 metrics-server 提供指标；无输出说明指标链路未通
```

根因：未部署 metrics-server、工作负载没设 requests、指标口径取不到、已达 maxReplicas 上限。修法：补齐指标链路与 requests，核对指标类型与扩缩上限。偏差排查：指标正常但不扩容，核对 HPA 的 min/max 边界与目标阈值。

**Step 10｜案例十：证书过期（安全证书维度）**

为什么：证书过期表现为握手失败，先确认到期状态，再轮换；节点时间不准会让新证书也校验失败。

```bash
kubeadm certs check-expiration
# 预期：列出各证书有效期；EXPIRED 即已过期
```

根因：apiserver、kubelet 等组件证书到期且无人监控轮换。修法：用 `kubeadm certs renew all` 轮换证书，再重启对应静态 Pod；操作前先校准节点时钟，避免新证书因时间偏差被判无效。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 退出码 137 或 reason 为 OOMKilled | 内存超限被内核杀死，或伴随节点压力驱逐 | lastState.terminated.reason 与 `kubectl top pod` 用量 |
| 404 与 502 分不清 | 404 是规则未匹配，502 是后端无就绪实例 | describe Ingress 规则与 `kubectl get endpoints` |
| Endpoints 为空 | 标签没选中后端，或后端 Pod 未就绪 | Service selector 与 Pod 标签、readiness 状态 |
| PVC 一直 Pending | 缺可用 PV、SC 异常或访问模式不匹配 | describe PVC 的 Events 段 |
| HPA 指标列 Unknown | metrics-server 未就绪或负载没设 requests | `kubectl top pod` 是否有输出，回查 requests |
| 报 x509 certificate has expired | 组件证书到期 | `kubeadm certs check-expiration` 与节点时钟 |
| 服务名解析超时但 Pod 互通正常 | DNS 链路问题，而非 CNI 全断 | 容器内 resolv.conf 与 CoreDNS Pod 状态 |

## 四、五个坑

1. **CrashLoop 只看当前日志**：重启后的新进程还没输出，当前日志往往是空的；崩溃原因留在上一次进程里。不带上 `--previous` 就盯着空日志猜启动命令，方向必然跑偏。
2. **把 OOMKilled 当成程序自己退出**：137 通常是被内核 SIGKILL 杀掉，根因是内存超限或泄漏；只重启不调 limits、不查泄漏，下次还会被杀。先看终止原因与实际内存曲线，再决定调参还是修代码。
3. **Ingress 404 就去改应用代码**：404 是入口规则没匹配上，请求可能根本没到后端；代码没接到请求前先核对 host、path、IngressClass 与后端 Endpoints，不要急着改业务。
4. **HPA 不扩容只归咎算法保守**：扩缩前提缺 metrics-server 或 requests 时，指标取不到，副本数不会变。先验证指标链路通不通、工作负载有没有 requests，再讨论阈值是否合理。
5. **证书过期后盲目重启组件**：节点时钟漂移会让刚轮换的新证书继续被判无效，重启解决不了时间问题。轮换前先校准系统时间，确认证书有效期，再重启对应静态 Pod。

## 五、检查清单

```text
[ ] 能按资源、崩溃、镜像、发现、存储、节点、DNS、路由、扩缩、证书十个维度归类现象
[ ] 会读 lastState 终止原因，区分 OOMKilled、Evicted 与普通退出
[ ] CrashLoop 排障记得带 logs --previous，先找上次崩溃首行错误
[ ] 会用 Endpoints 与标签核对 Service 后端是否选中就绪实例
[ ] 能从 PVC describe Events 读出缺 PV、缺 SC 还是访问模式不匹配
[ ] 会区分 Ingress 404（规则未匹配）与 502（后端无实例）
[ ] 能核对 HPA 三个前提：metrics-server、requests、指标口径与上限
[ ] 有自己的案例记录习惯，排障后回填现象、根因与修法
```
