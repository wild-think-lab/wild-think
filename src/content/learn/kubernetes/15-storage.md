---
title: 第 15 章 · 存储实战：PV / PVC / StorageClass 与有状态服务（手把手）
module: 进阶篇
summary: 从"Pod 删了数据就没了"讲起，先手工造 PV/PVC 看清绑定规则，再装动态供给，然后用 StatefulSet 跑有状态服务、演练扩容与快照恢复。
minutes: 120
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| 集群 | 可用，≥ 2 个节点 | StatefulSet 调度需要 |
| kubectl | 可用 | cluster-admin（要建 PV/SC） |
| 节点目录 | 能写 `/data/k8s-vol` | 手工 PV 用 hostPath |
| snapshot | 可选，需装 snapshot CRD | 云环境或 CSI 才支持 |

```bash
kubectl get nodes
kubectl get sc
# 预期：节点 Ready；SC 可能为空（本章就是来补这个）
```

**在 kind 集群里做实验**：node 的 hostPath 实际落在容器内，重启 kind 会丢；要保留数据请用 local-path-provisioner。

## 一、先弄懂：四个对象的分工

```
StorageClass（怎么造卷：用哪个插件、什么参数）
    │ 动态创建
    ▼
PV（集群级资源，一块真实存储）
    │ 绑定（按容量 + accessMode + StorageClass 匹配）
    ▼
PVC（命名空间级，用户的"申请单"）
    │ 挂载
    ▼
Pod / StatefulSet
```

| 对象 | 谁创建 | 生命周期 |
| --- | --- | --- |
| StorageClass | 管理员 | 集群级 |
| PV | 管理员（静态）或 provisioner（动态） | 集群级，独立于 Pod |
| PVC | 使用者 | 命名空间级，删 Pod 不影响 |
| Pod | 使用者 | 随时可删 |

**一句话记住**：Pod 是无状态的，数据要靠 PVC 活下去；PVC 被删了数据才真正可能丢。

### 三种访问模式

| 模式 | 简称 | 含义 |
| --- | --- | --- |
| ReadWriteOnce | RWO | 单节点读写（块存储最常见） |
| ReadOnlyMany | ROX | 多节点只读 |
| ReadWriteMany | RWX | 多节点读写（需 NFS/CephFS 等） |

**RWO 不等于"只能一个 Pod"**：是"只能一个**节点**"，同节点多 Pod 可以共用。

### 绑定规则（静态 PV 为什么老是 Pending）

一个 PVC 能绑上某个 PV，必须同时满足：

1. `storageClassName` 相同（含都为空）；
2. `accessModes` 有交集；
3. PV 容量 ≥ PVC 请求；
4. PV 尚未被绑定（除非 PVC 指定 `volumeName` 精确匹配）。

**少于任何一条就 Pending**，`kubectl describe pvc` 的事件里会写清楚。

## 二、动手 A：手工造 PV 和 PVC，看清绑定

### 第 1 步：在节点上建目录

```bash
# 在每个节点执行
sudo mkdir -p /data/k8s-vol/pv-demo
sudo chmod 777 /data/k8s-vol/pv-demo
```

### 第 2 步：写 PV

```bash
cat > pv-demo.yaml <<'EOF'
apiVersion: v1
kind: PersistentVolume
metadata:
  name: pv-demo
spec:
  capacity:
    storage: 1Gi
  accessModes: ["ReadWriteOnce"]
  persistentVolumeReclaimPolicy: Retain
  storageClassName: manual
  hostPath:
    path: /data/k8s-vol/pv-demo
    type: DirectoryOrCreate
EOF

kubectl apply -f pv-demo.yaml
kubectl get pv
# 预期：pv-demo 1Gi RWO Available manual
```

**`reclaimPolicy` 三选一**：

| 策略 | 删 PVC 后 |
| --- | --- |
| `Retain` | PV 保留，数据在，需手工清理（生产推荐） |
| `Delete` | PV 与后端存储一起删（动态供给默认） |
| `Recycle` | 已废弃 |

### 第 3 步：写 PVC 并观察绑定

```bash
cat > pvc-demo.yaml <<'EOF'
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: pvc-demo
spec:
  accessModes: ["ReadWriteOnce"]
  storageClassName: manual
  resources:
    requests:
      storage: 512Mi
EOF

kubectl apply -f pvc-demo.yaml
kubectl get pvc pvc-demo
# 预期：STATUS 从 Pending 变 Bound（几秒内）
kubectl get pv pv-demo
# 预期：STATUS Bound，CLAIM 列显示 default/pvc-demo
```

**故意制造 Pending，把规则验证一遍：**

```bash
# 改 storageClassName 为 manual2（没有对应 PV）
sed 's/manual$/manual2/' pvc-demo.yaml | sed 's/name: pvc-demo/name: pvc-bad/' | kubectl apply -f -
kubectl describe pvc pvc-bad | tail -5
# 预期：no persistent volumes available for this claim and no storage class is set
kubectl delete pvc pvc-bad
```

### 第 4 步：挂到 Pod 里写数据

```bash
cat > pod-pv.yaml <<'EOF'
apiVersion: v1
kind: Pod
metadata:
  name: writer
spec:
  containers:
    - name: app
      image: busybox:1.36
      command: ["sh", "-c", "echo hello-from-pod > /data/out.txt && sleep 3600"]
      volumeMounts:
        - name: vol
          mountPath: /data
  volumes:
    - name: vol
      persistentVolumeClaim:
        claimName: pvc-demo
EOF

kubectl apply -f pod-pv.yaml
sleep 5
kubectl exec writer -- cat /data/out.txt
# 预期：hello-from-pod
```

```bash
# 删 Pod 再建一个新 Pod，数据还在
kubectl delete pod writer
kubectl apply -f pod-pv.yaml
sleep 5
kubectl exec writer -- cat /data/out.txt
# 预期：hello-from-pod（数据没丢）
kubectl delete pod writer
```

**这一步是本章的核心认知**：数据跟着 PVC 走，不跟着 Pod 走。

## 三、动手 B：装动态供给，别再手工造 PV

### 第 1 步：装 local-path-provisioner

```bash
kubectl apply -f https://raw.githubusercontent.com/rancher/local-path-provisioner/v0.0.30/deploy/local-path-storage.yaml
# 预期：namespace/local-path-storage 及一堆资源 created

kubectl -n local-path-storage get pods
# 预期：local-path-provisioner-xxx 1/1 Running
```

```bash
kubectl get sc
# 预期：local-path（没有 default 标记）

kubectl patch storageclass local-path -p '{"metadata":{"annotations":{"storageclass.kubernetes.io/is-default-class":"true"}}}'
kubectl get sc
# 预期：local-path (default)
```

**设成 default 之后**，PVC 不写 `storageClassName` 也会自动用它。

### 第 2 步：动态 PVC 秒变 Bound

```bash
cat > pvc-dynamic.yaml <<'EOF'
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: pvc-dynamic
spec:
  accessModes: ["ReadWriteOnce"]
  resources:
    requests:
      storage: 1Gi
EOF

kubectl apply -f pvc-dynamic.yaml
kubectl get pvc pvc-dynamic
kubectl get pv | grep pvc-dynamic
# 预期：PVC Bound；自动出现 pvc-<uuid> 的 PV
```

**PV 名字是 UUID 是正常的**：动态供给由 provisioner 生成。

### 第 3 步：扩容（不是所有后端都支持）

```bash
kubectl patch pvc pvc-dynamic -p '{"spec":{"resources":{"requests":{"storage":"2Gi"}}}}'
kubectl get pvc pvc-dynamic
# 预期：CAPACITY 变成 2Gi（local-path 支持扩容）
```

**报 `Forbidden: only dynamically provisioned pvc can be resized`**：这个 SC 不支持扩容，需要重建 PVC 迁移数据。

## 四、动手 C：StatefulSet + 快照恢复

### 第 1 步：写一个带稳定标识的 StatefulSet

```bash
cat > sts.yaml <<'EOF'
apiVersion: v1
kind: Service
metadata:
  name: web-hs
spec:
  clusterIP: None
  selector: {app: web-sts}
  ports: [{port: 80, name: http}]
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: web-sts
spec:
  serviceName: web-hs
  replicas: 3
  selector:
    matchLabels: {app: web-sts}
  template:
    metadata:
      labels: {app: web-sts}
    spec:
      containers:
        - name: app
          image: nginx:1.27-alpine
          ports: [{containerPort: 80}]
          volumeMounts:
            - name: data
              mountPath: /usr/share/nginx/html
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes: ["ReadWriteOnce"]
        resources:
          requests:
            storage: 1Gi
EOF

kubectl apply -f sts.yaml
kubectl get pod -l app=web-sts -w
# 预期：web-sts-0 先 Running，再 web-sts-1，再 web-sts-2（有序创建）
```

```bash
kubectl get pvc
# 预期：data-web-sts-0 / 1 / 2 三个 PVC，各自 Bound
```

**StatefulSet 和 Deployment 的三个区别**：

| 特性 | Deployment | StatefulSet |
| --- | --- | --- |
| Pod 名 | 随机后缀 | 固定序号 `-0/-1/-2` |
| 网络标识 | 无 | `pod.svc` 稳定 DNS |
| 存储 | 共享或不持久 | 每个副本独立 PVC |
| 启停顺序 | 并行 | 有序（0→1→2，逆序删） |

### 第 2 步：验证稳定标识与独立存储

```bash
kubectl exec web-sts-0 -- sh -c 'echo "i am 0" > /usr/share/nginx/html/index.html'
kubectl exec web-sts-1 -- sh -c 'echo "i am 1" > /usr/share/nginx/html/index.html'

kubectl run curl --rm -it --image=curlimages/curl --restart=Never -- \
  sh -c 'curl -s http://web-sts-0.web-hs.default.svc.cluster.local/'
# 预期：i am 0

kubectl run curl2 --rm -it --image=curlimages/curl --restart=Never -- \
  sh -c 'curl -s http://web-sts-1.web-hs.default.svc.cluster.local/'
# 预期：i am 1
```

**两个副本数据互不干扰**，这是 `volumeClaimTemplates` 的效果。

### 第 3 步：删 Pod 看数据与顺序

```bash
kubectl delete pod web-sts-1
kubectl get pod -l app=web-sts
# 预期：web-sts-1 重建回来，名字不变

kubectl exec web-sts-1 -- cat /usr/share/nginx/html/index.html
# 预期：i am 1（数据跟着 PVC 回来了）
```

**`kubectl delete sts web-sts` 不会删 PVC**：这是安全设计，要清理得手动删 PVC。

### 第 4 步：快照恢复（有 CSI snapshot 才做）

```bash
# 检查是否支持
kubectl get crd | grep volumesnapshot
# 预期：volumesnapshots.snapshot.storage.k8s.io 存在才继续
```

```bash
cat > snap.yaml <<'EOF'
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshot
metadata:
  name: snap-sts-0
spec:
  volumeSnapshotClassName: csi-hostpath-snapclass
  source:
    persistentVolumeClaimName: data-web-sts-0
EOF

kubectl apply -f snap.yaml
kubectl get volumesnapshot snap-sts-0
# 预期：READYTOUSE 变 true
```

**恢复**：先用快照建新 PVC，再让新 Pod 挂它：

```bash
cat > pvc-restore.yaml <<'EOF'
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: data-restored
spec:
  accessModes: ["ReadWriteOnce"]
  resources:
    requests:
      storage: 1Gi
  dataSource:
    name: snap-sts-0
    kind: VolumeSnapshot
    apiGroup: snapshot.storage.k8s.io
EOF

kubectl apply -f pvc-restore.yaml
kubectl get pvc data-restored
# 预期：Bound，内容与快照时刻一致
```

**没有 snapshot CRD 的集群**：用"起一个 Pod 挂旧 PVC，`tar` 打包到新 PVC"的方式迁移，本质是拷贝数据。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| PVC 一直 Pending（静态） | SC/accessMode/容量不匹配 | `describe pvc` 的 Events |
| PVC Pending（动态） | 没有默认 SC 或 provisioner 没跑 | `get sc`、`get pods -n local-path-storage` |
| Pod `FailedMount` | 节点上没有该路径 / RWO 冲突 | `describe pod`、`get pv` 的 nodeAffinity |
| 删除 PVC 后数据没了 | `reclaimPolicy: Delete` | `get pv -o yaml` |
| StatefulSet 卡在 `-1` 不创建 | `-0` 没 Ready | 有序创建，先修 `-0` |
| 两个 Pod 同时挂 RWO | 跨节点 | 改用 RWX 或把 Pod 调同节点 |
| 扩容报 Forbidden | SC 不支持 resize | `allowVolumeExpansion` |
| 快照一直 Pending | 没有 CSI snapshotter | `get pods -A | grep snapshot` |

## 六、五个坑

1. **以为删 Pod 数据就没了**
   现象：不敢重启，运维僵化。
   怎么避免：数据在 PVC，删 Pod 是安全的；真正危险的是删 PVC。

2. **手工 PV 用 `hostPath` 上生产**
   现象：Pod 换节点后数据"消失"。
   怎么避免：hostPath 只用于单机测试，生产用 CSI/云盘/NFS。

3. **RWO 当成"只能一个 Pod"**
   现象：误以为同节点两个 Pod 不能共用一个 PVC。
   怎么避免：RWO 是节点级，同节点可多 Pod。

4. **随手删 PVC**
   现象：`Delete` 策略下数据瞬间消失。
   怎么避免：生产 SC 用 `Retain`，删前先确认。

5. **StatefulSet 用 Deployment 的思维扩缩**
   现象：缩容后发现"数据丢了"。
   怎么避免：缩容不删 PVC，重新扩回来数据还在；要清理显式删 PVC。

## 七、本章要点与练习

**要点**

- PV 是存储，PVC 是申请单，SC 是造卷方式，Pod 只是使用者；
- 静态绑定要 SC + accessMode + 容量三者匹配；
- `reclaimPolicy: Retain` 是生产默认，`Delete` 要谨慎；
- StatefulSet 提供稳定名字、稳定 DNS、独立 PVC、有序启停；
- 快照恢复要 CSI snapshotter，否则只能拷贝。

**练习**

1. 手工造 PV/PVC，故意让 SC 不匹配复现 Pending，再改对绑定。
2. 装 local-path 并设为 default，验证不写 SC 的 PVC 也能 Bound。
3. 用 StatefulSet 起 3 副本，各写不同内容，通过 `pod.svc` 域名访问验证隔离。
4. 删 `web-sts-1` 并确认数据回来；再删整个 StatefulSet，确认 PVC 还在。
5. 把某个 PVC 从 1Gi 扩到 2Gi，记录是否成功及原因。
