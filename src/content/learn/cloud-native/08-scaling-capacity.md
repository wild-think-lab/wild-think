---
title: 弹性与容量：HPA、KEDA 与"扩容没用"（手把手）
module: 熟练篇
summary: 从"报警说扩容了，用户还是慢"讲起，先讲清 HPA 的计算公式与分母为什么必须是 requests、防抖窗口怎么定，再动手让 HPA 真实扩起来、用自定义指标驱动扩容，并把"扩了也没用"的六种原因逐个排掉。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：k3s 自带 metrics-server；kind 需另装。KEDA 为选做（第 C 节）。

| 系统 | metrics-server | HPA 版本 |
| --- | --- | --- |
| k3s | 自带 | autoscaling/v2 |
| kind | 需 apply components.yaml | autoscaling/v2 |
| 其他 | 同上 | k8s ≥1.23 均支持 v2 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 单节点集群 | 见第 1 章 |
| metrics-server 可用 | `kubectl top pods` 有输出 |
| 一个可压测的应用 | 下面用 nginx + stress |

```bash
kubectl top pods -A 2>/dev/null | head -3 || echo "metrics-server 未就绪"
mkdir -p ~/cn-lab/hpa && cd ~/cn-lab/hpa
# 预期：能看到 Pod 资源用量
```

### 装法与发行版差异（kubectl / helm / kind / kustomize）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 kubectl | 官方二进制 | 官方二进制或 `dnf install -y kubectl` | `apt install -y kubectl` 或二进制 | 同 Ubuntu |
| 装 helm | `curl -fsSL https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3 \| bash` | 同左 | 同左 | 同左 |
| 装 kind | `curl -Lo kind https://kind.sigs.k8s.io/dl/v0.23.0/kind-linux-amd64 && chmod +x kind && sudo mv kind /usr/local/bin/` | 同左 | 同左 | 同左 |
| 装 kustomize | `go install sigs.k8s.io/kustomize/kustomize/v5@latest` 或下载二进制 | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 glibc 是 2.17，新版 `kind` / `istioctl` 需要 glibc ≥2.28，会报 `GLIBC_2.28 not found`；做云原生实验优先用 Rocky 9 或 Ubuntu 22.04。不想装集群就用 `kind create cluster`，一条命令起一个本地集群。

## 一、先弄懂：HPA 的那个公式

### 计算公式

```text
期望副本数 = ceil( 当前副本数 × 当前指标值 / 目标值 )
例：3 副本，平均 CPU 80%，目标 50% → ceil(3 × 80/50) = ceil(4.8) = 5
```

**分母陷阱**：CPU 利用率是"实际用量 / requests"。没设 requests，HPA 直接显示 `<unknown>`。

### 三个时间参数

| 参数 | 默认 | 作用 |
| --- | --- | --- |
| `--horizontal-pod-autoscaler-sync-period` | 15s | 采样频率 |
| `scaleUp.stabilizationWindowSeconds` | 0 | 扩容防抖（一般 0–60） |
| `scaleDown.stabilizationWindowSeconds` | 300 | 缩容防抖（建议 300+） |

### 三类指标

| 类型 | 来源 | 例子 |
| --- | --- | --- |
| Resource | metrics-server | CPU、内存 |
| Pods/Object | 自定义指标 adapter | QPS/连接数 |
| External | 外部系统 | Kafka 堆积、队列长度 |

### 为什么"扩容没用"

| 原因 | 表现 |
| --- | --- |
| 瓶颈不在应用（DB/下游） | Pod 扩了，DB 连接打满 |
| 单请求太重 | 每副本 QPS 上限低 |
| 扩容太慢 | 镜像拉取 + 启动 2 分钟 |
| 有状态无法水平扩 | 数据分片限制 |
| 流量没打散 | 会话粘滞/长连接 |
| 指标选错 | CPU 低但队列积压 |

## 二、动手 A：让 HPA 真的扩起来

### 第 1 步：准备一个会吃 CPU 的应用

```bash
cat > app.yaml <<'YAML'
apiVersion: apps/v1
kind: Deployment
metadata: {name: burner}
spec:
  replicas: 2
  selector: {matchLabels: {app: burner}}
  template:
    metadata: {labels: {app: burner}}
    spec:
      containers:
        - name: c
          image: polinux/stress
          args: ["stress", "--cpu", "1", "--timeout", "600s"]
          resources:
            requests: {cpu: 200m, memory: 64Mi}
            limits:   {cpu: 1000m, memory: 128Mi}
YAML
kubectl apply -f app.yaml
kubectl rollout status deploy/burner --timeout=180s
kubectl top pod -l app=burner
# 预期：每个 Pod CPU 明显高于 200m（超过 requests）
```

### 第 2 步：挂 HPA（目标 50%）

```bash
cat > hpa.yaml <<'YAML'
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata: {name: burner}
spec:
  scaleTargetRef: {apiVersion: apps/v1, kind: Deployment, name: burner}
  minReplicas: 2
  maxReplicas: 8
  behavior:
    scaleUp:
      stabilizationWindowSeconds: 0
      policies: [{type: Percent, value: 100, periodSeconds: 60}]
    scaleDown:
      stabilizationWindowSeconds: 300
  metrics:
    - type: Resource
      resource: {name: cpu, target: {type: Utilization, averageUtilization: 50}}
YAML
kubectl apply -f hpa.yaml
sleep 60
kubectl get hpa burner
# 预期：TARGETS 显示类似 400%/50%；REPLICAS 从 2 逐步涨到 8（受 max 限制）
```

### 第 3 步：用公式核对一次

```bash
cat > calc.py <<'PY'
import math
cur, usage, target = 2, 400, 50
print('期望副本 =', math.ceil(cur * usage / target))
PY
python3 calc.py
kubectl get hpa burner -o jsonpath='{.status.currentReplicas}{" / "}{.status.desiredReplicas}'; echo
# 预期：算出的数与 desiredReplicas 一致或非常接近
```

| 观察 | 含义 |
| --- | --- |
| TARGETS > 100% | 单副本超 requests 数倍 |
| 涨到 max 就停 | 需要调 max 或加节点 |
| 一直是 `<unknown>` | 没有 requests 或 metrics 未就绪 |
| 反复震荡 | 缩容窗口太短 |

### 第 4 步：触发缩容并观察防抖

```bash
kubectl scale deploy burner --replicas=2   # 先收回
kubectl patch deploy burner --type=json -p='[{"op":"replace","path":"/spec/template/spec/containers/0/args","value":["stress","--cpu","1","--timeout","120s"]}]'
kubectl rollout status deploy/burner --timeout=180s
sleep 60
kubectl get hpa burner
# 预期：压力结束后 5 分钟内不会立刻缩容（stabilizationWindowSeconds=300）
```

## 三、动手 B：自定义指标与"扩容没用"

### 第 1 步：用 Pods 指标（需要 adapter，概念先行）

```bash
cat > hpa-custom.yaml <<'YAML'
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata: {name: web-qps}
spec:
  scaleTargetRef: {apiVersion: apps/v1, kind: Deployment, name: web}
  minReplicas: 2
  maxReplicas: 10
  metrics:
    - type: Pods
      pods:
        metric: {name: http_requests_per_second}
        target: {type: AverageValue, averageValue: "100"}
YAML
kubectl apply -f hpa-custom.yaml 2>/dev/null
kubectl describe hpa web-qps 2>/dev/null | tail -6
# 预期：若未装 prometheus-adapter，会显示 failed to get pods metric（这是正常的）
```

| 指标来源 | 需要装什么 |
| --- | --- |
| CPU/内存 | metrics-server |
| 自定义指标 | prometheus-adapter |
| 外部指标（Kafka/队列） | KEDA 或 external-metrics adapter |

### 第 2 步：六种"扩容没用"的对照排查

```bash
cat > why-not.sh <<'SH'
#!/usr/bin/env bash
echo "1) 应用侧：QPS 是否随副本线性增长？"
kubectl top pod -l app=web 2>/dev/null | head -4
echo "2) 下游：DB 连接数是否打满？"
echo "   （示例）SELECT count(*) FROM pg_stat_activity;"
echo "3) 启动耗时：镜像拉取 + 就绪时间"
kubectl get pods -l app=web -o jsonpath='{range .items[*]}{.metadata.name}{" "}{.status.startTime}{"\n"}{end}'
echo "4) 流量：Endpoints 是否真的变多"
kubectl get ep web 2>/dev/null
echo "5) 长连接：是否会话粘滞"
kubectl get svc web -o jsonpath='{.spec.sessionAffinity}{"\n"}' 2>/dev/null
echo "6) 指标：CPU 低但队列高？"
kubectl get hpa
SH
chmod +x why-not.sh && ./why-not.sh
# 预期：六段检查项，逐条对照
```

### 第 3 步：把"启动太慢"变成可优化项

| 手段 | 效果 |
| --- | --- |
| 镜像预拉取（DaemonSet 或 imagePullPolicy） | 省 30s+ |
| 减小镜像 | 拉取更快 |
| startupProbe 合理阈值 | 不被误杀 |
| 预热（initContainer 建连） | 就绪更快 |
| minReplicas 抬高 | 不用等扩容 |

```bash
kubectl get deploy burner -o jsonpath='{.spec.template.spec.containers[0].imagePullPolicy}'; echo
# 预期：IfNotPresent（本地有就不拉）
```

## 四、动手 C：KEDA 事件驱动（选做）

### 第 1 步：安装

```bash
kubectl apply --server-side -f https://github.com/kedacore/keda/releases/download/v2.15.1/keda-2.15.1.yaml
kubectl -n keda wait --for=condition=Available deploy/keda-operator --timeout=300s
kubectl -n keda get pods | head -4
# 预期：keda-operator Running
```

### 第 2 步：用 Cron 触发器缩到零（最直观的例子）

```bash
cat > scaledobject.yaml <<'YAML'
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata: {name: burner-cron}
spec:
  scaleTargetRef: {name: burner}
  minReplicaCount: 0
  maxReplicaCount: 3
  triggers:
    - type: cron
      metadata:
        timezone: Asia/Shanghai
        start: "0 8 * * *"
        end: "0 20 * * *"
        desiredReplicas: "2"
YAML
kubectl apply -f scaledobject.yaml
kubectl get scaledobject burner-cron
# 预期：ScaledObject READY=True；夜间会被缩到 0（这是 HPA 做不到的）
```

| 能力 | HPA | KEDA |
| --- | --- | --- |
| 缩到 0 | 不支持 | 支持 |
| 事件源（Kafka/队列/CRON） | 不支持 | 内置几十种 |
| 与 HPA 关系 | 独立 | 生成 HPA 驱动 |

### 第 3 步：弹性的三条原则

| 原则 | 说明 |
| --- | --- |
| 先保证下限 | minReplicas 至少覆盖日常峰值的一半 |
| 扩容要快、缩容要慢 | 上 0–60s，下 300s+ |
| 扩容前先找瓶颈 | 瓶颈在 DB 时扩容只会更快打挂 DB |

```bash
echo "口诀：扩容解决'算不过来'，不解决'等不起'和'下游扛不住'。"
# 预期：打印口诀
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| HPA `<unknown>` | 无 requests/无 metrics | `describe hpa` 事件 |
| 扩到 max 仍慢 | max 太小或下游瓶颈 | `top pod` + DB 指标 |
| 扩了立刻缩 | 缩容窗口太短 | `behavior.scaleDown` |
| 扩容期间 502 | 新 Pod 未就绪就接流量 | readiness |
| 副本数不变 | 指标未超阈值 | `TARGETS` |
| 缩到 0 后请求失败 | 有状态/冷启动慢 | 别对这类服务缩零 |

## 六、五个坑

1. **requests 设得离谱（1m）**
   现象：利用率永远 1000%，一路扩到 max。
   怎么避免：requests ≈ 实际 P95。

2. **只按 CPU 扩容**
   现象：I/O 型服务扩了没用。
   怎么避免：用 QPS/队列长度等业务指标。

3. **缩容同扩容一样快**
   现象：流量抖动导致反复扩缩。
   怎么避免：`scaleDown` ≥ 300s。

4. **对有状态服务用 HPA**
   现象：数据分片错乱。
   怎么避免：状态服务用垂直扩容或分片方案。

5. **忘了节点容量**
   现象：HPA 要 20 副本，节点只能放 8 个。
   怎么避免：配合 cluster-autoscaler 或提前扩容节点。

## 七、本章要点与练习

**要点**

- HPA 公式的分母是 requests，requests 不准则弹性失真；
- 扩容快、缩容慢是防抖的基本策略；
- 指标要选"真正代表瓶颈"的那个；
- "扩容没用"多数是下游或有状态限制；
- KEDA 补上了事件驱动与缩零。

**练习**

1. 把 `hpa.yaml` 的 target 改成 30%，观察副本数变化。
2. 把 `requests.cpu` 改成 `1`，看 TARGETS 与扩容行为的差别。
3. 用 `kubectl describe hpa` 找出一次扩容决策的原始信息。
4. 给 `burner` 加 `minReplicas: 0`（KEDA）并解释风险。
5. 写出"扩容无效"的六步排查清单。
