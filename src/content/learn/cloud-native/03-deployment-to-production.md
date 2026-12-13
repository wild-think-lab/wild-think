---
title: 从 Deployment 到能上生产：资源、探针、PDB 与滚动（手把手）
module: 入门篇
summary: 从"上线当天 Pod 被驱逐、流量打到还没启动完的容器、扩容时把服务打挂"讲起，先讲清 requests/limits 与 QoS 的关系、三类探针各自管什么，再动手把这些配置逐项补齐，并用一次真实滚动更新验证"零中断"。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：本章只要求有一个能用的单节点集群，k3s（免 Docker）与 kind 都可以。

| 系统 | kind（需 Docker） | k3s（免 Docker） |
| --- | --- | --- |
| Rocky 9 / Alma 9 | `kind create cluster --name lab` | `curl -sfL https://get.k3s.io \| sh -` |
| Rocky 8 / Alma 8 | 同上 | 同上 |
| CentOS 7 | Docker CE 装不上 → 用 k3s | 推荐 |
| Ubuntu / Debian | `kind create cluster --name lab` | 同上 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 单节点集群 | 见上一章 |
| metrics-server（可选） | 看资源用量 |

```bash
kubectl get nodes
kubectl version --short 2>/dev/null || kubectl version
mkdir -p ~/cn-lab/prod && cd ~/cn-lab/prod
# 预期：节点 Ready，kubectl 可用
```

### 装法与发行版差异（kubectl / helm / kind / kustomize）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 kubectl | 官方二进制 | 官方二进制或 `dnf install -y kubectl` | `apt install -y kubectl` 或二进制 | 同 Ubuntu |
| 装 helm | `curl -fsSL https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3 \| bash` | 同左 | 同左 | 同左 |
| 装 kind | `curl -Lo kind https://kind.sigs.k8s.io/dl/v0.23.0/kind-linux-amd64 && chmod +x kind && sudo mv kind /usr/local/bin/` | 同左 | 同左 | 同左 |
| 装 kustomize | `go install sigs.k8s.io/kustomize/kustomize/v5@latest` 或下载二进制 | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 glibc 是 2.17，新版 `kind` / `istioctl` 需要 glibc ≥2.28，会报 `GLIBC_2.28 not found`；做云原生实验优先用 Rocky 9 或 Ubuntu 22.04。不想装集群就用 `kind create cluster`，一条命令起一个本地集群。

## 一、先弄懂：三类探针、两种资源、一个预算

### 三类探针

| 探针 | 回答的问题 | 失败后果 |
| --- | --- | --- |
| startupProbe | 启动完了吗 | 未通过前不执行另两个；超时则重启 |
| livenessProbe | 还活着吗 | 重启容器 |
| readinessProbe | 能接流量吗 | 从 Service 摘除，不重启 |

**常见错**：把"依赖数据库慢"写进 liveness → 数据库抖一下，全部 Pod 连锁重启。

### requests 与 limits

| 字段 | 作用 | 调度影响 |
| --- | --- | --- |
| requests | 保证量 | 调度器按它找节点 |
| limits | 上限 | 超 CPU 被限流，超内存被 OOMKill |

### QoS 三档

| QoS | 条件 | 被驱逐顺序 |
| --- | --- | --- |
| Guaranteed | 每个容器 requests = limits | 最后 |
| Burstable | 有 requests，但不等于 limits | 中间 |
| BestEffort | 都没设 | 最先 |

### PDB 是什么

```text
PDB minAvailable: 2  →  自愿中断（驱逐/升级）时，保证至少 2 个可用
```

## 二、动手 A：补齐资源与探针

### 第 1 步：先看"裸奔"版会怎样

```bash
cat > bare.yaml <<'YAML'
apiVersion: apps/v1
kind: Deployment
metadata: {name: bare}
spec:
  replicas: 2
  selector: {matchLabels: {app: bare}}
  template:
    metadata: {labels: {app: bare}}
    spec:
      containers:
        - name: web
          image: nginx:1.27-alpine
YAML
kubectl apply -f bare.yaml
kubectl get pods -l app=bare -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.status.qosClass}{"\n"}{end}'
# 预期：BestEffort（没设 requests/limits，最先被驱逐）
```

### 第 2 步：写好资源与探针的完整版

```bash
cat > prod.yaml <<'YAML'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  labels: {app: web}
spec:
  replicas: 3
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0        # 关键：更新时不允许少一个
  selector:
    matchLabels: {app: web}
  template:
    metadata:
      labels: {app: web}
    spec:
      terminationGracePeriodSeconds: 30
      containers:
        - name: web
          image: nginx:1.27-alpine
          ports: [{name: http, containerPort: 80}]
          resources:
            requests: {cpu: 100m, memory: 128Mi}
            limits:   {cpu: 500m, memory: 256Mi}
          startupProbe:
            httpGet: {path: /, port: http}
            failureThreshold: 30
            periodSeconds: 2
          readinessProbe:
            httpGet: {path: /, port: http}
            initialDelaySeconds: 2
            periodSeconds: 5
            failureThreshold: 2
          livenessProbe:
            httpGet: {path: /, port: http}
            periodSeconds: 10
            failureThreshold: 3
          lifecycle:
            preStop:
              exec:
                command: ["/bin/sh", "-c", "sleep 5"]
---
apiVersion: v1
kind: Service
metadata: {name: web}
spec:
  selector: {app: web}
  ports: [{port: 80, targetPort: http}]
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata: {name: web-pdb}
spec:
  minAvailable: 2
  selector:
    matchLabels: {app: web}
YAML
kubectl apply -f prod.yaml
kubectl rollout status deploy/web --timeout=180s
kubectl get pods -l app=web -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.status.qosClass}{"\n"}{end}'
# 预期：3 个 Burstable；PDB 已创建
```

| 配置 | 这条为什么必须有 |
| --- | --- |
| `maxUnavailable: 0` | 更新期间容量不下降 |
| `startupProbe` | 慢启动不被误判死亡 |
| `readinessProbe` | 未就绪不接流量 |
| `preStop sleep` | 等负载均衡摘除再退出 |
| PDB | 驱逐时保住最小可用数 |

### 第 3 步：验证探针真的生效

```bash
# 把 readiness 指向一个不存在的路径，观察 Pod 变 NotReady 但**不重启**
kubectl patch deploy web --type=json -p='[{"op":"replace","path":"/spec/template/spec/containers/0/readinessProbe/httpGet/path","value":"/nope"}]'
sleep 25
kubectl get pods -l app=web -o custom-columns=NAME:.metadata.name,READY:.status.containerStatuses[0].ready,RESTARTS:.status.containerStatuses[0].restartCount
kubectl get ep web
# 预期：READY=false，RESTARTS=0（不重启），Endpoints 里没有这些 Pod
```

```bash
kubectl patch deploy web --type=json -p='[{"op":"replace","path":"/spec/template/spec/containers/0/readinessProbe/httpGet/path","value":"/"}]'
sleep 20
kubectl get ep web
# 预期：Endpoints 恢复 3 个地址
```

## 三、动手 B：零中断滚动更新

### 第 1 步：起一个持续压测，观察有没有 5xx

```bash
cat > load.py <<'PY'
import urllib.request, time, sys
ok = err = 0
end = time.time() + 45
while time.time() < end:
    try:
        urllib.request.urlopen('http://127.0.0.1:30080', timeout=2).read()
        ok += 1
    except Exception as e:
        err += 1
    time.sleep(0.1)
print(f'成功 {ok} 失败 {err}')
PY
# 端口转发：kubectl port-forward svc/web 30080:80 &
kubectl port-forward svc/web 30080:80 > pf.log 2>&1 &
sleep 3
python3 load.py > load.out 2>&1 &
LOAD=$!
sleep 2
kubectl set image deploy/web web=nginx:1.26-alpine
kubectl rollout status deploy/web --timeout=180s
wait $LOAD
cat load.out
# 预期：失败 0（或极少且能解释）；更新期间容量从未低于 3
```

### 第 2 步：故意把 maxUnavailable 改坏，再对比

```bash
kubectl patch deploy web --type=merge -p '{"spec":{"strategy":{"rollingUpdate":{"maxUnavailable":2}}}}'
python3 load.py > load2.out 2>&1 &
LOAD=$!
sleep 2
kubectl set image deploy/web web=nginx:1.27-alpine
kubectl rollout status deploy/web --timeout=180s
wait $LOAD
cat load2.out
# 预期：失败数明显上升（同时下线 2 个 Pod）
```

| 参数 | 保守值 | 激进值 | 后果 |
| --- | --- | --- | --- |
| maxUnavailable | 0 | 2 | 容量骤降 |
| maxSurge | 1 | 3 | 峰值资源翻倍 |
| minReadySeconds | 5 | 0 | 未稳定就继续滚 |

### 第 3 步：优雅终止链路讲清楚

```text
kubectl delete pod
  → Pod 标记 Terminating（同时从 Endpoints 摘除）
  → 执行 preStop（sleep 5，等 LB 生效）
  → 发送 SIGTERM 给主进程
  → 最多等 terminationGracePeriodSeconds
  → SIGKILL
```

| 设置 | 建议 |
| --- | --- |
| preStop sleep | 3–10 秒 |
| grace period | 大于应用最大请求耗时 |
| 应用收到 SIGTERM | 停止接新请求，处理完存量 |

## 四、动手 C：让 HPA 与 PDB 一起工作

### 第 1 步：装 metrics-server（kind/k3s 差异）

```bash
kubectl top pods 2>/dev/null | head -3 || echo "metrics-server 未就绪"
# kind：kubectl apply -f https://github.com/kubernetes-sigs/metrics-server/releases/latest/download/components.yaml
# k3s：默认自带，直接可用
# 预期：能列出 Pod 的 CPU/内存用量
```

### 第 2 步：加 HPA

```bash
cat > hpa.yaml <<'YAML'
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata: {name: web}
spec:
  scaleTargetRef: {apiVersion: apps/v1, kind: Deployment, name: web}
  minReplicas: 2
  maxReplicas: 6
  metrics:
    - type: Resource
      resource:
        name: cpu
        target: {type: Utilization, averageUtilization: 50}
YAML
kubectl apply -f hpa.yaml
kubectl get hpa web
# 预期：出现 TARGETS（可能显示 <unknown>，等 30–60 秒后变成百分比）
```

**注意**：HPA 的 CPU 利用率是相对 **requests** 算的——没设 requests 就用不了。

### 第 3 步：验证"排空节点不中断"

```bash
kubectl get nodes
NODE=$(kubectl get nodes -o jsonpath='{.items[0].metadata.name}')
kubectl drain $NODE --ignore-daemonsets --delete-emptydir-data --dry-run=server 2>&1 | head -5
# 预期：dry-run 能通过（PDB 允许），说明升级时不会把服务打挂
```

| 场景 | 保护机制 |
| --- | --- |
| 节点维护 | PDB + drain |
| 滚动更新 | maxUnavailable |
| 资源紧张 | QoS + requests |
| 慢启动 | startupProbe |

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 更新时出现 502/503 | maxUnavailable 过大 / 无 readiness | `get ep` + rollout 参数 |
| Pod 反复重启 | liveness 太激进 | `describe` 的 Restart 原因 |
| OOMKilled | limits 太小 | `kubectl describe` 的 Last State |
| 一直 Pending | requests 大于节点可分配 | `describe` 的 Events |
| drain 卡住 | PDB 不允许 | `get pdb` |
| HPA 不扩 | 没 requests / 无 metrics | `describe hpa` |

## 六、五个坑

1. **requests 写 1m**
   现象：调度器认为很闲，全塞一台机器。
   怎么避免：按实测 P95 设。

2. **liveness 检查外部依赖**
   现象：数据库抖动 → 全量重启 → 雪崩。
   怎么避免：liveness 只查进程自身。

3. **没有 preStop**
   现象：滚动时零星 502。
   怎么避免：`preStop sleep 5`。

4. **PDB 设成 minAvailable = replicas**
   现象：drain 永远卡住。
   怎么避免：留 1 个余量。

5. **HPA 与固定 replicas 打架**
   现象：手动改副本被 HPA 覆盖，或反之。
   怎么避免：HPA 管理时不要手改副本。

## 七、本章要点与练习

**要点**

- startup/readiness/liveness 三者职责不同，别混用；
- requests 决定调度，limits 决定被限流/被杀；
- `maxUnavailable: 0` + readiness + preStop 是零中断三件套；
- PDB 保护自愿中断，不能设满；
- HPA 依赖 requests 与 metrics。

**练习**

1. 把 `limits.cpu` 设成 `100m`，用 `stress` 打满，观察限流（`cpu.throttled`）。
2. 把 `startupProbe.failureThreshold` 设成 1，模拟慢启动失败。
3. 用 `kubectl get ep -w` 观察滚动更新时 Endpoints 的变化。
4. 把 PDB 改成 `minAvailable: 3`，再 `drain`，记录卡住的原因。
5. 写一份"上生产检查清单"，至少 10 项。
