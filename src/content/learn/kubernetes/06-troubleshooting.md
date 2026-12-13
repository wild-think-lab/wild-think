---
title: 第 6 章 · 排障五步法：Pod 起不来怎么查（手把手十个故障）
module: 核心篇
summary: 从"kubectl get pod 一堆不是 Running"讲起，固定五步：看状态 → describe 看 Events → 看日志 → exec 进容器 → 查节点与网络，然后按 Pending / ImagePull / CrashLoop / Running 不 Ready 四大类逐类练，每个都亲手造故障、亲手读出证据、亲手修好。
minutes: 120
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky 用 `dnf`，Ubuntu 用 `apt`；**`crictl` 的安装包名不同**，且 CentOS 7 老源里常没有。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| 集群 | kind / minikube / kubeadm 单节点 | 第 2 章产物 |
| 命名空间 | 本章统一 `ts` | 便于清理 |
| 权限 | 能 create/delete/exec | |
| 可选 | `crictl` | 节点层排障 |

```bash
kubectl get nodes
kubectl create ns ts --dry-run=client -o yaml | kubectl apply -f -
kubectl get ns ts
# 预期：节点 Ready，命名空间 ts Active
```

## 一、先弄懂：五步法与四类状态

### 五步法（固定顺序，别跳）

| 步 | 命令 | 要回答的问题 |
| --- | --- | --- |
| ① | `kubectl -n ts get pod -o wide` | 状态是什么？在哪台节点？ |
| ② | `kubectl -n ts describe pod <p>` | Events 说了什么？ |
| ③ | `kubectl -n ts logs <p>`（加 `--previous`） | 应用说了什么？ |
| ④ | `kubectl -n ts exec -it <p> -- sh` | 容器里到底什么样？ |
| ⑤ | `kubectl describe node`、`kubectl -n kube-system get pod` | 节点/系统组件有问题吗？ |

### 四类状态，对应四条不同查法

| 状态 | 卡在哪 | 主要证据 |
| --- | --- | --- |
| `Pending` | 调度 | describe 里的 Events（Insufficient/taint/affinity/PVC） |
| `ImagePullBackOff`/`ErrImagePull` | 拉镜像 | Events 里的 pull 报错 |
| `CrashLoopBackOff` | 容器启动后退出 | `logs --previous` + 退出码 |
| `Running` 但 `0/1` | 就绪探针失败 | describe 里的 probe failed |

**先分类再查**，比"逐个试"快十倍。

### 三个"看起来一样其实不同"

| 现象 | 实质 |
| --- | --- |
| `ContainerCreating` 长时间不动 | 挂卷/网络插件慢 |
| `Terminating` 卡住 | finalizer 或节点失联 |
| `Evicted` | 节点资源压力被动驱逐 |

## 二、动手 A：Pending 类（调度不上去）

### 第 1 步：故障 1 —— 资源请求过大

```bash
kubectl -n ts apply -f - <<'EOF'
apiVersion: v1
kind: Pod
metadata: { name: p-big, namespace: ts }
spec:
  containers:
    - name: c
      image: nginx:1.25-alpine
      resources:
        requests: { cpu: "64", memory: "128Gi" }
EOF
sleep 10
kubectl -n ts get pod p-big
# 预期：Pending
```

```bash
kubectl -n ts describe pod p-big | sed -n '/Events/,$p' | head -8
# 预期：0/N nodes are available: 1 Insufficient cpu, 1 Insufficient memory
kubectl describe node | grep -A6 "Allocated resources"
# 预期：看到已分配与剩余
```

**修好**：把 requests 降到合理值，Pod 会自动被调度。

### 第 2 步：故障 2 —— 节点污点

```bash
NODE=$(kubectl get nodes -o name | head -1 | cut -d/ -f2)
kubectl taint node "$NODE" demo=dirty:NoSchedule
kubectl -n ts run p-taint --image=nginx:1.25-alpine
sleep 8
kubectl -n ts get pod p-taint
# 预期：Pending
kubectl -n ts describe pod p-taint | grep -i taint | head -2
# 预期：node(s) had untolerated taint {demo: dirty}
kubectl taint node "$NODE" demo=dirty:NoSchedule-
```

**容忍写法**：`tolerations: [{key: demo, operator: Equal, value: dirty, effect: NoSchedule}]`。

### 第 3 步：故障 3 —— PVC 不存在

```bash
kubectl -n ts apply -f - <<'EOF'
apiVersion: v1
kind: Pod
metadata: { name: p-pvc, namespace: ts }
spec:
  containers: [{ name: c, image: nginx:1.25-alpine }]
  volumes:
    - name: data
      persistentVolumeClaim: { claimName: no-such-pvc }
EOF
sleep 8
kubectl -n ts describe pod p-pvc | grep -iE "persistentvolumeclaim|FailedScheduling" | head -3
# 预期：persistentvolumeclaim "no-such-pvc" not found
kubectl -n ts get pvc
```

## 三、动手 B：镜像类

### 第 4 步：故障 4 —— tag 不存在

```bash
kubectl -n ts run p-img --image=nginx:no-such-tag
sleep 15
kubectl -n ts get pod p-img
# 预期：ErrImagePull → ImagePullBackOff
kubectl -n ts describe pod p-img | grep -A2 "Failed to pull" | head -4
# 预期：manifest unknown
```

### 第 5 步：故障 5 —— 私仓无凭据

```bash
kubectl -n ts create secret docker-registry demo-reg \
  --docker-server=registry.demo.local \
  --docker-username=demo --docker-password=demo123 >/dev/null

kubectl -n ts apply -f - <<'EOF'
apiVersion: v1
kind: Pod
metadata:
  name: p-priv
  namespace: ts
spec:
  imagePullSecrets: [{ name: demo-reg }]
  containers: [{ name: c, image: registry.demo.local/demo/app:v1 }]
EOF
sleep 15
kubectl -n ts describe pod p-priv | grep -A3 "Failed to pull" | head -5
# 预期：unauthorized 或 no such host（仓库不存在时的表现）
```

| Event 关键词 | 根因 |
| --- | --- |
| `manifest unknown` | tag 错 |
| `unauthorized` / `authentication required` | 凭据错/未挂 secret |
| `no such host` | 仓库域名不解析 |
| `i/o timeout` | 网络不通/被墙 |

**别急着删 Pod**：改完配置后 `kubectl delete pod` 让它重建即可（Deployment 管理的会自动重建）。

## 四、动手 C：CrashLoop 与 NotReady

### 第 6 步：故障 6 —— 应用自身退出

```bash
kubectl -n ts apply -f - <<'EOF'
apiVersion: v1
kind: Pod
metadata: { name: p-crash, namespace: ts }
spec:
  restartPolicy: Always
  containers:
    - name: c
      image: busybox:1.36
      command: ["sh","-c","echo starting; sleep 1; echo failing; exit 3"]
EOF
sleep 25
kubectl -n ts get pod p-crash
# 预期：CrashLoopBackOff，RESTARTS 递增
kubectl -n ts logs p-crash --previous
# 预期：starting / failing
kubectl -n ts get pod p-crash -o jsonpath='{.status.containerStatuses[0].lastState.terminated.exitCode}{"\n"}'
# 预期：3
```

**`--previous` 是关键**：容器重启后 `logs` 是新的，上一次的死因只能从 `--previous` 拿。

### 第 7 步：故障 7 —— 命令不存在（127）

```bash
kubectl -n ts apply -f - <<'EOF'
apiVersion: v1
kind: Pod
metadata: { name: p-127, namespace: ts }
spec:
  containers:
    - name: c
      image: alpine:3.20
      command: ["/app/start.sh"]
EOF
sleep 15
kubectl -n ts describe pod p-127 | grep -E "Error|no such file" | head -3
# 预期：exec: "/app/start.sh": stat /app/start.sh: no such file or directory
```

### 第 8 步：故障 8 —— OOM（137）

```bash
kubectl -n ts apply -f - <<'EOF'
apiVersion: v1
kind: Pod
metadata: { name: p-oom, namespace: ts }
spec:
  containers:
    - name: c
      image: alpine:3.20
      command: ["sh","-c","head -c 200M /dev/zero | tail -c 1"]
      resources:
        limits: { memory: "32Mi" }
EOF
sleep 20
kubectl -n ts describe pod p-oom | grep -iE "OOMKilled|Last State" -A2 | head -6
# 预期：Reason: OOMKilled，Exit Code: 137
```

### 第 9 步：故障 9 —— 就绪探针失败（Running 但 0/1）

```bash
kubectl -n ts apply -f - <<'EOF'
apiVersion: v1
kind: Pod
metadata: { name: p-probe, namespace: ts }
spec:
  containers:
    - name: c
      image: nginx:1.25-alpine
      readinessProbe:
        httpGet: { path: /health, port: 80 }
        periodSeconds: 3
EOF
sleep 15
kubectl -n ts get pod p-probe
# 预期：Running 但 READY 0/1
kubectl -n ts describe pod p-probe | grep -A2 "Readiness probe failed" | head -4
# 预期：HTTP probe failed with statuscode: 404
```

**修法**：改探针路径到真实存在的端点（如 `/`），或给应用加健康端点。

### 第 10 步：故障 10 —— Service 选不中 Pod

```bash
kubectl -n ts apply -f - <<'EOF'
apiVersion: v1
kind: Service
metadata: { name: svc-probe, namespace: ts }
spec:
  selector: { app: nope }
  ports: [{ port: 80, targetPort: 80 }]
EOF
kubectl -n ts get endpoints svc-probe
# 预期：ENDPOINTS 为 <none>
kubectl -n ts patch svc svc-probe -p '{"spec":{"selector":{"app":"none"}}}' >/dev/null
kubectl -n ts get pod -l app=nope
# 预期：No resources found —— 确认标签不存在
```

**判据**：Endpoints 为空永远是第一怀疑对象，而不是网络。

## 五、动手 D：把五步法写成脚本

```bash
cat > podcheck.sh <<'EOF'
#!/usr/bin/env bash
set -uo pipefail
NS=${1:?用法: $0 <ns> [pod]}
POD=${2:-$(kubectl -n "$NS" get pod --field-selector=status.phase!=Running -o name 2>/dev/null | head -1 | cut -d/ -f2)}
[[ -z "${POD:-}" ]] && { echo "没有异常 Pod"; exit 0; }

echo "===== ① 状态 ====="
kubectl -n "$NS" get pod "$POD" -o wide
echo "===== ② Events ====="
kubectl -n "$NS" describe pod "$POD" | sed -n '/Events/,$p' | tail -12
echo "===== ③ 日志（当前） ====="
kubectl -n "$NS" logs "$POD" --tail=15 2>/dev/null || echo "(无日志)"
echo "===== ③ 日志（上次） ====="
kubectl -n "$NS" logs "$POD" --previous --tail=15 2>/dev/null || echo "(无上次日志)"
echo "===== ③ 退出码 ====="
kubectl -n "$NS" get pod "$POD" -o jsonpath='{range .status.containerStatuses[*]}{.name}: restarts={.restartCount} lastExit={.lastState.terminated.exitCode} reason={.lastState.terminated.reason}{"\n"}{end}' 2>/dev/null
echo "===== ⑤ 节点 ====="
kubectl get nodes -o wide
EOF
chmod +x podcheck.sh
./podcheck.sh ts p-crash
# 预期：五段输出，第二段能看到 Back-off restarting
```

```bash
# 清理现场
kubectl -n ts delete pod --all --ignore-not-found
kubectl -n ts delete svc svc-probe --ignore-not-found
kubectl -n ts get pod
# 预期：No resources found
```

## 六、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Pending + Insufficient | 请求超节点容量 | `describe pod` Events |
| Pending + untolerated taint | 污点 | `describe node` taints |
| Pending + pvc not found | PVC 缺失 | `get pvc` |
| ContainerCreating 很久 | 挂卷慢/CNI 未就绪 | `describe`、`-n kube-system get pod` |
| ImagePullBackOff | tag/凭据/DNS | `Failed to pull` 行 |
| CrashLoopBackOff | 应用退出 | `logs --previous` + exitCode |
| 127 / 126 | 命令不存在/不可执行 | `describe` 的 Error 行 |
| 137 / OOMKilled | 内存超限 | `describe` Last State |
| Running 0/1 | 探针失败 | `probe failed` 行 |
| Endpoints 空 | selector 不匹配 | `get endpoints` |
| Evicted | 节点资源压力 | `describe pod` 的 Reason |

## 七、五个坑

1. **不看 Events 就猜**
   现象：猜两小时，Events 一行就说清了。
   怎么避免：describe 的 Events 永远第二步。

2. **只看 `logs` 不看 `--previous`**
   现象：CrashLoop 里日志是空的。
   怎么避免：重启过的容器必看 `--previous`。

3. **把 readiness 失败当崩溃**
   现象：以为要重启，其实只是没流量。
   怎么避免：readiness 不杀容器，liveness 才杀。

4. **Endpoints 空着去查 CNI**
   现象：白折腾网络。
   怎么避免：先对 selector 与 targetPort。

5. **修完不删 Pod 就等它自己变**
   现象：改了镜像但它还是旧的。
   怎么避免：裸 Pod 要删了重建，Deployment 会自动滚动。

## 八、本章要点与练习

**要点**

- 五步法固定顺序：状态 → Events → 日志 → exec → 节点；
- 四类状态四条查法，先分类再查；
- `logs --previous` 与 `lastState` 是 CrashLoop 的唯一真相；
- Endpoints 为空先怀疑 selector；
- 排障要沉淀成脚本，减少重复动作。

**练习**

1. 复现 Pending 的三种原因（资源、污点、PVC），各写出对应 Event 原文。
2. 复现 ImagePull 的两种原因（tag 错、无凭据）。
3. 造 exit 3 与 exit 127 各一次，用 `--previous` 与 `describe` 分别证明。
4. 造一次 OOMKilled，读出 Exit Code 与 Reason。
5. 让 Service 的 Endpoints 为空再修好，记录两步命令。
