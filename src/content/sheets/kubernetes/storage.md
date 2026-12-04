---
title: K8s 存储速查
summary: 存储三类对象串联，静态 PV 手工创建，回收策略取舍，扩容与访问模式，Pending 与删不掉排障五个坑。
group: 容器与 K8s
order: 5
tags: [k8s, 存储, pvc]
---

### 三个对象的关系

先记住一句话：StorageClass 是"能生产存储的工厂"，PV 是"生产出来的那块盘"，PVC 是"开发提的领用单"，Pod 挂的是 PVC。动态供应时 provisioner 按 StorageClass 自动建 PV；静态场景管理员先建 PV，再等 PVC 绑定。

| 对象 | 谁创建 | 作用 |
| --- | --- | --- |
| StorageClass | 管理员 | 声明后端 CSI 驱动、回收策略、绑定模式 |
| PV | 管理员或 provisioner 自动 | 一块具体存储卷，集群级资源 |
| PVC | 业务方 | 容量与访问模式申请，命名空间级 |
| CSI 驱动 | 集群侧部署 | 对接云盘/NFS 等后端，负责卷创建与挂载 |

PVC 绑定 PV 看容量、访问模式、StorageClass 是否匹配。Pod 通过 `volumes.persistentVolumeClaim` 引用 PVC，不直接挂 PV。理解这层关系后，存储问题沿"Pod → PVC → PV → 后端"逐级定位。

### 看懂一条 PVC 卡在哪

排存储先看 PVC 状态与事件，再看 PV 与 StorageClass 是否存在。

```bash
kubectl get pvc -n app
kubectl describe pvc data-mysql-0 -n app
kubectl get pv
kubectl get storageclass
```

`describe` 末尾 Events 是关键，常见三种：`waiting for a volume to be created` 说明 StorageClass 的 provisioner 没跑起来，或 PVC 写的 `storageClassName` 拼错；`no persistent volumes available for this claim` 是用静态 PV 但没有容量/访问模式能对上的 PV；`Pod has unbound immediate PersistentVolumeClaims` 是 Pod 先起来、PVC 还没绑上，检查绑定模式。

健康状态下 PVC 的 `STATUS` 是 `Bound`，`VOLUME` 一列指向具体 PV 名。Pending 状态不要急着改 Pod，先把 PVC 绑上。

### 手工建静态 PV

静态存储（NFS、本地目录等）由管理员先建 PV，等 PVC 领用。下面是一块 NFS PV 的清单。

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

预期 `STATUS` 为 `Available`、`CLAIM` 为空；有 PVC 绑上后变成 `Bound`。静态 PV 的容量、访问模式要和 PVC 申请对上，匹配不上会一直 Available。NFS 后端要先在节点上可达，目录权限允许容器读写。

### 回收策略别选错

回收策略决定 PVC 删除后后端数据怎么处理，选错可能误删数据库数据。

- `Delete`：删 PVC 时连后端存储一起删，动态供应默认值，适合临时数据。
- `Retain`：删 PVC 只留下 PV，数据还在，需人工清理，适合数据库这类不能误删的。
- `Recycle`：已被官方废弃，不要再选。

```bash
kubectl patch pv pv-nfs-01 -p '{"spec":{"persistentVolumeReclaimPolicy":"Retain"}}'
```

Retain 下 PVC 删除后 PV 变成 Released 状态，不会自动绑新 PVC；要重新使用需人工清理后端数据并重置 PV。数据库、消息队列卷务必用 Retain，临时缓存卷可用 Delete。改回收策略只影响之后的回收动作，不回溯已删除资源。

### 扩容与访问模式

PVC 扩容前提是 StorageClass 允许卷扩容，且后端存储支持。访问模式在创建时写死，事后不能改。

```bash
kubectl patch pvc data-mysql-0 -n app -p '{"spec":{"resources":{"requests":{"storage":"20Gi"}}}}'
```

`allowVolumeExpansion: true` 打开后才能在线扩容；不支持时要重建 PVC（先缩 Pod、删 PVC、保留 PV）。访问模式三种：`ReadWriteOnce` 单节点读写、`ReadOnlyMany` 多节点只读、`ReadWriteMany` 多节点读写，后者只有 NFS、CephFS 这类共享存储支持。扩容后还要确认文件系统在线扩展成功，部分后端需手动扩 FS。

### 常用组合

```bash
# ① PVC Pending：先看事件，再查 StorageClass 与 provisioner
kubectl describe pvc data-mysql-0 -n app
kubectl get storageclass

# ② Pod Pending 且事件是 unbound PVC：先修 PVC，别在 Pod 上折腾
kubectl describe pod <pod> | grep -A5 Events

# ③ PVC 删不掉：查还有谁在挂它
kubectl get pod -A -o json | grep -i data-mysql-0

# ④ 数据"看起来丢了"：先确认回收策略是不是 Delete
kubectl get pv <pv> -o yaml | grep reclaimPolicy

# ⑤ 卷容量不够：确认允许扩容，再 patch PVC
kubectl get sc <sc> -o yaml | grep allowVolumeExpansion
kubectl patch pvc data-mysql-0 -n app -p '{"spec":{"resources":{"requests":{"storage":"20Gi"}}}}'
```

排错顺序固定：PVC Pending 先看 describe 事件，Pod Pending 且报 unbound 先修 PVC；PVC 删不掉通常是 Pod 还挂着；数据丢失先排除回收策略。

### 输出怎么读与判据

`kubectl get pv` 的 `STATUS` 有 Available、Bound、Released、Failed；`kubectl get pvc` 的 `STATUS` 有 Bound、Pending、Lost。Released 是 PV 脱离了 PVC 待人工处理，Lost 是后端卷找不到。

| 现象 | 首查 | 结论方向 |
| --- | --- | --- |
| PVC 一直 Pending | describe 事件与 SC | provisioner 未起或类名拼错 |
| 静态 PV 不绑定 | 容量/访问模式匹配 | 申请与 PV 对不上 |
| 扩容不生效 | allowVolumeExpansion | 存储类未开扩容，需重建 |
| PVC 删不掉 | 挂载它的 Pod | 仍有资源引用，先摘 Pod |
| 后端数据被删 | 回收策略 | 误用 Delete，数据库应 Retain |

### 五个坑

1. **Pod 上反复折腾 PVC 问题**：Pod 事件报 unbound 只是结果，根因在 PVC；先把 PVC 绑成 Bound，Pod 自然起来。
2. **数据库卷用了 Delete 策略**：PVC 一删后端卷一并清掉，不可恢复；有状态数据卷必须 Retain，扩容迁移也按 Retain 流程。
3. **访问模式想事后改**：RWO/RWX 在创建时写死，不能直接变更；要换模式得重建 PVC 与卷。
4. **只扩 PVC 不看文件系统**：后端支持扩容后，部分文件系统不会自动在线扩展，还要确认 FS 容量随之增长，否则申请扩了实际没用上。
5. **静态 PV 容量与申请不匹配**：PVC 申请大于可用 PV 容量会绑不上；建静态 PV 时容量、访问模式、后端路径都要和业务申请对齐，具体 CSI 能力以对应驱动文档为准。
