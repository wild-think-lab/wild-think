---
title: 第 8 章 · 上生产的最后一公里：资源、探针、HPA 与发布（手把手验收）
module: 熟练篇
summary: 把 requests/limits、三种探针、HPA、PDB、滚动与金丝雀配置逐项做出来，并用六条命令验收"这套配置真的生效"。
minutes: 85
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **集群**：有一个能用的集群（本地 kind / minikube，或云上托管 K8s），`kubectl get nodes` 能看到 `Ready`
- **kubectl**：已配置好 context，`kubectl config current-context` 有输出
- **前置章节**：[第 1 章](/wild-think/learn/kubernetes/01-what-is-kubernetes/) 已用 kind 起过集群

**还没有集群？** 两种方式：

- **本机（推荐练习）**：装 Docker 后 `kind create cluster --name lab`，5 分钟起一个。
- **云上**：用云厂商托管 K8s，把 kubeconfig 放到 `~/.kube/config`。

> 本章命令在 kind 单节点集群上验证；多节点集群的差异会在小节里注明。

## 一、先弄懂：requests 与 limits 不是一回事

| 参数 | 作用 | 设错的后果 |
| --- | --- | --- |
| `requests` | 调度依据：告诉调度器"至少给我这么多" | 设太小 → 节点超卖，被压死 |
| `limits.cpu` | CPU 上限，超了被**限流（throttle）** | 设太小 → 延迟飙升但不会杀 |
| `limits.memory` | 内存上限，超了被**OOMKilled** | 设太小 → 反复重启 |

**关键差异**：CPU 是可压缩资源（超了变慢），内存不可压缩（超了被杀）。

**怎么定值**：requests 取实测 P95，limits 留 1.5–2 倍；**requests 与 limits 差太大**会让节点看起来"有空"实则挤爆。

## 二、先弄懂：三种探针

| 探针 | 问题 | 失败后果 |
| --- | --- | --- |
| `startupProbe` | 启动完了吗 | 失败继续等，成功后才启用另两个 |
| `readinessProbe` | 能接流量吗 | 从 Service Endpoints 摘除，**不重启** |
| `livenessProbe` | 还活着吗 | **重启容器** |

**最常见的错**：把耗时启动的应用只配 liveness，`initialDelaySeconds` 不够 → 启动中被判死 → 无限重启。**有慢启动就用 startupProbe**。

## 三、动手 A：配一套完整资源与探针

```yaml
containers:
  - name: web
    image: nginx:1.27-alpine
    ports: [{ containerPort: 80 }]
    resources:
      requests: { cpu: "100m", memory: "128Mi" }
      limits:   { cpu: "500m", memory: "256Mi" }
    startupProbe:
      httpGet: { path: /, port: 80 }
      failureThreshold: 30
      periodSeconds: 2
    readinessProbe:
      httpGet: { path: /, port: 80 }
      periodSeconds: 5
    livenessProbe:
      httpGet: { path: /, port: 80 }
      periodSeconds: 10
      failureThreshold: 3
```

```bash
kubectl apply -f deploy-prod.yaml
kubectl rollout status deploy/web
kubectl get pod -l app=web
# 预期：READY 1/1，Running
kubectl describe pod -l app=web | grep -A3 -E 'Limits|Requests'
```

## 四、动手 B：HPA 自动扩缩

**前提**：集群必须有 metrics-server，否则 HPA 一直 `unknown`。

```bash
kubectl top pod
# 预期：有 CPU/MEM 数值；若报 "Metrics API not available"，先装 metrics-server
kubectl autoscale deploy web --cpu-percent=60 --min=2 --max=6
kubectl get hpa
# 预期：TARGETS 显示 当前/阈值，MINPODS 2 MAXPODS 6
```

压测看它扩：

```bash
kubectl run load --rm -it --image=busybox:1.36 --restart=Never -- \
  sh -c 'while true; do wget -q -O- http://web/ >/dev/null; done'
# 另开终端
kubectl get hpa -w
# 预期：TARGETS 上升，REPLICAS 逐步增加（默认 15s 采样、有冷却窗口）
```

**HPA 不生效的四个原因**：没装 metrics-server、容器没写 `requests.cpu`（HPA 按 requests 的百分比算）、达到 max、刚缩容还在冷却期。

## 五、动手 C：PDB 保证"自愿中断"不炸

```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: web-pdb
spec:
  minAvailable: 2
  selector:
    matchLabels: { app: web }
```

```bash
kubectl apply -f pdb.yaml
kubectl get pdb
# 预期：ALLOWED DISRUPTIONS 显示当前允许驱逐的数量
```

**PDB 只管自愿中断**（`kubectl drain`、节点维护），不管崩溃、OOM、节点宕机。

## 六、动手 D：滚动更新与金丝雀

### 滚动参数

```yaml
strategy:
  type: RollingUpdate
  rollingUpdate:
    maxSurge: 1          # 最多超出期望副本几个
    maxUnavailable: 0    # 更新期间不允许少
```

`maxUnavailable: 0` 保证容量不降，代价是需要额外一个 Pod 的空间。

```bash
kubectl set image deploy/web web=nginx:1.28-alpine
kubectl rollout status deploy/web
kubectl rollout undo deploy/web   # 出问题立刻回
```

### 金丝雀（用两个 Deployment + 共享 Service）

```bash
kubectl create deploy web-canary --image=nginx:1.28-alpine --replicas=1
kubectl label deploy web-canary app=web --overwrite
kubectl patch deploy web-canary -p '{"spec":{"template":{"metadata":{"labels":{"app":"web"}}}}}'
kubectl get endpoints web-svc
# 预期：endpoints 里既有稳定版也有金丝雀的 Pod IP（比例≈副本比）
```

观察指标无异常后，再把稳定版整体升级；有异常直接 `kubectl delete deploy web-canary`。

## 七、动手 E：六条验收命令

```bash
# 1 副本就绪
kubectl get deploy web
# 2 探针与资源确实写进 Pod
kubectl get pod -l app=web -o jsonpath='{.items[0].spec.containers[0].resources}'; echo
# 3 HPA 有指标
kubectl get hpa
# 4 PDB 允许中断数
kubectl get pdb
# 5 滚动历史
kubectl rollout history deploy/web
# 6 实际用量 vs 限额
kubectl top pod -l app=web
```

六条都正常，才算"能上生产"。

## 八、判据表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| Pod 反复重启，日志无错 | liveness 太早 | 加 startupProbe 或调延迟 |
| READY 0/1 但 Running | readiness 路径/端口错 | `describe` 看探针报错 |
| HPA `TARGETS <unknown>` | 无 metrics-server 或缺 requests | 装 metrics-server、补 requests |
| HPA 不扩 | 已达 max 或冷却中 | 看 `describe hpa` 的 Events |
| `drain` 卡住 | PDB 不允许再驱逐 | 调 minAvailable 或先扩容 |
| 更新期间 502 | maxUnavailable 太大/无 readiness | 设 0 + readiness |
| CPU 高但没被杀 | CPU 是限流不是杀 | 看 `container_cpu_cfs_throttled` |

## 九、五个坑

1. **只写 limits 不写 requests**
   现象：调度按 0 算，节点超卖。
   怎么避免：两者都写，requests 是调度依据。

2. **liveness 探针指向依赖（如数据库）**
   现象：数据库抖动 → 全部 Pod 重启 → 雪崩。
   怎么避免：liveness 只探自己进程，依赖用 readiness。

3. **HPA 与固定 replicas 打架**
   现象：GitOps 一直把副本改回去。
   怎么避免：用 HPA 时不要在清单里写死 replicas。

4. **PDB 设 `minAvailable` 等于副本数**
   现象：节点永远无法维护。
   怎么避免：留至少 1 个可中断余量。

5. **金丝雀与稳定版共用同一 label 但没算容量**
   现象：流量比例失控。
   怎么避免：按副本数控制比例，或用 Istio/网关做权重。

## 十、本章要点与练习

**要点**

- requests 决定调度，limits 决定上限；CPU 限流、内存 OOM。
- 三种探针分工：startup 保启动、readiness 管流量、liveness 管重启。
- HPA 依赖 metrics-server 与 requests。
- PDB 只管自愿中断。
- 滚动用 `maxUnavailable: 0` + readiness 保不中断。

**练习**

1. 给一个服务配三探针与资源，故意把 readiness 路径写错，观察 READY 0/1 与 Endpoints 变化。
2. 装 metrics-server，配 HPA 2–6，压测观察扩容曲线并记录耗时。
3. 配 PDB `minAvailable: 2`（副本 3），执行 `kubectl drain` 看行为。
4. 用两个 Deployment 做一次金丝雀，验证 Endpoints 比例。
