---
title: 第 8 章 · 上生产的最后一公里：资源、探针、HPA 与发布（手把手验收）
module: 核心篇
summary: 从"能跑但不敢给业务用"讲起，按四张清单逐项补齐：资源请求与限制、三类探针、PDB 与滚动发布、HPA 与指标，每一项都给出可直接套用的 YAML 与验证命令，最后用一份 20 条的生产就绪验收表逐条打勾。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky 用 `dnf`，Ubuntu 用 `apt`；**HPA 需要 metrics-server**，kind 环境要额外装，且 `kubectl top` 依赖它。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| 集群 | 1.26+，至少 2 个工作节点（HPA 要资源余量） | kind 可多节点 |
| `metrics-server` | 已装或本章安装 | HPA 必需 |
| 命名空间 | `prod` | |
| 权限 | cluster-admin 便于练习 | |

```bash
kubectl create ns prod --dry-run=client -o yaml | kubectl apply -f -
kubectl get ns prod
kubectl top node 2>&1 | head -3
# 预期：prod Active；top 能出数据或提示 metrics 不可用
```

### 第 0 步：装 metrics-server（没有 top 数据时）

```bash
kubectl apply -f https://github.com/kubernetes-sigs/metrics-server/releases/latest/download/components.yaml
# kind 环境证书自签，需要加 --kubelet-insecure-tls
kubectl -n kube-system patch deploy metrics-server --type=json \
  -p '[{"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--kubelet-insecure-tls"}]' 2>/dev/null

kubectl -n kube-system rollout status deploy/metrics-server --timeout=180s
sleep 30
kubectl top node
# 预期：列出节点 CPU/MEM
```

## 一、先弄懂：生产就绪的五个维度

| 维度 | 不做会怎样 | 本章对应 |
| --- | --- | --- |
| 资源 | 一个 Pod 抢光节点，别的全挂 | requests/limits、QoS |
| 探针 | 流量打到没起来的实例 | startup/readiness/liveness |
| 发布 | 升级时全量中断 | 滚动策略、maxSurge、PDB |
| 弹性 | 流量涨了只能人工扩 | HPA |
| 可观测 | 出事找不到人 | 指标、日志、事件 |

### QoS 三个等级（决定 OOM 时谁先死）

| QoS | 条件 | 被驱逐顺序 |
| --- | --- | --- |
| Guaranteed | 所有容器 requests == limits | 最后 |
| Burstable | 有 requests，不等于 limits | 中间 |
| BestEffort | 完全没设 | 最先 |

**核心服务要 Guaranteed 或高质量 Burstable**，这是"节点压力时业务先死"的根源。

### 三类探针的分工

| 探针 | 失败后果 | 用来做什么 |
| --- | --- | --- |
| startupProbe | 重启容器 | 慢启动应用（Java 等） |
| readinessProbe | 从 Service 摘流量（不重启） | 判断能否接流量 |
| livenessProbe | 重启容器 | 卡死检测 |

**三者顺序**：startup 成功后才开始 liveness/readiness 探测。

## 二、动手 A：资源与探针

### 第 1 步：写一份"能上生产"的 Deployment

```bash
cat > /tmp/prod-app.yaml <<'EOF'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: prod
spec:
  replicas: 3
  revisionHistoryLimit: 5
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  selector:
    matchLabels: { app: web }
  template:
    metadata:
      labels: { app: web }
    spec:
      terminationGracePeriodSeconds: 30
      securityContext:
        runAsNonRoot: true
        runAsUser: 101
      containers:
        - name: web
          image: nginx:1.25-alpine
          ports: [{ containerPort: 80, name: http }]
          resources:
            requests: { cpu: 100m, memory: 128Mi }
            limits:   { cpu: 500m, memory: 256Mi }
          startupProbe:
            httpGet: { path: /, port: http }
            failureThreshold: 30
            periodSeconds: 2
          readinessProbe:
            httpGet: { path: /, port: http }
            initialDelaySeconds: 2
            periodSeconds: 5
            timeoutSeconds: 2
          livenessProbe:
            httpGet: { path: /, port: http }
            periodSeconds: 10
            failureThreshold: 3
          lifecycle:
            preStop:
              exec: { command: ["sh","-c","sleep 5"] }
EOF

kubectl apply -f /tmp/prod-app.yaml
kubectl -n prod rollout status deploy/web --timeout=120s
# 预期：successfully rolled out
```

**`maxUnavailable: 0` + `maxSurge: 1`** = 先起新的再停旧的，保证容量不下降。

**`preStop sleep 5` + `terminationGracePeriodSeconds 30`**：给负载均衡摘流量的时间，避免 502。

### 第 2 步：确认 QoS 与状态

```bash
kubectl -n prod get pod -l app=web -o jsonpath='{range .items[*]}{.metadata.name}{" qos="}{.status.qosClass}{"\n"}{end}'
# 预期：三个 pod 都是 qos=Burstable
```

```bash
kubectl -n prod get deploy web -o jsonpath='{.spec.template.spec.containers[0].resources}{"\n"}'
kubectl -n prod describe pod -l app=web | grep -E "Requests|Limits" | head -4
```

**想要 Guaranteed**：把 requests 设成与 limits 完全相同。

### 第 3 步：验证 readiness 真的在管事

```bash
kubectl -n prod expose deploy web --name=web-svc --port=80 --target-port=http >/dev/null
kubectl -n prod get endpoints web-svc
# 预期：3 个 IP:80

# 把探针改坏
kubectl -n prod set env deploy/web BREAK=1 >/dev/null
kubectl -n prod patch deploy web --type=json -p \
  '[{"op":"replace","path":"/spec/template/spec/containers/0/readinessProbe/httpGet/path","value":"/health"}]'
sleep 25
kubectl -n prod get pod -l app=web -o wide | head -4
# 预期：新 pod READY 0/1
kubectl -n prod get endpoints web-svc
# 预期：只有旧 pod 的 IP（0/1 的没进来）
```

**这是最值得亲手做一次的实验**：亲眼看到"READY 0/1 的 Pod 不进 Endpoints"。

```bash
kubectl -n prod patch deploy web --type=json -p \
  '[{"op":"replace","path":"/spec/template/spec/containers/0/readinessProbe/httpGet/path","value":"/"}]'
kubectl -n prod rollout status deploy/web --timeout=120s
```

## 三、动手 B：PDB 与滚动发布

### 第 1 步：加 PDB

```bash
cat > /tmp/pdb.yaml <<'EOF'
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: web-pdb
  namespace: prod
spec:
  minAvailable: 2
  selector:
    matchLabels: { app: web }
EOF
kubectl apply -f /tmp/pdb.yaml
kubectl -n prod get pdb
# 预期：MIN AVAILABLE=2，ALLOWED DISRUPTIONS=1
```

**PDB 只保护"自愿中断"**（`kubectl drain`、节点维护），不保护崩溃。

### 第 2 步：验证 drain 被 PDB 挡住

```bash
NODE=$(kubectl -n prod get pod -l app=web -o jsonpath='{.items[0].spec.nodeName}')
kubectl drain "$NODE" --ignore-daemonsets --delete-emptydir-data --dry-run=client 2>&1 | tail -5
# 预期：出现 cannot evict pod as it would violate the pod's disruption budget
kubectl cordon "$NODE" >/dev/null && kubectl uncordon "$NODE" >/dev/null && echo "已恢复调度"
```

**没有输出 PDB 提示**：说明该节点上 web 的 Pod 数不足以违反约束（`minAvailable=2` 时只有 1 个才挡）。

### 第 3 步：做一次零中断发布

```bash
kubectl -n prod annotate deploy web demo/version=2 --overwrite >/dev/null
kubectl -n prod set image deploy/web web=nginx:1.27-alpine
kubectl -n prod rollout status deploy/web --timeout=180s
# 预期：successfully rolled out，过程中 endpoints 始终 >=3

kubectl -n prod rollout history deploy/web
# 预期：REVISION 2 与 CHANGE-CAUSE
```

```bash
kubectl -n prod rollout undo deploy/web
kubectl -n prod rollout status deploy/web --timeout=120s
kubectl -n prod get deploy web -o jsonpath='{.spec.template.spec.containers[0].image}{"\n"}'
# 预期：回到 nginx:1.25-alpine
```

**回滚也要能跑通**，否则"发布能力"只算一半。

## 四、动手 C：HPA 与验收表

### 第 1 步：加 HPA

```bash
kubectl -n prod autoscale deploy web --cpu-percent=50 --min=3 --max=8
kubectl -n prod get hpa
# 预期：TARGETS 出现百分比（可能需要 1~2 分钟才有数据）
```

**`TARGETS` 显示 `<unknown>`**：metrics-server 没ready 或 Pod 没有 requests（HPA 按 requests 百分比算，没设 requests 永远 unknown）。

### 第 2 步：压出扩容

```bash
kubectl -n prod run load --rm -it --image=busybox:1.36 --restart=Never -- \
  sh -c 'while true; do wget -qO- http://web-svc.prod.svc.cluster.local/ >/dev/null; done' &
sleep 90
kubectl -n prod get hpa
kubectl -n prod get deploy web
# 预期：TARGETS 上升，REPLICAS 从 3 涨到 4~8
```

```bash
kubectl -n prod delete pod load --ignore-not-found >/dev/null
sleep 120
kubectl -n prod get hpa
# 预期：CPU 回落后副本数逐步缩回 3（缩容有 5 分钟冷却）
```

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--cpu-percent` | 需指定 | 相对 requests 的目标利用率 |
| 缩容冷却 | 300s | 防止抖动 |
| 扩容冷却 | 0s（可配） | 快速响应 |

### 第 3 步：生产就绪 20 条验收表

| # | 检查项 | 命令/看什么 | 合格标准 |
| --- | --- | --- | --- |
| 1 | 副本数 | `get deploy` | ≥2 |
| 2 | requests 已设 | `describe pod` | CPU/MEM 都有 |
| 3 | limits 已设 | 同上 | 有上限 |
| 4 | QoS | `pod qosClass` | Guaranteed 或 Burstable |
| 5 | readiness | 探针存在 | 有 httpGet/tcp |
| 6 | liveness | 探针存在 | 失败会重启 |
| 7 | startup | 慢启动应用有 | failureThreshold 足够 |
| 8 | 滚动策略 | `maxUnavailable: 0` | 容量不降 |
| 9 | PDB | `get pdb` | minAvailable ≥ 2 |
| 10 | 优雅退出 | preStop + grace | 有 sleep |
| 11 | 镜像固定 tag | `image:` | 不用 latest |
| 12 | 非 root | securityContext | runAsNonRoot |
| 13 | 只读根 | `readOnlyRootFilesystem` | 可选但推荐 |
| 14 | 日志 | stdout 到 journal/采集 | 有统一出口 |
| 15 | 指标 | `kubectl top pod` | 有数据 |
| 16 | HPA | `get hpa` | min/max 合理 |
| 17 | 反亲和 | topologySpread/affinity | 分散到多节点 |
| 18 | 配置外置 | ConfigMap/Secret | 不硬编码 |
| 19 | 回滚演练 | `rollout undo` | 成功过 |
| 20 | 事件无异常 | `get events` | 无反复 Failed |

```bash
# 把 20 条测一遍的骨架
kubectl -n prod get deploy,rs,pod,hpa,pdb -o wide
kubectl -n prod get pod -o jsonpath='{range .items[*]}{.metadata.name}{" "}{.status.qosClass}{"\n"}{end}'
kubectl -n prod get events --sort-by=.lastTimestamp | tail -10
```

### 第 4 步：加反亲和，让副本分散

```bash
kubectl -n prod patch deploy web --type=merge -p '{
  "spec":{"template":{"spec":{
    "topologySpreadConstraints":[{
      "maxSkew":1,"topologyKey":"kubernetes.io/hostname",
      "whenUnsatisfiable":"ScheduleAnyway",
      "labelSelector":{"matchLabels":{"app":"web"}}
    }]
  }}}
}'
kubectl -n prod rollout status deploy/web --timeout=180s
kubectl -n prod get pod -l app=web -o wide --no-headers | awk '{print $7}' | sort | uniq -c
# 预期：副本尽量分散在不同节点（kind 单节点时都在一台，属正常）
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 节点压力时业务先挂 | QoS=BestEffort | `pod qosClass` |
| 升级期间 502 | maxUnavailable 太大/无 preStop | 滚动策略 + 生命周期 |
| HPA TARGETS `<unknown>` | 无 requests 或 metrics 未就绪 | `kubectl top pod` |
| HPA 不扩容 | 已达 max / 指标未达阈值 | `get hpa -o yaml` |
| drain 卡住 | PDB 挡住 | `get pdb` |
| Pod 全部挤在一台 | 无反亲和 | `get pod -o wide` |
| 缩容太快抖动 | 未用冷却窗口 | HPA behavior |
| 探针把正常 Pod 重启 | liveness 太激进 | timeout/failureThreshold |

## 六、五个坑

1. **requests 不设就上生产**
   现象：调度乱、HPA 不工作、QoS 最差。
   怎么避免：requests 必设，limits 按峰值。

2. **liveness 探针查外部依赖**
   现象：数据库抖一下，业务全被重启。
   怎么避免：liveness 只查自己活着，依赖用 readiness。

3. **maxUnavailable 用默认 25%**
   现象：3 副本升级时只剩 2 个扛流量。
   怎么避免：`maxUnavailable: 0`。

4. **没有 preStop**
   现象：滚动时偶发 502。
   怎么避免：`preStop sleep` + 足够 grace。

5. **PDB 设成 minAvailable=副本数**
   现象：节点永远无法维护。
   怎么避免：留 1 个可中断余量。

## 七、本章要点与练习

**要点**

- 生产五维：资源、探针、发布、弹性、可观测；
- QoS 由 requests/limits 关系决定，BestEffort 最先被驱逐；
- 三类探针分工明确，liveness 不查依赖；
- `maxUnavailable: 0` + preStop + PDB = 零中断发布；
- HPA 依赖 requests 与 metrics-server。

**练习**

1. 把示例 Deployment 的 requests 改成等于 limits，验证 QoS 变 Guaranteed。
2. 故意把 readiness 路径改坏，观察 Endpoints 变化后改回。
3. 加 PDB 并 `drain` 节点，记录被挡住的原因。
4. 做一次升级 + 回滚，记录两次 `rollout history`。
5. 用 20 条验收表给自己一个应用打分，列出不合格项。
