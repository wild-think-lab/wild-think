---
title: 第 5 章 · 存储：PV、PVC 与 "数据到底存在哪"（手把手）
module: 入门篇
summary: 用"申请-供给-绑定"三个词讲透 PV/PVC/StorageClass，动手做动态供给、静态 PV 与 StatefulSet 专属卷，并把 Pending 的六种原因逐条查清。
minutes: 75
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **集群**：有一个能用的集群（本地 kind / minikube，或云上托管 K8s），`kubectl get nodes` 能看到 `Ready`
- **kubectl**：已配置好 context，`kubectl config current-context` 有输出
- **前置章节**：[第 1 章](/wild-think/learn/kubernetes/01-what-is-kubernetes/) 已用 kind 起过集群

**还没有集群？** 两种方式：

- **本机（推荐练习）**：装 Docker 后 `kind create cluster --name lab`，5 分钟起一个。
- **云上**：用云厂商托管 K8s，把 kubeconfig 放到 `~/.kube/config`。

> 本章命令在 kind 单节点集群上验证；多节点集群的差异会在小节里注明。

## 一、先弄懂：三个对象的关系

类比最直观：

| k8s 对象 | 类比 | 谁创建 |
| --- | --- | --- |
| **PV**（PersistentVolume） | 一块已经存在的磁盘 | 管理员或 StorageClass 自动创建 |
| **PVC**（PersistentVolumeClaim） | 一张"我要 10G 可读写"的申请单 | 应用开发者 |
| **StorageClass** | 供货商（能按单生产盘） | 管理员装一次 |

流程：**PVC 提交申请 → 有 StorageClass 就动态造一块 PV → 绑定 → Pod 挂载**。没有 StorageClass 时，PVC 只能等管理员手工建 PV 来配对。

三个必记字段：

- `accessModes`：`ReadWriteOnce`（单节点读写，简称 RWO）、`ReadOnlyMany`、`ReadWriteMany`（多节点读写，需要 NFS/CephFS 这类支持）；
- `storageClassName`：不写就用默认 SC，写 `""` 表示"不要动态供给，我要静态 PV"；
- `persistentVolumeReclaimPolicy`：`Retain`（保留数据，**生产必须**）、`Delete`（删 PVC 就删盘）、`Recycle`（已废弃）。

## 二、动手 A：动态供给（最常用）

### 第 1 步：确认有默认 StorageClass

```bash
kubectl get sc
# 预期：kind 自带 standard（local-path），名字后带 (default)
```

没有默认 SC 就先标一个：

```bash
kubectl patch sc standard -p '{"metadata":{"annotations":{"storageclass.kubernetes.io/is-default-class":"true"}}}'
```

### 第 2 步：写 PVC

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: data-pvc
spec:
  accessModes: ["ReadWriteOnce"]
  resources:
    requests:
      storage: 1Gi
```

```bash
kubectl apply -f pvc.yaml
kubectl get pvc data-pvc
# 预期：STATUS Bound，VOLUME pvc-xxxx
kubectl get pv
# 预期：自动生成一个 pv，CLAIM 指向 default/data-pvc
```

### 第 3 步：挂进 Pod 并写数据

```yaml
spec:
  containers:
    - name: app
      image: busybox:1.36
      command: ["sh","-c","while true; do date >> /data/tick.log; sleep 5; done"]
      volumeMounts:
        - name: data
          mountPath: /data
  volumes:
    - name: data
      persistentVolumeClaim:
        claimName: data-pvc
```

```bash
kubectl exec deploy/app -- tail -3 /data/tick.log
# 预期：几行时间戳
kubectl delete pod -l app=app
# 等新 Pod 起来
kubectl exec deploy/app -- tail -3 /data/tick.log
# 预期：数据还在 —— 这就是持久化
```

## 三、动手 B：静态 PV（理解绑定规则）

```yaml
apiVersion: v1
kind: PersistentVolume
metadata:
  name: pv-manual
spec:
  capacity: { storage: 2Gi }
  accessModes: ["ReadWriteOnce"]
  persistentVolumeReclaimPolicy: Retain
  storageClassName: manual
  hostPath: { path: /mnt/pv-manual, type: DirectoryOrCreate }
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: pvc-manual
spec:
  accessModes: ["ReadWriteOnce"]
  storageClassName: manual
  resources: { requests: { storage: 2Gi } }
```

```bash
kubectl apply -f pv-manual.yaml
kubectl get pv,pvc
# 预期：两者都 Bound
```

**绑定三条硬规则**：容量 ≥ 申请量、accessModes 包含、storageClassName 相同。任一不满足就 Pending。

## 四、动手 C：StatefulSet 的专属卷

```yaml
volumeClaimTemplates:
  - metadata:
      name: data
    spec:
      accessModes: ["ReadWriteOnce"]
      resources: { requests: { storage: 1Gi } }
```

```bash
kubectl get pvc -l app=db
# 预期：data-db-0、data-db-1 两个独立 PVC
```

**关键差异**：Deployment 多个副本共享一个 PVC（会互相踩）；StatefulSet 用 `volumeClaimTemplates` 给每个副本生成**独立** PVC，删 Pod 不删 PVC。

## 五、动手 D：PVC 一直 Pending 怎么查

```bash
kubectl describe pvc data-pvc | tail -15
# 预期：Events 里写明原因
```

六种原因逐条对：

| Events 里的关键词 | 原因 | 处理 |
| --- | --- | --- |
| `no persistent volumes available` | 没有匹配的 PV/SC | 建 SC 或建对应 PV |
| `waiting for first consumer` | WaitForFirstConsumer 模式，等 Pod | 先把 Pod 调度上去 |
| `storageclass not found` | SC 名字写错 | `kubectl get sc` 核对 |
| `requested storage too large` | 申请量超过 PV 容量 | 调小或加盘 |
| `no access modes` | 模式不支持（如 RWX 用了 local-path） | 换支持 RWX 的存储 |
| `volume is already bound` | 被别的 PVC 占了 | 换名字或扩容 |

## 六、判据表

| 现象 | 含义 | 命令 |
| --- | --- | --- |
| PVC 一直 Pending | 没绑上 PV | `describe pvc` 看 Events |
| Pod 卡 ContainerCreating | 卷挂不上 | `describe pod` 看 FailedMount |
| 数据重启后丢了 | 用了 emptyDir 或容器内路径 | 检查 `volumes` |
| 删除 PVC 数据没了 | 回收策略是 Delete | 改 `Retain` |
| 多副本写同一卷冲突 | Deployment 共享 PVC | 改 StatefulSet + 模板 |
| 磁盘涨满 | local-path 在节点本地盘 | 清理或换网络存储 |

## 七、五个坑

1. **用 `emptyDir` 当持久存储**
   现象：Pod 重建数据清空。
   怎么避免：emptyDir 只用于临时缓存/共享文件。

2. **回收策略留默认 `Delete`**
   现象：误删 PVC 连带数据没了。
   怎么避免：生产 PV 显式 `Retain`，删 PVC 前先确认。

3. **以为 RWO 是"只能一个 Pod 读"**
   现象：同节点多 Pod 挂同一 RWO 卷，行为不确定。
   怎么避免：RWO 语义是"单节点"，跨节点共享要 RWX。

4. **扩容只改 PVC 不改 SC**
   现象：`kubectl edit pvc` 报 forbidden。
   怎么避免：确认 SC `allowVolumeExpansion: true`，再改 PVC 的 requests。

5. **数据卷写在容器可写层**
   现象：镜像变大、Pod 重建即丢。
   怎么避免：所有需要保留的路径都挂卷。

## 八、本章要点与练习

**要点**

- PV 是盘、PVC 是申请单、StorageClass 是供货商。
- 绑定三条件：容量、访问模式、storageClassName。
- 生产回收策略用 `Retain`，`Delete` 会连数据一起删。
- StatefulSet 用 `volumeClaimTemplates` 给每个副本独立卷。
- Pending 一定先 `describe pvc` 看 Events，别猜。

**练习**

1. 动态供给一个 1Gi PVC，写入数据，删 Pod 后验证数据仍在。
2. 手工建 PV + PVC，故意把容量写小，观察 Pending 与 Events 文案。
3. 用 StatefulSet 起 2 副本，验证两个独立 PVC，并测试删 Pod 后数据保留。
4. 把回收策略改成 Delete，删 PVC，观察 PV 是否消失（在实验集群做）。
