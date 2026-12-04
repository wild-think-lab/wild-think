---
title: PV、PVC 与 StorageClass：K8s 存储到底怎么配
description: 静态与动态供给，存储类供应器回收绑定模式，访问模式真实含义，绑定失败四类原因，扩容与有状态卷模板。
date: 2024-01-05
tags: [Kubernetes,存储,Ceph]
---

### 起因：申请了存储，PVC 一直 Pending，不知道卡在哪一层

在 K8s 里给有状态应用挂盘，常见卡点是 PVC 长时间 Pending：卷没绑上，Pod 也就起不来。排障前先分清 PV、PVC、StorageClass 各管什么：PV 是实际存储资源，PVC 是存储申请，StorageClass 描述动态卷供给。这篇讲静态与动态供给、存储类参数、访问模式含义、绑定失败四类原因，以及扩容与 StatefulSet 卷模板；后端架构另文展开，本篇聚焦 K8s 存储对象怎么配。

### PV、PVC 与 StorageClass 的分工

PV（PersistentVolume）是集群中已存在或被供给出来的存储资源对象，记录容量、访问模式、后端类型与回收策略。PVC（PersistentVolumeClaim）是用户的申请：要多大容量、什么访问模式、用哪个存储类。控制器把 PVC 与满足条件的 PV 绑定，Pod 引用 PVC 使用卷。StorageClass 把一类后端存储抽象成可动态创建卷的模板，省去为每个卷手工建 PV。

```yaml
# PVC 申请示例
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: data-pvc
spec:
  accessModes:
    - ReadWriteOnce
  resources:
    requests:
      storage: 10Gi
  storageClassName: ceph-sc
```

三者关系是：StorageClass 决定怎么自动造 PV，PVC 提出需求，PV 承载实际存储。理解分工后，PVC Pending 就能按"有没有匹配 PV、动态供给是否成功、条件是否满足"逐层排查。

### 静态供给与动态供给

静态供给由管理员预先创建 PV，PVC 申请时从已有 PV 中匹配绑定。适合容量固定、后端卷提前规划的场景，缺点是每块盘都要手工建对象。动态供给下，PVC 指定 StorageClass，控制器按存储类自动调用后端创建卷并生成对应 PV，无需手工预建。现代集群优先动态供给，静态 PV 多用于兼容遗留存储或特殊配额场景。

静态绑定要求 PV 容量不小于 PVC 申请、访问模式兼容、存储类一致；动态绑定则看后端能否成功创建卷。两种方式的绑定条件不同，排障时先确认走的是哪条路。

### StorageClass 关键参数

StorageClass 里最常调的三个参数：`provisioner` 指定后端供应插件，决定调用哪个存储系统建卷；`reclaimPolicy` 是回收策略，`Retain` 保留卷与数据供人工处理，`Delete` 在 PVC 删除时回收后端卷；`volumeBindingMode` 控制绑定时机，`Immediate` 立即绑定，`WaitForFirstConsumer` 等 Pod 调度后再按节点拓扑绑定，适合有地域或节点亲和要求的存储。

```yaml
# StorageClass 示意（供应插件与回收策略）
apiVersion: storage.k8s.io/v1
kind: StorageClass
provisioner: cephfs.csi.ceph.com
reclaimPolicy: Delete
volumeBindingMode: WaitForFirstConsumer
```

回收策略直接关系数据安全：用 Delete 的存储类，PVC 删除后后端卷可能被自动清掉；重要数据场景选 Retain，人工备份后再清理。绑定模式影响多可用区部署，跨区存储若过早绑定到错误节点域，会造成后续调度受限。

### accessModes 的真实含义

访问模式常被误解成文件锁。`RWO`（ReadWriteOnce）表示卷同一时刻可被一个节点挂载读写，并不是应用层文件锁；`ROX` 只读多节点，`RWX` 多节点读写。是否支持多节点挂载取决于后端存储能力，NFS、CephFS 这类共享文件系统可做 RWX，块存储通常只能 RWO。RWO 下两个 Pod 即使在同一节点，也要由存储与文件系统决定能否共享挂载。

| 访问模式 | 挂载能力 | 典型后端或约束 |
| --- | --- | --- |
| RWO | 单节点读写 | 块存储、本地盘 |
| ROX | 多节点只读 | 共享文件系统、只读导出 |
| RWX | 多节点读写 | NFS、CephFS、GlusterFS |
| 共享约束 | 多副本共享须后端支持 | 块存储无法提供 RWX |

申请访问模式要和后端能力匹配：块存储申请 RWX 永远绑不上。需要多副本共享数据时，先确认后端是共享文件系统，再选对应模式，而不是只在 PVC 上改字段。

### PVC 绑定失败的四类原因

PVC Pending 常见四类原因。一是容量不足：没有 PV 满足申请大小，或动态后端剩余空间不够。二是条件不匹配：访问模式、存储类、节点拓扑与可用 PV 对不上。三是动态供给失败：后端插件凭据、权限或后端集群异常，卷创建报错。四是绑定模式等待：`WaitForFirstConsumer` 下还没有 Pod 触发调度，PVC 暂时未绑属正常。

```bash
# 查看 PVC 状态与事件
kubectl get pvc
kubectl describe pvc <pvc>
```

describe 事件区会给出未绑定的直接原因：无可用卷、供给失败、等待消费者等。按事件指向核对容量、模式、存储类与后端日志，而不是反复重建 PVC。静态场景检查已有 PV 是否被占用、容量与模式是否匹配；动态场景查后端创建卷的错误记录。

绑定失败还要核对命名空间：PVC 与 StorageClass、后端插件配置必须在同一可访问范围内，跨空间引用会找不到供给器。节点拓扑约束下，等待消费者模式的 PVC 要等 Pod 被调度到符合条件的节点后才绑定，若 Pod 一直调度不出去，PVC 也会保持 Pending，这时要回头查节点资源与亲和规则。

存储回收策略直接影响数据安全：Retain 下 PVC 删除后卷仍保留，需人工备份清理；Delete 则随 PVC 自动回收后端卷。有状态数据不要默认使用 Delete，重要卷在删除前确认已有备份。扩容时先确认存储类支持扩容、文件系统类型可在线增长，再调整 PVC 申请值；缩容不受支持，容量规划要在申请时留足余量。

### 扩容与 StatefulSet 卷模板

支持扩容的存储类可在 PVC 上调大申请容量，控制器扩展后端卷与文件系统；前提是存储类与后端允许扩容，且文件系统支持在线增长。缩容通常不被支持，PVC 容量只能往上调，申请时按余量规划。StatefulSet 用 `volumeClaimTemplates` 为每个副本自动生成 PVC，副本编号与卷一一对应，扩缩容时卷随之增删，适合数据库等每实例独立存储的场景。

```yaml
# StatefulSet 卷模板片段
volumeClaimTemplates:
  - metadata:
      name: data
    spec:
      accessModes: [ "ReadWriteOnce" ]
      resources:
        requests:
          storage: 20Gi
```

扩容前备份数据，确认文件系统类型支持在线增长；模板生成的 PVC 命名与副本绑定，删除副本时注意回收策略，避免数据随卷误删。有状态服务选存储类时，把回收策略、扩容能力与访问模式一起评估，再落地到 StatefulSet 模板。

### 本章要点

- PV 承载实际存储，PVC 是申请，StorageClass 是动态造卷模板；排障按匹配 PV、供给成功、条件满足逐层看。
- 静态供给预建 PV 手工匹配，动态供给按存储类自动建卷；现代集群优先动态，静态用于遗留与配额场景。
- provisioner 定后端插件，reclaimPolicy 定保留或删除，volumeBindingMode 定立即绑定还是等消费者调度后绑定。
- accessModes 是挂载能力而非文件锁；RWO 单节点、RWX 多节点，能力取决于后端存储，块存储申请 RWX 绑不上。
- PVC Pending 四类原因：容量不足、条件不匹配、动态供给失败、等待消费者触发；以 describe 事件为准。
- 扩容受存储类与文件系统支持，缩容一般不可行；StatefulSet 用卷模板为每副本生成独立 PVC，注意回收策略。
