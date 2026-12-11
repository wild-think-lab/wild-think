---
title: 第 14 章 · 调度与资源治理：让 Pod 落在该在的节点（手把手）
module: 熟练篇
summary: 从"Pod 一直 Pending"讲起，弄懂 requests/limits 与调度器的关系，再用 nodeSelector、亲和反亲和、污点容忍把 Pod 放到该去的地方，最后配上 HPA 与装箱率视角。
minutes: 120
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| 集群 | **≥ 2 个可调度节点** | 单节点看不出亲和效果 |
| metrics-server | 已装（HPA 需要） | 后面单独装 |
| kubectl | 可用 | `kubectl top nodes` 能用更好 |
| 权限 | cluster-admin | 要给节点打标签/污点 |

```bash
kubectl get nodes -o wide
# 预期：至少 2 个 Ready 节点

kubectl describe node <任一节点> | grep -A6 "Allocatable"
# 预期：能看到 cpu / memory / pods 的可用量
```

**只有一个节点**：`kind` 起 3 节点集群（`kind create cluster --config kind-3.yaml`），或用第 11 章 kubeadm 加一台 worker。

## 一、先弄懂：调度器在看什么

调度分两步：**过滤（能不能放）→ 打分（放哪更好）**。

```
Pending
  │ 1. 资源够吗（requests ≤ Allocatable - 已分配）
  │ 2. 标签/亲和满足吗
  │ 3. 污点能容忍吗
  ▼
过滤后剩下的节点 → 打分 → 选最高分 → 绑定
```

### requests 与 limits 是两件不同的事

| 字段 | 谁在用 | 作用 |
| --- | --- | --- |
| `requests.cpu/memory` | **调度器** | 决定 Pod 能不能落到这个节点 |
| `limits.cpu` | kubelet/cgroup | 超了被 **throttle**（限流，不杀） |
| `limits.memory` | kubelet/cgroup | 超了被 **OOMKilled**（杀进程） |

**最关键的一句**：调度器只按 `requests` 算，不看实际用量。所以 `requests` 写太小会导致节点超卖、实际跑起来互相挤；写太大则明明有空闲也调度不进去。

### QoS 三类

| QoS | 条件 | 被驱逐优先级 |
| --- | --- | --- |
| Guaranteed | 所有容器 requests == limits | 最低（最后被杀） |
| Burstable | 有 requests 但不等 limits | 中 |
| BestEffort | 完全没写 requests/limits | 最高（最先被杀） |

生产核心服务用 Guaranteed，批处理可以 BestEffort。

### Pending 的六大原因（先记住这张表）

| 原因 | `describe pod` 里的 Events |
| --- | --- |
| 资源不足 | `Insufficient cpu` / `Insufficient memory` |
| 节点选择器无匹配 | `node(s) didn't match Pod's node affinity/selector` |
| 污点不容忍 | `node(s) had untolerated taint` |
| 反亲和冲突 | `node(s) didn't match pod anti-affinity rules` |
| 端口占用（hostPort） | `node(s) didn't have free ports` |
| 卷无法挂载 | `node(s) had volume node affinity conflict` |

## 二、动手 A：亲眼看到 requests 怎么影响调度

### 第 1 步：看节点可分配量

```bash
kubectl get nodes
kubectl describe node $(kubectl get nodes -o jsonpath='{.items[0].metadata.name}') \
  | sed -n '/Allocatable/,/System Info/p'
# 预期：cpu: 例如 4，memory: 例如 8Gi
```

### 第 2 步：写一个明确 requests 的 Pod

```bash
cat > big-pod.yaml <<'EOF'
apiVersion: v1
kind: Pod
metadata:
  name: big
spec:
  containers:
    - name: app
      image: nginx:1.27-alpine
      resources:
        requests:
          cpu: "3"
          memory: "6Gi"
        limits:
          cpu: "3"
          memory: "6Gi"
EOF

kubectl apply -f big-pod.yaml
kubectl get pod big
# 预期：Pending（大多数测试集群单节点不够 3C6G）
```

```bash
kubectl describe pod big | sed -n '/Events/,$p'
# 预期：0/2 nodes are available: 2 Insufficient cpu, 2 Insufficient memory
```

**这条 Events 就是调度的全部真相**：不是"没资源"，而是"没有节点能同时满足 cpu 和 memory 的 requests"。

### 第 3 步：调小 requests 立刻调度成功

```bash
kubectl delete pod big --force --grace-period=0
sed -i 's/cpu: "3"/cpu: "100m"/; s/memory: "6Gi"/memory: "128Mi"/g' big-pod.yaml
kubectl apply -f big-pod.yaml
kubectl get pod big -o wide
# 预期：Running，NODE 列有节点名

kubectl delete pod big
```

### 第 4 步：验证 limits 超限的两种死法

**内存超限 → OOMKilled：**

```bash
cat > oom.yaml <<'EOF'
apiVersion: v1
kind: Pod
metadata:
  name: oom
spec:
  containers:
    - name: hog
      image: polinux/stress
      command: ["stress"]
      args: ["--vm", "1", "--vm-bytes", "200M", "--vm-hang", "1"]
      resources:
        limits:
          memory: "64Mi"
EOF

kubectl apply -f oom.yaml
sleep 30
kubectl get pod oom
# 预期：OOMKilled / CrashLoopBackOff
kubectl describe pod oom | grep -i -A2 "Last State"
# 预期：Reason: OOMKilled
```

**CPU 超限 → 被限流（不杀）：**

```bash
kubectl run cpu-hog --image=busybox --restart=Never -- \
  sh -c 'while true; do :; done' --overrides='
{"spec":{"containers":[{"name":"cpu-hog","image":"busybox","command":["sh","-c","while true; do :; done"],
"resources":{"limits":{"cpu":"100m"}}}]}}'
sleep 20
kubectl top pod cpu-hog 2>/dev/null
# 预期：CPU 大约 100m，不会更高（被 throttle）
kubectl delete pod cpu-hog --force --grace-period=0
```

**记忆点**：CPU 是"压缩型资源"（限流），内存是"不可压缩型"（杀）。

## 三、动手 B：把 Pod 放到指定节点

### 第 1 步：给节点打标签

```bash
NODES=($(kubectl get nodes -o jsonpath='{.items[*].metadata.name}'))
kubectl label node ${NODES[0]} disk=ssd tier=frontend
kubectl label node ${NODES[1]} disk=hdd tier=backend
kubectl get nodes -L disk,tier
# 预期：两列标签都出现
```

### 第 2 步：nodeSelector（最简单）

```bash
cat > ssd-pod.yaml <<'EOF'
apiVersion: v1
kind: Pod
metadata:
  name: on-ssd
spec:
  nodeSelector:
    disk: ssd
  containers:
    - name: app
      image: nginx:1.27-alpine
EOF

kubectl apply -f ssd-pod.yaml
kubectl get pod on-ssd -o wide
# 预期：NODE 是打了 disk=ssd 的那台
```

**改标签后 Pod 不会自动迁移**：nodeSelector 只在调度时判断一次。

### 第 3 步：nodeAffinity（更灵活，支持运算符）

```bash
cat > affinity-pod.yaml <<'EOF'
apiVersion: v1
kind: Pod
metadata:
  name: affinity
spec:
  affinity:
    nodeAffinity:
      requiredDuringSchedulingIgnoredDuringExecution:
        nodeSelectorTerms:
          - matchExpressions:
              - key: tier
                operator: In
                values: ["frontend", "backend"]
      preferredDuringSchedulingIgnoredDuringExecution:
        - weight: 80
          preference:
            matchExpressions:
              - key: disk
                operator: In
                values: ["ssd"]
  containers:
    - name: app
      image: nginx:1.27-alpine
EOF

kubectl apply -f affinity-pod.yaml
kubectl get pod affinity -o wide
# 预期：优先落在同时满足 tier 与 disk=ssd 的节点
```

| 类型 | 不满足时 |
| --- | --- |
| `requiredDuring...` | 不调度（Pending） |
| `preferredDuring...` | 仍调度，只是打分低 |

### 第 4 步：podAntiAffinity 做高可用打散

```bash
cat > spread.yaml <<'EOF'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web-spread
spec:
  replicas: 4
  selector:
    matchLabels: {app: web-spread}
  template:
    metadata:
      labels: {app: web-spread}
    spec:
      affinity:
        podAntiAffinity:
          preferredDuringSchedulingIgnoredDuringExecution:
            - weight: 100
              podAffinityTerm:
                labelSelector:
                  matchLabels: {app: web-spread}
                topologyKey: kubernetes.io/hostname
      containers:
        - name: app
          image: nginx:1.27-alpine
          resources:
            requests: {cpu: "50m", memory: "64Mi"}
EOF

kubectl apply -f spread.yaml
sleep 10
kubectl get pod -l app=web-spread -o wide
# 预期：4 个 Pod 尽量分散在不同节点
```

**把 `preferred` 改成 `required`**：节点数少于副本数时会出现 Pending，这是"强制打散"的代价。

### 第 5 步：污点与容忍（节点主动拒绝）

```bash
# 给一台节点打污点：只接受能容忍的 Pod
kubectl taint node ${NODES[1]} dedicated=backend:NoSchedule
kubectl describe node ${NODES[1]} | grep -A2 Taints
# 预期：dedicated=backend:NoSchedule
```

```bash
# 普通 Pod 不会再落到这台
kubectl run plain --image=nginx:1.27-alpine
kubectl get pod plain -o wide
# 预期：落在没有污点的那台
kubectl delete pod plain
```

```bash
cat > tolerating.yaml <<'EOF'
apiVersion: v1
kind: Pod
metadata:
  name: backend-only
spec:
  tolerations:
    - key: dedicated
      operator: Equal
      value: backend
      effect: NoSchedule
  nodeSelector:
    tier: backend
  containers:
    - name: app
      image: nginx:1.27-alpine
EOF

kubectl apply -f tolerating.yaml
kubectl get pod backend-only -o wide
# 预期：落在打了污点的那台
```

**容忍 ≠ 指定**：tolerations 只是"允许"，要真落上去还得配 nodeSelector/affinity。

| effect | 含义 |
| --- | --- |
| `NoSchedule` | 新 Pod 不调度，已有的不动 |
| `PreferNoSchedule` | 尽量不调度 |
| `NoExecute` | 新 Pod 不调度，已有 Pod 被驱逐 |

**取消污点**：`kubectl taint node <name> dedicated=backend:NoSchedule-`

## 四、动手 C：HPA 与装箱率

### 第 1 步：装 metrics-server

```bash
kubectl apply -f https://github.com/kubernetes-sigs/metrics-server/releases/latest/download/components.yaml
# kind/自签证书集群需要加 --kubelet-insecure-tls
kubectl -n kube-system patch deploy metrics-server --type=json \
  -p='[{"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--kubelet-insecure-tls"}]'

kubectl -n kube-system rollout status deploy/metrics-server --timeout=120s
kubectl top nodes
# 预期：打印 CPU/MEM 用量
```

**`error: Metrics API not available`**：metrics-server Pod 没 Running，或证书校验失败（加 `--kubelet-insecure-tls`）。

### 第 2 步：给 Deployment 加 requests 并配 HPA

```bash
cat > hpa-demo.yaml <<'EOF'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: php-apache
spec:
  replicas: 1
  selector:
    matchLabels: {run: php-apache}
  template:
    metadata:
      labels: {run: php-apache}
    spec:
      containers:
        - name: php-apache
          image: registry.k8s.io/hpa-example
          ports: [{containerPort: 80}]
          resources:
            requests: {cpu: "200m"}
            limits: {cpu: "500m"}
---
apiVersion: v1
kind: Service
metadata:
  name: php-apache
spec:
  selector: {run: php-apache}
  ports: [{port: 80}]
EOF

kubectl apply -f hpa-demo.yaml
kubectl autoscale deployment php-apache --cpu-percent=50 --min=1 --max=6
kubectl get hpa
# 预期：TARGETS 显示 <unknown>/50% 一会儿后变成具体百分比
```

### 第 3 步：压一下看扩容

```bash
kubectl run load --rm -it --image=busybox --restart=Never -- \
  sh -c "while true; do wget -q -O- http://php-apache; done"
# 另开终端
kubectl get hpa -w
# 预期：TARGETS 超过 50%，REPLICAS 从 1 涨到 2、4…
```

**HPA 不动**：Deployment 没写 `requests.cpu`（HPA 算不出百分比），或 metrics-server 没数据。

### 第 4 步：看装箱率

```bash
kubectl describe node ${NODES[0]} | sed -n '/Allocated resources/,/Events/p'
# 预期：CPU Requests 与 Memory Requests 的百分比
```

| 装箱率 | 含义 | 建议 |
| --- | --- | --- |
| < 40% | 浪费严重 | 合并节点或调大 requests |
| 60%–80% | 健康 | 保持 |
| > 90% | 随时 Pending | 扩容或降 requests |

**Requests 是"预订"，不是"实际用"**：装箱率按 requests 算，与 `kubectl top` 的实际用量是两个数，两个都要看。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Pending + `Insufficient cpu` | requests 超过节点剩余 | `describe node` 的 Allocated |
| Pending + `didn't match node selector` | 标签写错或没打 | `get nodes --show-labels` |
| Pending + `untolerated taint` | 节点有污点 | `describe node` Taints |
| 两个副本在同一节点 | 只用了 `preferred` 反亲和 | 改 `required` 或加 topologySpread |
| Pod 被反复杀 | 内存 limit 太小 | `Last State: OOMKilled` |
| CPU 打不满 | 被 limit throttle | `kubectl top` 与 limit 对比 |
| HPA 一直 unknown | 没 requests 或没 metrics | `kubectl top pods` |
| 节点 NotReady 后 Pod 不动 | 没有驱逐容忍时间 | 看 taint `node.kubernetes.io/unreachable` |

## 六、五个坑

1. **不写 requests**
   现象：节点超卖，一堆 Pod 挤在一起互相抢 CPU。
   怎么避免：所有生产工作负载都写 requests，核心服务用 Guaranteed。

2. **requests 拍脑袋写很大**
   现象：节点明明空闲却 Pending。
   怎么避免：按实测 P95 用量 × 1.2 定 requests，定期复核。

3. **把 tolerations 当成 nodeSelector**
   现象：以为加了容忍就会落到那台节点。
   怎么避免：容忍只解除限制，落点还要靠 nodeSelector/affinity。

4. **反亲和全用 required**
   现象：副本数 > 节点数时永远 Pending。
   怎么避免：用 `preferred`，或 `topologySpreadConstraints` 配 `whenUnsatisfiable: ScheduleAnyway`。

5. **HPA 配了但没 requests**
   现象：`TARGETS` 一直 `<unknown>`。
   怎么避免：HPA 依赖 requests.cpu 算百分比，先写 requests。

## 七、本章要点与练习

**要点**

- 调度只看 `requests`，`limits` 管运行时限流/杀进程；
- CPU 超限被 throttle，内存超限被 OOMKilled；
- nodeSelector 最简单，nodeAffinity 支持运算符与软硬约束；
- 污点由节点主动拒绝，容忍只是解除限制，不指定落点；
- 打散优先用 `preferred` 或 topologySpread，`required` 易 Pending；
- HPA 的前提是 requests + metrics-server。

**练习**

1. 造一个 requests 超大的 Pod，从 Events 读出 Insufficient，再调小跑起来。
2. 给两个节点打不同标签，用 nodeAffinity 让 Pod 优先落在 SSD 节点。
3. 4 副本用 `required` 反亲和放到 2 节点集群，观察 Pending 并解释。
4. 给节点打 `NoExecute` 污点，观察已有 Pod 被驱逐的时间。
5. 配 HPA 从 1 扩到 6，记录触发到就绪的总耗时。
