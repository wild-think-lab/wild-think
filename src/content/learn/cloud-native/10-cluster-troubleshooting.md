---
title: 集群侧排障：Pod 起不来与"都正常但业务不通"（手把手）
module: 进阶篇
summary: 从"kubectl get pods 全是 Running，用户就是打不开"讲起，先讲清 Pod 状态机与六类起不来、业务不通的四层断点，再动手用一套排障脚本把 Pending、ImagePull、CrashLoop、OOM、Endpoints 为空、DNS 失败逐个复现并修好。
minutes: 160
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：只需一个单节点集群（k3s 或 kind），本章所有故障都是"人为制造"的，可以随时清掉。

| 系统 | 集群 | 备注 |
| --- | --- | --- |
| Rocky / Alma / Ubuntu / Debian | k3s 或 kind | 2 核 4G |
| CentOS 7 | k3s（Docker CE 装不上） | 内核 3.10 可用 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 单节点集群 | 见第 1 章 |
| kubectl | 已有 |
| 一点耐心 | 每个故障都要等状态出现 |

```bash
kubectl get nodes
kubectl get pods -A | head -5
mkdir -p ~/cn-lab/tshoot && cd ~/cn-lab/tshoot
# 预期：节点 Ready
```

### 装法与发行版差异（kubectl / helm / kind / kustomize）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 kubectl | 官方二进制 | 官方二进制或 `dnf install -y kubectl` | `apt install -y kubectl` 或二进制 | 同 Ubuntu |
| 装 helm | `curl -fsSL https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3 \| bash` | 同左 | 同左 | 同左 |
| 装 kind | `curl -Lo kind https://kind.sigs.k8s.io/dl/v0.23.0/kind-linux-amd64 && chmod +x kind && sudo mv kind /usr/local/bin/` | 同左 | 同左 | 同左 |
| 装 kustomize | `go install sigs.k8s.io/kustomize/kustomize/v5@latest` 或下载二进制 | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 glibc 是 2.17，新版 `kind` / `istioctl` 需要 glibc ≥2.28，会报 `GLIBC_2.28 not found`；做云原生实验优先用 Rocky 9 或 Ubuntu 22.04。不想装集群就用 `kind create cluster`，一条命令起一个本地集群。

## 一、先弄懂：状态机与四层断点

### Pod 状态机

```text
Pending → ContainerCreating → Running → Ready
   ↓            ↓                ↓
调度失败      拉镜像/挂盘失败    崩溃/探针失败
```

| 状态 | 含义 | 第一手信息 |
| --- | --- | --- |
| Pending | 未调度 | `describe` 的 Events |
| ContainerCreating | 正在建 | Events（拉镜像/挂卷） |
| ImagePullBackOff | 拉不到镜像 | Events 里的错误码 |
| CrashLoopBackOff | 起来就退 | `logs --previous` |
| Running 但不 Ready | 探针没过 | `describe` 的 Readiness |
| Terminating 卡住 | finalizer/优雅退出 | `describe` 的 finalizers |

### 业务不通的四层断点

```text
客户端 → Service(ClusterIP) → Endpoints(Pod IP) → 容器监听端口 → 应用逻辑
          ↑ 第1层            ↑ 第2层             ↑ 第3层        ↑ 第4层
```

| 层 | 判据 | 常见原因 |
| --- | --- | --- |
| Service | 有没有 ClusterIP | 没建/选错 |
| Endpoints | 地址列表是否为空 | selector/readiness |
| 容器 | 端口是否真在听 | 监听 127.0.0.1/端口错 |
| 应用 | 返回码/日志 | 依赖/DNS/证书 |

## 二、动手 A：六种"起不来"逐个复现

### 第 1 步：Pending（调度不上）

```bash
cat > pending.yaml <<'YAML'
apiVersion: v1
kind: Pod
metadata: {name: too-big}
spec:
  containers:
    - name: c
      image: nginx:1.27-alpine
      resources:
        requests: {cpu: "64", memory: "512Gi"}
YAML
kubectl apply -f pending.yaml
sleep 10
kubectl get pod too-big
kubectl describe pod too-big | grep -A4 Events
# 预期：Pending；Events 里 "Insufficient cpu/memory"
kubectl delete pod too-big
```

### 第 2 步：ImagePullBackOff（拉不到镜像）

```bash
kubectl run bad-img --image=nginx:definitely-not-a-tag --restart=Never
sleep 15
kubectl get pod bad-img
kubectl describe pod bad-img | grep -A3 -E 'Failed|Warning' | head -8
# 预期：ErrImagePull / ImagePullBackOff；事件含 manifest unknown/not found
kubectl delete pod bad-img
```

### 第 3 步：CrashLoopBackOff（起来就退）

```bash
kubectl run crash --image=busybox:1.36 --restart=Always -- sh -c 'echo start; exit 3'
sleep 20
kubectl get pod crash
kubectl logs crash --previous 2>/dev/null | tail -3
kubectl describe pod crash | grep -A3 'Last State'
# 预期：CrashLoopBackOff；日志有 start；Last State 显示 Exit Code 3
kubectl delete pod crash
```

### 第 4 步：OOMKilled（内存超限）

```bash
cat > oom.yaml <<'YAML'
apiVersion: v1
kind: Pod
metadata: {name: oom}
spec:
  restartPolicy: Never
  containers:
    - name: c
      image: polinux/stress
      args: ["stress", "--vm", "1", "--vm-bytes", "300M", "--timeout", "30s"]
      resources:
        limits: {memory: "64Mi"}
YAML
kubectl apply -f oom.yaml
sleep 25
kubectl get pod oom
kubectl describe pod oom | grep -E 'OOMKilled|Reason|Exit Code' | head -5
# 预期：OOMKilled（exit 137）
kubectl delete pod oom
```

### 第 5 步：Running 但 NotReady（探针）

```bash
cat > notready.yaml <<'YAML'
apiVersion: v1
kind: Pod
metadata: {name: notready}
spec:
  containers:
    - name: c
      image: nginx:1.27-alpine
      readinessProbe:
        httpGet: {path: /nope, port: 80}
        periodSeconds: 3
YAML
kubectl apply -f notready.yaml
sleep 15
kubectl get pod notready
kubectl describe pod notready | grep -A2 -E 'Readiness|Warning' | head -8
# 预期：Running 0/1；readiness probe failed 404
kubectl delete pod notready
```

### 第 6 步：Evicted（被驱逐）

| 触发 | 判据 |
| --- | --- |
| 节点磁盘压力 | `describe node` 的 Conditions 有 DiskPressure |
| 内存压力 | MemoryPressure |
| 超过 ephemeral-storage | `describe pod` 的 Evicted 原因 |

```bash
kubectl get events --field-selector reason=Evicted 2>/dev/null | head -3 || echo "本机暂无驱逐记录（正常）"
# 预期：无记录或列出被驱逐的 Pod
```

| 状态 | 一行修复思路 |
| --- | --- |
| Pending | 降 requests / 加节点 / 去污点 |
| ImagePullBackOff | 查 tag/仓库凭据/网络 |
| CrashLoop | 看 `--previous` 日志，修启动命令 |
| OOMKilled | 提 limits 或降内存用量 |
| NotReady | 修探针路径/阈值 |
| Evicted | 清理磁盘/提 requests 真实值 |

## 三、动手 B："都正常但业务不通"

### 第 1 步：搭一个真实链路再打断它

```bash
kubectl create deployment api --image=nginx:1.27-alpine --replicas=2
kubectl expose deploy api --port=80 --name=api
kubectl run client --image=busybox:1.36 --restart=Never -- sleep 3600
kubectl wait --for=condition=Ready pod/client --timeout=120s
kubectl exec client -- wget -qO- --timeout=3 http://api | head -3
# 预期：能拿到 nginx 页面（链路正常）
```

### 第 2 步：打断第 2 层（Endpoints 为空）

```bash
kubectl patch svc api -p '{"spec":{"selector":{"app":"api-typo"}}}'
kubectl get ep api
kubectl exec client -- wget -qO- --timeout=3 http://api 2>&1 | tail -2
kubectl patch svc api -p '{"spec":{"selector":{"app":"api"}}}'
# 预期：Endpoints 空；客户端超时/拒绝；改回后恢复
```

### 第 3 步：打断第 3 层（监听地址错）

```bash
cat > local.yaml <<'YAML'
apiVersion: v1
kind: Pod
metadata: {name: local-only, labels: {app: local}}
spec:
  containers:
    - name: c
      image: python:3.12-slim
      command: ["python", "-m", "http.server", "8000", "--bind", "127.0.0.1"]
YAML
kubectl apply -f local.yaml
kubectl wait --for=condition=Ready pod/local-only --timeout=120s
kubectl expose pod local-only --port=80 --target-port=8000 --name=local-svc
kubectl run probe --image=busybox:1.36 --restart=Never -- sleep 600
kubectl wait --for=condition=Ready pod/probe --timeout=120s
kubectl exec probe -- wget -qO- --timeout=3 http://local-svc 2>&1 | tail -2
# 预期：连不上（只监听 127.0.0.1，Pod IP 访问不到）
kubectl delete pod local-only probe; kubectl delete svc local-svc
```

### 第 4 步：打断第 4 层（DNS）

```bash
kubectl run dns-test --image=busybox:1.36 --restart=Never -- sleep 600
kubectl wait --for=condition=Ready pod/dns-test --timeout=120s
kubectl exec dns-test -- nslookup api.default.svc.cluster.local 2>&1 | tail -5
kubectl exec dns-test -- cat /etc/resolv.conf
# 预期：能解析出 ClusterIP；resolv.conf 指向 CoreDNS
```

```bash
# 故意用错域名
kubectl exec dns-test -- nslookup api.wrong-ns.svc.cluster.local 2>&1 | tail -3
# 预期：NXDOMAIN / can't resolve（跨 namespace 必须写全名）
kubectl delete pod dns-test client
```

## 四、动手 C：一套排障脚本 + 四个补充手段

### 第 1 步：写"一键体检"脚本

```bash
cat > triage.sh <<'SH'
#!/usr/bin/env bash
set -u
NS="${1:-default}"
echo "===== 1. 异常 Pod ====="
kubectl -n "$NS" get pods --no-headers | awk '$3!="Running" && $3!="Completed" {print}'
echo "===== 2. 最近事件（按时间） ====="
kubectl -n "$NS" get events --sort-by=.lastTimestamp | tail -8
echo "===== 3. 未就绪的 Deployment ====="
kubectl -n "$NS" get deploy -o wide
echo "===== 4. 空 Endpoints 的 Service ====="
for s in $(kubectl -n "$NS" get svc -o name | cut -d/ -f2); do
  n=$(kubectl -n "$NS" get ep "$s" -o jsonpath='{.subsets[*].addresses[*].ip}' | wc -w)
  [ "$n" -eq 0 ] && echo "  $s: 无后端"
done
echo "===== 5. 节点压力 ====="
kubectl describe nodes | grep -E 'Name:|MemoryPressure|DiskPressure|PIDPressure' | head -8
SH
chmod +x triage.sh && ./triage.sh default
# 预期：五段输出，异常项一眼可见
```

### 第 2 步：四个"看不出原因"时的补充手段

| 手段 | 命令 | 解决什么 |
| --- | --- | --- |
| 看上一次容器 | `kubectl logs <pod> --previous` | 崩溃前的日志 |
| 进容器看现场 | `kubectl debug -it <pod> --image=busybox --target=<c>` | 无 shell 镜像 |
| 抓包 | `kubectl debug node/<node> -it --image=nicolaka/netshoot` | 网络层问题 |
| 看 kubelet/运行时 | `journalctl -u k3s -n 100` 或 `-u kubelet` | 调度/挂载失败 |

```bash
kubectl debug -it api-$(kubectl get pods -l app=api -o jsonpath='{.items[0].metadata.name}' | cut -d- -f2-) --image=busybox:1.36 --target=nginx -- sleep 20 2>/dev/null || \
kubectl run tmp --image=busybox:1.36 --rm -it --restart=Never -- sh -c 'echo "临时 Pod 可用"'
# 预期：能进入调试容器或输出提示
```

### 第 3 步：排障记录模板

```bash
cat > incident.md <<'MD'
# 排障记录
- 时间：2026-12-13 10:20
- 现象：订单页 502，Pod 全 Running
- 判断层：Endpoints 为空（第 2 层）
- 根因：Service selector 被打成 api-typo
- 处置：改回 selector，30 秒恢复
- 复盘：给 Service 加 selector 变更的 CI 校验
MD
head -7 incident.md
# 预期：模板可用
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Pending | 资源不足/污点/亲和 | `describe` Events |
| ImagePullBackOff | tag 错/无凭据 | Events 的错误码 |
| CrashLoop | 启动命令/配置错 | `logs --previous` |
| OOMKilled | limits 太小 | `describe` Last State |
| Running 0/1 | 探针失败 | `describe` Readiness |
| Service 通但 502 | Endpoints 空/Pod 未 Ready | `get ep` |
| 容器内能通、外面不通 | 监听 127.0.0.1 | 启动参数 `--bind` |
| 域名解析失败 | 跨 ns 未写全名 | `resolv.conf` + `nslookup` |

## 六、五个坑

1. **只看 `get pods` 的 STATUS**
   现象：Running 但 0/1，以为正常。
   怎么避免：看 READY 列。

2. **不看 Events**
   现象：猜半天，其实事件里写得很清楚。
   怎么避免：`describe` 必看最后 10 行。

3. **删了 Pod 就当修好**
   现象：同样的 Pod 又崩。
   怎么避免：找到根因（配置/镜像/资源）。

4. **跨 namespace 用短域名**
   现象：解析失败。
   怎么避免：`svc.ns.svc.cluster.local`。

5. **应用监听 127.0.0.1**
   现象：Pod 内 curl 通，Service 不通。
   怎么避免：监听 `0.0.0.0`。

## 七、本章要点与练习

**要点**

- 先定位"哪一层"，再谈原因；
- 六种起不来各有固定第一手信息（Events / previous logs / Last State）；
- Running ≠ 可用，READY 才算；
- 业务不通按 Service → Endpoints → 监听 → 应用四层查；
- 看不出原因时用 debug 容器、抓包、kubelet 日志补。

**练习**

1. 把 `too-big` 的 requests 降到 `500m`，验证能调度。
2. 让 `notready` 的探针指向 `/`，观察变 Ready。
3. 用 `kubectl debug` 进入一个 distroless 风格容器（可用 nginx 模拟）。
4. 给 `api` Service 加 `targetPort: 8080`，复现 502 并修回。
5. 写一个脚本：列出所有"Running 但 READY=false"的 Pod。
