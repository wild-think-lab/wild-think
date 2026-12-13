---
title: 节点故障与容量：NotReady 之后会发生什么（手把手）
module: 熟练篇
summary: 从"一台节点半夜掉线，业务没挂但也没人发现"讲起，先讲清 NotReady 的六种原因、驱逐与重新调度的边界，再动手模拟节点失联，观察 Pod 多久被驱逐、StatefulSet 为什么不动，并算出真实可用容量。
minutes: 140
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：需要 2 个节点才能观察"驱逐后重建"。kind 多节点或两台 k3s。

| 系统 | 多节点 |
| --- | --- |
| Rocky / Alma / Ubuntu / Debian | kind 3 节点，或 2 台 k3s |
| CentOS 7 | 2 台 k3s（server + agent） |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 2 个节点 | 才有地方重建 |
| 一个多副本应用 | 观察迁移 |

```bash
kubectl get nodes -o wide
mkdir -p ~/cn-lab/nodefail && cd ~/cn-lab/nodefail
# 预期：≥ 2 个节点
```

### 装法与发行版差异（kubectl / helm / kubeadm）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 kubectl/helm | 官方二进制：`curl -LO "https://dl.k8s.io/release/$(curl -sL https://dl.k8s.io/release/stable.txt)/bin/linux/amd64/kubectl"`；helm 用 `get-helm-3` 脚本 | 同左（也可 `dnf install -y kubectl --repo=kubernetes`） | `apt install -y kubectl`（加 pkgs.k8s.io 源）或同左二进制 | 同 Ubuntu |
| 装 kubeadm | `yum install -y kubelet kubeadm kubectl --disableexcludes=kubernetes` | `dnf install -y ...` 同上 | `apt install -y kubelet kubeadm kubectl` | 同 Ubuntu |
| 容器运行时 | `yum install -y containerd.io`（Docker 官方源） | `dnf install -y containerd.io` | `apt install -y containerd.io` | 同 Ubuntu |

> **EOL 坑**：CentOS 7 内核 3.10 跑 k8s 1.28+ 需要升级内核或至少关掉 swap 并调 `net.bridge` 参数；Ubuntu/Debian 也要求 `swapoff -a`。如果只是练命令、不想装集群，用 `kind`（单二进制，四家通用）或 `k3s`（一条脚本）更省事。

## 一、先弄懂：NotReady 六因与驱逐时间线

### 六种原因

| 原因 | 判据 |
| --- | --- |
| kubelet 停了 | `systemctl status kubelet` |
| 网络不通 | apiserver 连不上 kubelet |
| 磁盘压力 | `DiskPressure=True` |
| 内存压力 | `MemoryPressure=True` |
| 容器运行时挂了 | `crictl ps` 空/报错 |
| 时间不同步 | 证书校验失败 |

### 驱逐时间线（默认）

```text
节点失联 → 40s 后 NotReady → 约 5 分钟（node-monitor-grace-period）
→ 标记 Unreachable → 开始驱逐 Pod（toleration 300s）
→ 控制器在别的节点重建
```

| 参数 | 默认 |
| --- | --- |
| `node-monitor-grace-period` | 40s |
| `default-not-ready-toleration` | 300s |
| Pod 优雅终止 | 30s |

### 谁会被重建，谁不会

| 类型 | 会重建吗 |
| --- | --- |
| Deployment Pod | 会（在别的节点） |
| StatefulSet Pod | 会，但要等 Volume 解绑（可能卡住） |
| 裸 Pod | 不会 |
| DaemonSet | 不会（每节点一个） |
| 本地存储 Pod | 会重建，但数据丢 |

### 容量假象

| 假象 | 真相 |
| --- | --- |
| 节点 CPU 用量 20% | requests 可能已 90% |
| 有 3 台就"能挂 1 台" | 要扣掉 kube-system 与 DaemonSet |
| 节点空着 | 可能有污点/未打标签 |
| 加了副本就更快 | 可能卡在 PVC/反亲和 |

## 二、动手 A：模拟节点失联

### 第 1 步：布置多副本应用

```bash
kubectl create deployment web --image=nginx:1.27-alpine --replicas=4
kubectl rollout status deploy/web --timeout=180s
kubectl get pods -l app=web -o wide --no-headers | awk '{print $1, $7}'
# 预期：4 个 Pod 分布在两个节点
```

### 第 2 步：让一个节点"失联"

```bash
NODE=$(kubectl get nodes --no-headers | awk '$3=="Ready"{print $1}' | tail -1)
echo "目标节点: $NODE"
# kind：停掉节点容器（模拟宕机）
docker stop "$NODE" 2>/dev/null || echo "k3s 环境请用 sudo systemctl stop k3s-agent（在对应机器上）"
sleep 45
kubectl get nodes
# 预期：该节点变 NotReady
```

### 第 3 步：观察驱逐与重建

```bash
kubectl get pods -l app=web -o wide --no-headers
kubectl get events --sort-by=.lastTimestamp | grep -Ei 'evict|node' | tail -5
# 预期：数分钟后，原节点上的 Pod 变成 Terminating/消失，新 Pod 在另一节点 Running
```

| 时间点 | 现象 |
| --- | --- |
| 0s | 节点失联 |
| ~40s | NotReady |
| ~5min | 开始驱逐 |
| +30s | 新 Pod 在其他节点 Running |

### 第 4 步：恢复节点

```bash
docker start "$NODE" 2>/dev/null || echo "k3s 环境请重新启动 k3s-agent"
sleep 30
kubectl get nodes
kubectl get pods -l app=web -o wide --no-headers
# 预期：节点回到 Ready；Pod 不一定回到原节点（调度器说了算）
```

## 三、动手 B：容量到底有多少

### 第 1 步：算可分配容量

```bash
cat > cap.py <<'PY'
import json, subprocess
def sh(c): return subprocess.run(c, shell=True, capture_output=True, text=True).stdout
nodes = json.loads(sh("kubectl get nodes -o json"))
pods = json.loads(sh("kubectl get pods -A -o json --field-selector=status.phase=Running"))

def cpu(v): return float(v[:-1]) if v.endswith('m') else float(v)*1000
def mem(v):
    u = v[-2:] if v[-2:] in ('Ki','Mi','Gi') else v[-1:]
    return float(v[:-len(u)]) * {'Ki':1/1024,'Mi':1,'Gi':1024,'K':1/1024/1024,'M':1/1024,'G':1}[u]

used = {}
for p in pods['items']:
    n = p['spec'].get('nodeName'); uc = um = 0
    for c in p['spec']['containers']:
        r = (c.get('resources') or {}).get('requests') or {}
        if 'cpu' in r: uc += cpu(r['cpu'])
        if 'memory' in r: um += mem(r['memory'])
    a, b = used.get(n, (0, 0)); used[n] = (a + uc, b + um)

tot_c = tot_m = 0
for n in nodes['items']:
    name = n['metadata']['name']; al = n['status']['allocatable']
    c, m = cpu(al['cpu']), mem(al['memory'])
    tot_c += c; tot_m += m
    uc, um = used.get(name, (0, 0))
    print(f"{name}: cpu {uc:.0f}/{c:.0f}m ({uc/c:.0%})  mem {um:.0f}/{m:.0f}Mi ({um/m:.0%})")
print(f"合计: {tot_c:.0f}m / {tot_m:.0f}Mi")
print(f"扣掉一台（最坏情况）后: {tot_c*0.5:.0f}m 左右（按两台均分估算）")
PY
python3 cap.py
# 预期：每个节点的 requests 水位 + 合计
```

### 第 2 步：验证"容量假象"

```bash
kubectl run filler --image=nginx:1.27-alpine \
  --overrides='{"spec":{"containers":[{"name":"c","image":"nginx:1.27-alpine","resources":{"requests":{"cpu":"2","memory":"2Gi"}}}]}}' \
  --restart=Never
sleep 5
kubectl get pod filler
kubectl describe pod filler | grep -A3 Events | head -4
kubectl delete pod filler 2>/dev/null
# 预期：Pending（单节点放不下 2 核），虽然 top 看 CPU 很闲
```

### 第 3 步：容量告警线

| 指标 | 阈值 | 动作 |
| --- | --- | --- |
| requests 水位 | 75% | 规划扩容 |
| requests 水位 | 85% | 立即扩容 |
| 单节点可分配 < 1 核 | — | 停止调度大 Pod |
| NotReady 节点数 | ≥ 1 | P1 告警 |

```bash
echo "原则：容量按 requests 算，不按 top 算；按 N+1 算，不按总和算。"
# 预期：打印原则
```

## 四、动手 C：StatefulSet 的边界

### 第 1 步：起一个有状态副本

```bash
cat > sts.yaml <<'YAML'
apiVersion: v1
kind: Service
metadata: {name: db}
spec:
  clusterIP: None
  selector: {app: db}
  ports: [{port: 80}]
---
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: db}
spec:
  serviceName: db
  replicas: 2
  selector: {matchLabels: {app: db}}
  template:
    metadata: {labels: {app: db}}
    spec:
      containers:
        - name: c
          image: nginx:1.27-alpine
          volumeMounts: [{name: d, mountPath: /data}]
  volumeClaimTemplates:
    - metadata: {name: d}
      spec:
        accessModes: [ReadWriteOnce]
        resources: {requests: {storage: 100Mi}}
YAML
kubectl apply -f sts.yaml
kubectl rollout status sts/db --timeout=180s
kubectl get pods -l app=db -o wide --no-headers | awk '{print $1, $7}'
# 预期：db-0、db-1 各自带 PVC；可能分布在不同节点
```

### 第 2 步：停掉 db-0 所在节点

```bash
N0=$(kubectl get pod db-0 -o jsonpath='{.spec.nodeName}')
echo "db-0 在 $N0"
docker stop "$N0" 2>/dev/null || echo "k3s 环境在对应机器停 agent"
sleep 60
kubectl get pods -l app=db -o wide --no-headers
kubectl get pvc | head -4
# 预期：db-0 变 Terminating/Unknown，新 Pod 可能因 PVC 绑定卡住（RWO 无法多节点挂）
```

```bash
docker start "$N0" 2>/dev/null || echo "恢复节点"
sleep 40
kubectl get pods -l app=db -o wide --no-headers
# 预期：节点恢复后 db-0 重新 Running（有状态服务恢复比无状态慢）
```

| 边界 | 说明 |
| --- | --- |
| RWO | 同节点才能重挂，跨节点要等解绑 |
| 有序启动 | db-1 依赖 db-0 时会被阻塞 |
| 数据 | 本地盘节点挂了数据可能丢 |

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 节点 NotReady | kubelet/网络/磁盘 | `describe node` Conditions |
| Pod 长时间 Terminating | 节点失联 + 优雅终止等待 | `delete --force`（谨慎） |
| 新 Pod 起不来 | PVC/反亲和/容量 | `describe pod` Events |
| StatefulSet 卡住 | 有序启动/PVC | `get pvc` + `logs` |
| 加副本无效 | requests 满/亲和冲突 | `cap.py` |

## 六、五个坑

1. **以为"节点挂了 Pod 立刻搬"**
   现象：5 分钟内业务单副本。
   怎么避免：多副本 + 反亲和。

2. **StatefulSet 用本地盘**
   现象：节点挂了数据没了。
   怎么避免：网络存储 + 快照。

3. **裸 Pod 当生产**
   现象：节点挂了不会重建。
   怎么避免：用控制器。

4. **容量按平均值规划**
   现象：一台挂了就放不下。
   怎么避免：按 N+1。

5. **强删 Terminating Pod**
   现象：卷没解绑，后续挂载冲突。
   怎么避免：先等，必要时清 finalizer。

## 七、本章要点与练习

**要点**

- 驱逐是"失联 5 分钟后"才发生，不是立即；
- 只有控制器管理的 Pod 会被重建；
- StatefulSet 重建受 PVC 与有序启动限制；
- 容量按 requests 与 N+1 算；
- 裸 Pod、本地盘是两类"看似高可用其实不是"的配置。

**练习**

1. 把 `--default-not-ready-toleration-seconds` 改成 60，观察驱逐变快。
2. 给 `web` 加 `podAntiAffinity`，再停节点，观察重建位置。
3. 用 `cap.py` 算出"挂一台后剩余容量"。
4. 停掉 db-0 节点，记录 db-0 多久恢复。
5. 写一条 NotReady 告警规则与处置步骤。
