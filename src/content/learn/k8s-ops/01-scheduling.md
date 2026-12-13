---
title: 调度、探针与资源：为什么 Pod 落不到你想让它去的地方（手把手）
module: 入门篇
summary: 从"新加的节点一台 Pod 都没上去"讲起，先讲清调度器的过滤与打分两阶段、taint/toleration 与亲和性的区别，再动手搭一个双节点集群，用标签、污点、亲和性、拓扑分布、requests 五组实验亲手控制 Pod 落在哪。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：多节点实验用 kind（需 Docker）或两台 k3s；**只有单机**时用 kind 的多节点（一个容器当节点）或跳过第 C 节。

| 系统 | 多节点方案 | 说明 |
| --- | --- | --- |
| Rocky 9 / Alma 9 | `kind create cluster --config kind-3n.yaml` | 需 Docker |
| Rocky 8 / Alma 8 | 同上 | 需 Docker |
| CentOS 7 | 两台 k3s（server + agent） | Docker CE 装不上 |
| Ubuntu / Debian | kind 多节点 或 两台 k3s | 推荐 kind |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 2 个节点（或 kind 模拟） | 才能演示亲和与打散 |
| 4GB 内存 | 两节点各 2G |

```bash
kubectl get nodes
mkdir -p ~/cn-lab/sched && cd ~/cn-lab/sched
# 预期：至少 1 个节点 Ready
```

### 装法与发行版差异（kubectl / helm / kubeadm）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 kubectl/helm | 官方二进制：`curl -LO "https://dl.k8s.io/release/$(curl -sL https://dl.k8s.io/release/stable.txt)/bin/linux/amd64/kubectl"`；helm 用 `get-helm-3` 脚本 | 同左（也可 `dnf install -y kubectl --repo=kubernetes`） | `apt install -y kubectl`（加 pkgs.k8s.io 源）或同左二进制 | 同 Ubuntu |
| 装 kubeadm | `yum install -y kubelet kubeadm kubectl --disableexcludes=kubernetes` | `dnf install -y ...` 同上 | `apt install -y kubelet kubeadm kubectl` | 同 Ubuntu |
| 容器运行时 | `yum install -y containerd.io`（Docker 官方源） | `dnf install -y containerd.io` | `apt install -y containerd.io` | 同 Ubuntu |

> **EOL 坑**：CentOS 7 内核 3.10 跑 k8s 1.28+ 需要升级内核或至少关掉 swap 并调 `net.bridge` 参数；Ubuntu/Debian 也要求 `swapoff -a`。如果只是练命令、不想装集群，用 `kind`（单二进制，四家通用）或 `k3s`（一条脚本）更省事。

## 一、先弄懂：调度器在做什么

### 两阶段

```text
过滤（Filter）：不满足硬条件的节点直接排除
  - 资源够不够（requests）
  - 污点能不能容忍
  - 节点选择器/亲和是否匹配
打分（Score）：剩下的节点排序
  - 资源均衡（LeastAllocated）
  - 亲和性权重
  - 拓扑分布
```

### 四组易混概念

| 概念 | 作用对象 | 语义 | 典型场景 |
| --- | --- | --- | --- |
| nodeSelector | Pod → 节点标签 | 硬匹配 | 指定机房/机型 |
| nodeAffinity | Pod → 节点标签 | 硬/软匹配 | 更灵活的选择 |
| taint/toleration | 节点排斥 Pod | 节点说"别来" | 专用节点、维护 |
| podAffinity/AntiAffinity | Pod → Pod | 靠一起/分开 | 缓存就近、打散 |

### QoS 与驱逐

| QoS | 条件 | 驱逐顺序 |
| --- | --- | --- |
| Guaranteed | requests = limits | 最后 |
| Burstable | 部分设置 | 中间 |
| BestEffort | 都没设 | 最先 |

## 二、动手 A：造一个双节点环境

### 第 1 步：kind 三节点（1 控制面 + 2 工作节点）

```bash
cat > kind-3n.yaml <<'YAML'
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
nodes:
  - role: control-plane
  - role: worker
    labels: {disk: ssd, zone: a}
  - role: worker
    labels: {disk: hdd, zone: b}
YAML
kind create cluster --name sched --config kind-3n.yaml --wait 180s
kubectl get nodes --show-labels | head -4
# 预期：3 个节点，worker 带 disk/zone 标签
```

**CentOS 7 替代**：两台机器分别 `curl -sfL https://get.k3s.io | sh -`（server）与 `K3S_URL=... K3S_TOKEN=... sh -`（agent），然后：

```bash
kubectl label node <node2> disk=hdd zone=b
kubectl label node <node1> disk=ssd zone=a
# 预期：节点带上同样两组标签
```

### 第 2 步：确认"默认会乱跑"

```bash
kubectl create deployment any --image=nginx:1.27-alpine --replicas=4
kubectl get pods -o wide | awk '{print $1, $7}'
# 预期：4 个 Pod 分布到两个 worker（不一定均衡）
```

## 三、动手 B：五种手段控制落点

### 第 1 步：nodeSelector（硬匹配）

```bash
cat > ns-ssd.yaml <<'YAML'
apiVersion: v1
kind: Pod
metadata: {name: on-ssd}
spec:
  nodeSelector: {disk: ssd}
  containers: [{name: c, image: nginx:1.27-alpine}]
YAML
kubectl apply -f ns-ssd.yaml
kubectl get pod on-ssd -o wide | awk '{print $1, $7}'
kubectl get node -l disk=ssd -o name
# 预期：Pod 落在带 disk=ssd 的节点上
```

### 第 2 步：nodeAffinity（软硬结合）

```bash
cat > aff.yaml <<'YAML'
apiVersion: v1
kind: Pod
metadata: {name: prefer-zone-a}
spec:
  affinity:
    nodeAffinity:
      requiredDuringSchedulingIgnoredDuringExecution:
        nodeSelectorTerms:
          - matchExpressions:
              - {key: kubernetes.io/os, operator: In, values: [linux]}
      preferredDuringSchedulingIgnoredDuringExecution:
        - weight: 100
          preference:
            matchExpressions:
              - {key: zone, operator: In, values: [a]}
  containers: [{name: c, image: nginx:1.27-alpine}]
YAML
kubectl apply -f aff.yaml
kubectl get pod prefer-zone-a -o wide | awk '{print $1, $7}'
# 预期：落在 zone=a 的节点（软偏好生效）
```

### 第 3 步：taint / toleration（节点拒绝）

```bash
NODE_B=$(kubectl get nodes -l zone=b -o jsonpath='{.items[0].metadata.name}')
kubectl taint node $NODE_B dedicated=db:NoSchedule
kubectl apply -f ns-ssd.yaml --dry-run=client -o yaml | sed 's/on-ssd/on-ssd-2/' | kubectl apply -f -
kubectl get pod on-ssd-2 -o wide | awk '{print $1, $7}'
# 预期：仍调度成功（不在 B 上即可），但若把 nodeSelector 改成 zone=b 就会 Pending

cat > toleration.yaml <<'YAML'
apiVersion: v1
kind: Pod
metadata: {name: tolerate-db}
spec:
  tolerations:
    - {key: dedicated, operator: Equal, value: db, effect: NoSchedule}
  nodeSelector: {zone: b}
  containers: [{name: c, image: nginx:1.27-alpine}]
YAML
kubectl apply -f toleration.yaml
kubectl get pod tolerate-db -o wide | awk '{print $1, $7}'
# 预期：能落在 B 节点（有容忍）
kubectl taint node $NODE_B dedicated=db:NoSchedule-
```

| 效果 | 含义 |
| --- | --- |
| NoSchedule | 新 Pod 不上来，老 Pod 留着 |
| PreferNoSchedule | 尽量不来 |
| NoExecute | 老 Pod 也被赶走 |

### 第 4 步：podAntiAffinity（打散）

```bash
cat > spread.yaml <<'YAML'
apiVersion: apps/v1
kind: Deployment
metadata: {name: spread}
spec:
  replicas: 4
  selector: {matchLabels: {app: spread}}
  template:
    metadata: {labels: {app: spread}}
    spec:
      affinity:
        podAntiAffinity:
          requiredDuringSchedulingIgnoredDuringExecution:
            - labelSelector:
                matchLabels: {app: spread}
              topologyKey: kubernetes.io/hostname
      containers: [{name: c, image: nginx:1.27-alpine}]
YAML
kubectl apply -f spread.yaml
kubectl get pods -l app=spread -o wide | awk '{print $1, $7}' | sort -k2
# 预期：只有 2 个节点 → 2 个 Running + 2 个 Pending（硬打散放不下）
```

```bash
# 改成软打散：允许超配但尽量分散
kubectl patch deploy spread --type=json -p='[{"op":"replace","path":"/spec/template/spec/affinity/podAntiAffinity/requiredDuringSchedulingIgnoredDuringExecution","value":null},{"op":"add","path":"/spec/template/spec/affinity/podAntiAffinity/preferredDuringSchedulingIgnoredDuringExecution","value":[{"weight":100,"podAffinityTerm":{"labelSelector":{"matchLabels":{"app":"spread"}},"topologyKey":"kubernetes.io/hostname"}}]}]'
kubectl rollout status deploy/spread --timeout=120s
kubectl get pods -l app=spread -o wide | awk '{print $1, $7}'
# 预期：4 个都 Running，尽量均分
```

### 第 5 步：拓扑分布（按 zone 均分）

```bash
cat > tsc.yaml <<'YAML'
apiVersion: apps/v1
kind: Deployment
metadata: {name: tsc}
spec:
  replicas: 4
  selector: {matchLabels: {app: tsc}}
  template:
    metadata: {labels: {app: tsc}}
    spec:
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: zone
          whenUnsatisfiable: DoNotSchedule
          labelSelector:
            matchLabels: {app: tsc}
      containers: [{name: c, image: nginx:1.27-alpine}]
YAML
kubectl apply -f tsc.yaml
kubectl get pods -l app=tsc -o wide --no-headers | awk '{print $7}' | sort | uniq -c
# 预期：两个 zone 各 2 个（均衡）
```

### 第 6 步：requests 决定"能不能被调度"

```bash
cat > big.yaml <<'YAML'
apiVersion: v1
kind: Pod
metadata: {name: big}
spec:
  containers:
    - name: c
      image: nginx:1.27-alpine
      resources:
        requests: {cpu: "32", memory: "64Gi"}
YAML
kubectl apply -f big.yaml
sleep 5
kubectl get pod big
kubectl describe pod big | grep -A3 'Events' | head -4
# 预期：Pending，Events 里 Insufficient cpu
kubectl delete pod big
```

## 四、动手 C：调度不理想时怎么查

### 第 1 步：读调度事件

```bash
kubectl get events --field-selector reason=FailedScheduling | tail -3
# 预期：能看到 "0/3 nodes are available: 3 Insufficient cpu" 这类具体原因
```

### 第 2 步：看清节点"还剩多少"

```bash
cat > nodefit.py <<'PY'
import json, subprocess

def sh(c): return subprocess.run(c, shell=True, capture_output=True, text=True).stdout
nodes = json.loads(sh("kubectl get nodes -o json"))
pods = json.loads(sh("kubectl get pods -A -o json --field-selector=status.phase=Running"))

def cpu(v): return float(v[:-1]) if v.endswith('m') else float(v)*1000
def mem(v):
    unit = v[-2:] if v[-2:] in ('Ki','Mi','Gi') else v[-1:]
    return float(v[:-len(unit)]) * {'Ki':1/1024,'Mi':1,'Gi':1024,'K':1/1024/1024,'M':1/1024,'G':1}[unit]

used = {}
for p in pods['items']:
    n = p['spec'].get('nodeName')
    for c in p['spec']['containers']:
        r = (c.get('resources') or {}).get('requests') or {}
        if 'cpu' in r: used[n] = (used.get(n, (0,0))[0] + cpu(r['cpu']), used.get(n,(0,0))[1])
        if 'memory' in r: used[n] = (used.get(n,(0,0))[0], used.get(n,(0,0))[1] + mem(r['memory']))

for n in nodes['items']:
    name = n['metadata']['name']; a = n['status']['allocatable']
    uc, um = used.get(name, (0, 0))
    print(f"{name}: cpu {uc:.0f}m/{cpu(a['cpu']):.0f}m ({(uc/cpu(a['cpu'])):.0%})  mem {um:.0f}Mi/{mem(a['memory']):.0f}Mi ({(um/mem(a['memory'])):.0%})")
PY
python3 nodefit.py
# 预期：每个节点的 requests 水位，找出"看起来空但放不下"的节点
```

| 现象 | 原因 |
| --- | --- |
| 节点 CPU 使用率低但 Pending | requests 已占满（超卖被禁） |
| 只有某节点能放 | 标签/污点/亲和限制 |
| 全部打散不均 | 缺 topologySpread |

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Pod Pending | 资源/污点/亲和 | `FailedScheduling` 事件 |
| 新节点无 Pod | 有污点 | `describe node` 的 Taints |
| 想独占节点 | 没设 taint | 加 `NoSchedule` |
| 副本挤在一台 | 无反亲和 | `podAntiAffinity` |
| 硬反亲和导致 Pending | 节点数 < 副本数 | 改软反亲和 |
| CPU 低但调度失败 | requests 过大 | `nodefit.py` |

## 六、五个坑

1. **用 `nodeSelector` 却拼错标签**
   现象：永远 Pending。
   怎么避免：`kubectl get nodes -l` 先验证。

2. **硬反亲和 + 副本数 > 节点数**
   现象：一半 Pending。
   怎么避免：软反亲和或加节点。

3. **忘了 toleration 要匹配 key/value/effect**
   现象：加了容忍还是不上。
   怎么避免：三要素核对。

4. **requests 写得离谱**
   现象：节点"空着"却调度不上。
   怎么避免：按实测设。

5. **以为 `kubectl top` 低就能调度**
   现象：实际用量低但 requests 满。
   怎么避免：看 allocated，不看 usage。

## 七、本章要点与练习

**要点**

- 调度分过滤与打分，Pending 一定是过滤阶段失败；
- nodeSelector 硬、nodeAffinity 可软可硬；
- taint 是节点拒绝、toleration 是 Pod 请求豁免；
- 打散用反亲和或拓扑分布，硬约束要留余量；
- requests 决定调度，和实际用量是两回事。

**练习**

1. 给 `zone=b` 加 `NoExecute` 污点，观察已有 Pod 被驱逐。
2. 用 `preferredDuringScheduling` 把 `spread` 往 ssd 节点偏。
3. 把 `tsc` 的 `maxSkew` 改成 0，观察是否 Pending。
4. 用 `nodefit.py` 找出最"满"的节点并解释原因。
5. 写一条规则：数据库类 Pod 必须落在带 `disk=ssd` 的节点。
