---
title: 存储运维：扩容、迁移与回收（手把手）
module: 熟练篇
summary: 从"盘扩了 500G，容器里 df 还是原来那么大"讲起，先讲清扩容的三道门（SC 允许、控制器支持、文件系统 resize），再动手用 local-path 与一个手动 PV 走完扩容、迁移、快照与回收四种日常操作，并逐项验收。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：k3s 自带 local-path（**不支持扩容**，正好用来观察"扩不了"）；扩容成功案例用手动 PV + hostPath 演示原理。

| 系统 | 存储类 | 扩容 |
| --- | --- | --- |
| k3s | local-path | 不支持（会报错） |
| kind | standard（hostPath） | 不支持 |
| 云上 | 云盘 CSI | 支持（推荐做真扩容） |
| NFS/Ceph | 视 provisioner | 多数支持 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 单节点集群 | 见第 1 章 |
| local-path | k3s 自带 |
| 10GB 空闲磁盘 | 演示用 |

```bash
kubectl get sc
df -h /var/lib 2>/dev/null | tail -1 || df -h / | tail -1
mkdir -p ~/cn-lab/storops && cd ~/cn-lab/storops
# 预期：能看到 StorageClass；磁盘有余量
```

### 装法与发行版差异（kubectl / helm / kubeadm）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 kubectl/helm | 官方二进制：`curl -LO "https://dl.k8s.io/release/$(curl -sL https://dl.k8s.io/release/stable.txt)/bin/linux/amd64/kubectl"`；helm 用 `get-helm-3` 脚本 | 同左（也可 `dnf install -y kubectl --repo=kubernetes`） | `apt install -y kubectl`（加 pkgs.k8s.io 源）或同左二进制 | 同 Ubuntu |
| 装 kubeadm | `yum install -y kubelet kubeadm kubectl --disableexcludes=kubernetes` | `dnf install -y ...` 同上 | `apt install -y kubelet kubeadm kubectl` | 同 Ubuntu |
| 容器运行时 | `yum install -y containerd.io`（Docker 官方源） | `dnf install -y containerd.io` | `apt install -y containerd.io` | 同 Ubuntu |

> **EOL 坑**：CentOS 7 内核 3.10 跑 k8s 1.28+ 需要升级内核或至少关掉 swap 并调 `net.bridge` 参数；Ubuntu/Debian 也要求 `swapoff -a`。如果只是练命令、不想装集群，用 `kind`（单二进制，四家通用）或 `k3s`（一条脚本）更省事。

## 一、先弄懂：扩容的三道门

### 三道门

```text
1 SC 允许：allowVolumeExpansion: true
2 后端支持：云盘/CSI 能在线扩
3 文件系统：resize2fs/xfs_growfs 真的执行了
```

| 卡在哪 | 现象 |
| --- | --- |
| 门 1 | `persistentvolumeclaims "x" is forbidden: only dynamically provisioned pvc can be resized and the storageclass that provisions the pvc must support resize` |
| 门 2 | PVC 一直 Resizing |
| 门 3 | PVC 是 2Gi，`df` 还是 1Gi |

### 三种访问模式与迁移限制

| 模式 | 能否跨节点挂 |
| --- | --- |
| RWO | 不能（同节点才行） |
| RWX | 能 |
| ROX | 能（只读） |

### 回收策略

| 策略 | 删 PVC 后 PV |
| --- | --- |
| Delete | 一起删 |
| Retain | 保留（需手动清理） |
| Recycle | 已废弃 |

## 二、动手 A：先看"扩不了"长什么样

### 第 1 步：建 PVC 并塞点数据

```bash
cat > pvc.yaml <<'YAML'
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: app-data}
spec:
  accessModes: [ReadWriteOnce]
  resources: {requests: {storage: 1Gi}}
YAML
kubectl apply -f pvc.yaml
kubectl get pvc app-data
cat > pod.yaml <<'YAML'
apiVersion: v1
kind: Pod
metadata: {name: app}
spec:
  containers:
    - name: c
      image: busybox:1.36
      command: ["sh", "-c", "echo hello > /data/keep.txt && sleep 3600"]
      volumeMounts: [{name: v, mountPath: /data}]
  volumes:
    - name: v
      persistentVolumeClaim: {claimName: app-data}
YAML
kubectl apply -f pod.yaml
kubectl wait --for=condition=Ready pod/app --timeout=120s
kubectl exec app -- df -h /data | tail -1
# 预期：能写文件，容量 1G 左右
```

### 第 2 步：尝试扩容

```bash
kubectl patch pvc app-data -p '{"spec":{"resources":{"requests":{"storage":"2Gi"}}}}'
sleep 10
kubectl get pvc app-data
kubectl describe pvc app-data | grep -A3 -i 'condition\|resize' | head -6
# 预期：local-path 不支持 → 报错或条件里提示（这就是"门 1"没过）
```

### 第 3 步：确认 SC 的开关

```bash
kubectl get sc -o jsonpath='{range .items[*]}{.metadata.name}{" allowExpansion="}{.allowVolumeExpansion}{"\n"}{end}'
# 预期：local-path 的 allowExpansion 为空/false
```

## 三、动手 B：手动 PV 走完一次真扩容原理

### 第 1 步：造一个手动 PV（模拟云盘）

```bash
mkdir -p /tmp/pv1
cat > pv.yaml <<'YAML'
apiVersion: v1
kind: PersistentVolume
metadata: {name: pv-manual}
spec:
  capacity: {storage: 1Gi}
  accessModes: [ReadWriteOnce]
  persistentVolumeReclaimPolicy: Retain
  storageClassName: manual
  hostPath: {path: /tmp/pv1}
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: manual-data}
spec:
  storageClassName: manual
  accessModes: [ReadWriteOnce]
  resources: {requests: {storage: 1Gi}}
YAML
kubectl apply -f pv.yaml
kubectl get pv,pvc | grep -E 'pv-manual|manual-data'
# 预期：Bound（手动 PV 匹配上）
```

### 第 2 步：扩容的手工三步（原理）

```bash
# ① 放大 PV 容量
kubectl patch pv pv-manual -p '{"spec":{"capacity":{"storage":"2Gi"}}}'
# ② 放大 PVC 请求
kubectl patch pvc manual-data -p '{"spec":{"resources":{"requests":{"storage":"2Gi"}}}}'
# ③ 实际文件系统（hostPath 无 FS 层，这里演示逻辑）
kubectl get pv pv-manual -o jsonpath='{.spec.capacity.storage}'; echo
kubectl get pvc manual-data -o jsonpath='{.spec.resources.requests.storage}'; echo
# 预期：PV 与 PVC 都是 2Gi（真实云盘还需 CSI 执行 resize + 文件系统扩容）
```

| 步骤 | 谁做 |
| --- | --- |
| 改容量声明 | 你/SC |
| 后端扩盘 | CSI/云厂商 |
| 文件系统扩容 | kubelet 调 resize2fs |

### 第 3 步：验证数据没丢

```bash
kubectl exec app -- cat /data/keep.txt
# 预期：hello（扩容不动数据）
```

## 四、动手 C：迁移、快照与回收

### 第 1 步：迁移（换 PVC）

```bash
cat > pvc2.yaml <<'YAML'
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: app-data-2}
spec:
  accessModes: [ReadWriteOnce]
  resources: {requests: {storage: 1Gi}}
YAML
kubectl apply -f pvc2.yaml
kubectl run migrate --image=busybox:1.36 --restart=Never --overrides='
{"spec":{"containers":[{"name":"c","image":"busybox:1.36","command":["sh","-c","sleep 60"],
"volumeMounts":[{"name":"a","mountPath":"/src"},{"name":"b","mountPath":"/dst"}]}],
"volumes":[{"name":"a","persistentVolumeClaim":{"claimName":"app-data"}},
{"name":"b","persistentVolumeClaim":{"claimName":"app-data-2"}}]}}'
kubectl wait --for=condition=Ready pod/migrate --timeout=120s
kubectl exec migrate -- sh -c 'cp -a /src/. /dst/ && ls -l /dst'
# 预期：keep.txt 被复制到新卷
```

| 迁移方式 | 适用 |
| --- | --- |
| 停写 → 复制 → 切 PVC | 小数据 |
| 快照 → 新卷 | 大数据、云盘 |
| CSI 克隆 | 支持 Clone 的 SC |

### 第 2 步：快照（SC 支持时）

```bash
cat > snap.yaml <<'YAML'
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshot
metadata: {name: app-snap}
spec:
  volumeSnapshotClassName: csi-snapclass
  source: {persistentVolumeClaimName: app-data}
YAML
kubectl apply -f snap.yaml 2>&1 | tail -2
kubectl get volumesnapshot 2>/dev/null | head -3
# 预期：无 CSI 快照类时创建失败（提示 snapshot controller 未装），属正常
```

### 第 3 步：回收与"删了还在"

```bash
kubectl delete pod app
kubectl delete pvc app-data
kubectl get pv | head -3
ls /tmp/pv1 2>/dev/null | head -3
# 预期：Retain 策略下 PV 变 Released，数据目录还在（要手动清理）
```

```bash
# 手动清理 Released 的 PV
kubectl delete pv pv-manual
kubectl delete pvc manual-data 2>/dev/null
# 预期：PV 删除后（hostPath 数据仍在磁盘，需自行 rm）
```

| 策略 | 适合 |
| --- | --- |
| Delete | 测试环境 |
| Retain | 生产（防误删） |

### 第 4 步：五个"扩了没变"的原因

| 原因 | 判据 |
| --- | --- |
| SC 未开 allowVolumeExpansion | describe pvc 报 forbidden |
| CSI 不支持在线扩 | PVC Resizing 卡住 |
| 文件系统未 resize | `df` 小于 PVC |
| 用了 subPath 挂载 | 挂载点不变 |
| 扩的是 PVC 不是 PV | PV 容量没变 |

```bash
kubectl exec migrate -- df -h /dst 2>/dev/null | tail -1 || echo "Pod 已删除，重建后再看"
# 预期：能看到文件系统真实容量
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 扩容报 forbidden | SC 不允许 | `get sc -o yaml` |
| PVC Resizing 卡住 | CSI 不支持/后端失败 | `describe pvc` 事件 |
| `df` 没变 | 文件系统未 resize | 重启 Pod 或看 kubelet 日志 |
| PV Released 不消失 | Retain | 手动清理 |
| 迁移后数据缺 | 没停写 | 停写再复制 |
| 新 Pod 挂不上 | RWO 被占 | 先删旧 Pod |

## 六、五个坑

1. **以为 PVC 改了数字就变大**
   现象：`df` 不变。
   怎么避免：确认三道门都过。

2. **用 local-path 做生产存储**
   现象：节点挂了数据没了。
   怎么避免：网络存储 + 快照。

3. **Retain 忘了清理**
   现象：PV 越积越多。
   怎么避免：定期巡检 Released。

4. **扩容时不看应用**
   现象：数据库不认识新空间。
   怎么避免：扩容后重启或让应用重读。

5. **迁移不停写**
   现象：复制期间数据不一致。
   怎么避免：停写/只读窗口。

## 七、本章要点与练习

**要点**

- 扩容要过"SC 允许、后端支持、文件系统 resize"三道门；
- local-path 不支持扩容，正好用来认识报错；
- PV 与 PVC 的容量声明要同时放大；
- 迁移优先停写 + 快照，不要边写边拷；
- Retain 是生产默认，但要有清理流程。

**练习**

1. 给 local-path 加 `allowVolumeExpansion: true`，再试扩容，记录结果。
2. 用手动 PV 把容量从 1Gi 改到 3Gi，验证 PVC 同步。
3. 用 `cp -a` 迁移后校验文件 md5 一致。
4. 删掉一个 Retain 的 PVC，观察 PV 状态变化。
5. 写一条巡检脚本：列出所有 Released 的 PV。
