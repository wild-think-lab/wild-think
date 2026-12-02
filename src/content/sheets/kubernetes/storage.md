---
title: K8s 存储速查
summary: PV / PVC / StorageClass 三者怎么串起来，挂载不上、卡在 Pending、删不掉时按哪几条查。
group: 容器与 K8s
order: 5
tags: [k8s, 存储, pvc]
---

### 三个对象的关系

先记住一句话：**StorageClass 是"能生产存储的工厂"，PV 是"生产出来的那块盘"，PVC 是"开发提的领用单"，Pod 挂的是 PVC。**

| 对象 | 谁创建 | 作用 |
| --- | --- | --- |
| StorageClass | 管理员 | 声明用哪种后端（CSI 驱动、回收策略、绑定模式） |
| PV | 管理员或 provisioner 自动 | 一块具体的存储卷，集群级资源 |
| PVC | 业务方 | 一份容量与访问模式的申请，命名空间级 |

### 看懂一条 PVC 到底卡在哪

```bash
kubectl get pvc -n app
kubectl describe pvc data-mysql-0 -n app
kubectl get pv
kubectl get storageclass
```

看 `describe` 末尾的 Events，常见三种：

- `waiting for a volume to be created` → StorageClass 的 provisioner 没跑起来，或者 PVC 写的 `storageClassName` 拼错了。
- `no persistent volumes available for this claim` → 用静态 PV，但没有容量/访问模式能对上的 PV。
- `Pod has unbound immediate PersistentVolumeClaims` → Pod 先起来了、PVC 还没绑上，检查 `volumeBindingMode`。

预期：健康状态下 PVC 的 `STATUS` 是 `Bound`，`VOLUME` 一列会指向具体 PV 名。

### 手工建静态 PV

```yaml
apiVersion: v1
kind: PersistentVolume
metadata:
  name: pv-nfs-01
spec:
  capacity:
    storage: 10Gi
  accessModes: [ReadWriteMany]
  persistentVolumeReclaimPolicy: Retain
  nfs:
    server: 10.0.0.20
    path: /data/k8s/pv01
```

```bash
kubectl apply -f pv-nfs-01.yaml
kubectl get pv pv-nfs-01
```

预期：`STATUS` 为 `Available`，`CLAIM` 为空；等有 PVC 绑上后变成 `Bound`。

### 回收策略别选错

- `Delete`：删 PVC 时连后端存储一起删，动态供应的默认值，适合临时数据。
- `Retain`：删 PVC 只留下 PV，数据还在，需要人工清理，适合数据库这类不能误删的。
- `Recycle`：已被官方废弃，不要再选。

改回收策略：

```bash
kubectl patch pv pv-nfs-01 -p '{"spec":{"persistentVolumeReclaimPolicy":"Retain"}}'
```

### 扩容与访问模式

```bash
kubectl patch pvc data-mysql-0 -n app -p '{"spec":{"resources":{"requests":{"storage":"20Gi"}}}}'
```

前提是 StorageClass 的 `allowVolumeExpansion: true`，否则要重建 PVC（先缩 Pod、再删 PVC、保留 PV）。访问模式一次性写死：`ReadWriteOnce`（单节点读写）、`ReadOnlyMany`、`ReadWriteMany`（多节点读写，NFS/CephFS 这类才支持）。

### 排错口诀

1. PVC Pending 先看 `describe` 的事件，再看 StorageClass 是否存在。
2. Pod Pending 且事件是 unbound PVC，先修 PVC，别在 Pod 上折腾。
3. PVC 删不掉，通常是还有 Pod 在挂它：`kubectl get pod -A -o json | Select-String pvc-name`。
4. 数据"看起来丢了"，先确认不是回收策略用了 `Delete`。
