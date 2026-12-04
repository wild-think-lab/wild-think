---
title: 第 5 章 · 存储：PV、PVC、StorageClass 与 StatefulSet
module: 入门篇
summary: 讲清 PV、PVC、StorageClass 绑定流程与回收策略，会挂持久卷判断数据去向。
minutes: 35
---

## 一、先弄懂它是什么

把集群存储想成快递柜：应用只填一张取件申请单，柜场管理员（或驱动）按单子分配柜子、装好锁，应用不用管背后是硬盘还是网络盘。应用搬走后东西还在不在，取决于回收规则，而不是应用删没删。Kubernetes 存储用 PV、PVC、StorageClass 三层抽象，把申请容量和落地存储分开，Pod 只认 PVC，不关心后端是云盘还是 NFS。本章讲卷的申请、绑定、挂载与回收；数据备份、主从复制和高可用不在本章范围。

### 三层抽象各管什么

PV 是已落地的存储资源，由管理员或存储驱动提供。PVC 是用户申请单，写明容量、访问模式和存储类。StorageClass 是申请单模板，指定驱动、回收策略和绑定时机。动态供给下不用手工建 PV，驱动看到 PVC 自动创建并绑定；Pod 在 volumes 引用 PVC、在 volumeMounts 指定挂载路径。

### 绑定流程与 Bound/Pending 判读

提交 PVC 后按申请单匹配或创建 PV，Pending 变 Bound 才算成功。Bound 只表示绑定成功，不代表后端可达、权限正确或空间充足，真正写数据前要进容器读写一次。一直 Pending 时 describe pvc 看 Events：类名不存在、容量不足、没有匹配 PV 三类常见；storageclass not found 是类名填错，mount volume failed 是后端不可达或卷被占用。

### 访问模式的实际含义

RWO 单节点读写、ROX 多节点只读、RWX 多节点读写。RWO 限制的是节点不是 Pod，同节点多 Pod 可共用，跨节点不行；两副本调度到不同节点挂同一 RWO 卷会冲突，第二个挂载失败。跨节点共享写只能选 RWX 后端，访问模式要和后端能力匹配，PVC 写 RWX 而后端是云盘也挂不上。

### WaitForFirstConsumer 延迟绑定

Immediate 在 PVC 创建时就供给绑定；WaitForFirstConsumer 延迟到有 Pod 使用该 PVC 时才绑定，调度器先把 Pod 放到节点，再在该节点可用区供给卷。多可用区集群里云盘卷必须落在 Pod 所在区，延迟绑定避免卷建在别的区导致跨区挂不上。

### StatefulSet 与稳定标识

StatefulSet 通过 volumeClaimTemplates 为 web-0、web-1 各生成专属 PVC，命名规则是模板名-副本名，卷跟着副本走，重建后仍挂回原来那块卷。StatefulSet 只管调度与挂载，副本间数据复制要应用自己完成。Deployment 多副本挂同一 RWO 卷会冲突，有状态服务改用 StatefulSet 配独立卷。

### 扩容与回收策略

回收策略：Delete 连带删除后端卷，Retain 保留待人工处理，早期 Recycle 手动清理现已弃用。Retain 时 PVC 删除后 PV 进入 Released，数据仍在；核心数据选 Retain，删 PVC 后人工核对再清理。扩容 PVC 需 StorageClass 开启 allowVolumeExpansion 且后端支持在线扩。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| PV | 已落地的存储资源，由管理员或存储驱动提供 |
| PVC | 用户申请单，写明容量、访问模式和存储类 |
| StorageClass | 申请单模板，指定驱动、回收策略和绑定时机 |
| 访问模式 | RWO 单节点读写、ROX 多节点只读、RWX 多节点读写 |
| 回收策略 | Delete 连带删除，Retain 保留待人工处理 |
| 动态供给 | 不用手工建 PV，驱动看到 PVC 自动创建并绑定 |
| volumeClaimTemplates | StatefulSet 模板段，为每个副本自动生成专属 PVC |

合格存储使用与凭经验挂卷的差别在三层理解、状态判读、访问模式、延迟绑定与回收认知：

- 合格：先确认存储类，读懂 Bound/Pending，访问模式匹配后端，有状态用 StatefulSet 独立卷，核心数据 Retain。
- 不合格：RWO 当成只能一个 Pod 用，以为删 PVC 数据一定没了，Deployment 多副本挂同一 PV，挂载名对不上，Bound 就以为存储没问题。

**底线：Pod 只认 PVC；Pending 读 Events 三类原因；RWO 限节点不限 Pod；多区用延迟绑定；StatefulSet 每副本独立卷；核心数据 Retain 人工核对再清理。**

## 二、动手：申请一块持久化存储并挂进 Pod

1. 先确认集群里有哪些存储类可用：

写 PVC 之前必须知道有哪些 StorageClass 可选；类名填错，PVC 一直卡在 Pending。

```bash
kubectl get storageclass
# 预期：列出可用存储类及默认标记；表为空说明没有可动态供给的驱动
```

命令提示找不到资源或连不上服务器时，先确认 kubectl 上下文指向目标集群。

2. 写一份 PVC 并提交，观察绑定过程：

提交后状态从 Pending 变 Bound，才算申请成功。

```yaml
# pvc-app.yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: app-data}
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: fast-ssd
  resources: {requests: {storage: 20Gi}}
```

apply 后 get pvc app-data，STATUS 由 Pending 变 Bound，VOLUME 列出现自动生成的 PV 名。

一直 Pending 时 describe pvc 看 Events 是类名不存在、容量不足还是没有匹配 PV。

3. 把 PVC 挂进 Deployment，验证删 Pod 后数据还在：

PVC 本身不进容器，必须在 volumes 引用、在 volumeMounts 指定挂载路径。

```yaml
# deploy-app.yaml
apiVersion: apps/v1
kind: Deployment
metadata: {name: app}
spec:
  replicas: 1
  selector: {matchLabels: {app: app}}
  template:
    metadata: {labels: {app: app}}
    spec:
      containers:
      - name: app
        image: registry.example.com/app:v1
        volumeMounts: [{name: data, mountPath: /var/lib/app}]
      volumes: [{name: data, persistentVolumeClaim: {claimName: app-data}}]
```

```bash
kubectl exec -it deploy-app -- sh
# 预期：进容器向 /var/lib/app/hello 写入一行后 exit；delete pod 后新 Pod 再 ls，文件仍在
```

新容器文件不见了，先核对 volumes.name 与 volumeMounts.name 是否逐字一致；名字对不上时挂载路径下是空目录。

4. 用 StatefulSet 给每个副本分一块独立卷：

volumeClaimTemplates 为 web-0、web-1 各生成专属 PVC，卷跟着副本走。

```yaml
# sts-web.yaml
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: web}
spec:
  serviceName: web-headless
  replicas: 2
  selector: {matchLabels: {app: web}}
  template:
    metadata: {labels: {app: web}}
    spec:
      containers:
      - name: web
        image: registry.example.com/app:v1
        volumeMounts: [{name: data, mountPath: /var/lib/app}]
  volumeClaimTemplates:
  - metadata: {name: data}
    spec:
      accessModes: [ReadWriteOnce]
      storageClassName: fast-ssd
      resources: {requests: {storage: 10Gi}}
```

apply 后 get pvc 看到 data-web-0、data-web-1 两个 PVC，分别绑定两个副本。

PVC 仍 Pending，回 Step 2 的 Events 排查；StatefulSet 只管调度与挂载，副本间数据复制要应用自己完成。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| PVC 一直是 Pending | 没有匹配 PV、StorageClass 名写错或容量不足 | describe pvc 看 Events，再 get storageclass 核对类名 |
| Events 报 storageclass not found | storageClassName 填了不存在的类 | get storageclass 列出真实类名，改回正确取值 |
| Pod 卡 ContainerCreating，mount volume failed | 后端存储不可达，或卷被别的节点占用 | describe pod 看挂载事件，get pv 查后端状态 |
| 两个副本挂同一卷报 RWO 冲突 | 访问模式 RWO，跨节点不能同时读写 | 改用 RWX 后端，或确认两副本调度到同一节点 |
| Pod 删除后文件不见了 | 用的是 emptyDir，或持久卷根本没挂上 | get pod -o jsonpath 核对是否引用 PVC |
| PVC 删了后端数据还留磁盘上 | 回收策略 Retain，PV 进入 Released | get pv 找 Released 卷，备份确认后手工清理 |
| 扩容 PVC 后容量没变化 | SC 未开 allowVolumeExpansion，或后端不支持在线扩 | describe sc 查允许扩容标记，再看 PV 事件 |

## 四、五个坑

1. **把 RWO 当成只能一个 Pod 用**
   现象：第二个副本挂载失败。
   原因：RWO 限制的是节点而不是 Pod，同节点多 Pod 可共用，跨节点不行。
   怎么避免：跨节点共享写只能选 RWX 后端，先确认副本调度位置。

2. **以为删了 PVC 数据就一定没了**
   现象：核心数据被误删，或磁盘残留一堆旧卷。
   原因：Retain 策略下 PVC 删除后 PV 与后端数据仍保留，Delete 才连带删卷。
   怎么避免：核心数据选 Retain，删 PVC 后人工核对再清理。

3. **Deployment 给多副本挂同一块 PV**
   现象：副本重启漂移到另一节点后挂载失败。
   原因：RWO 卷不允许跨节点多副本同时写。
   怎么避免：有状态、需稳定身份的服务改用 StatefulSet，配 volumeClaimTemplates 给独立卷。

4. **volumeMounts 与 volumes 名字对不上**
   现象：容器启动后挂载路径下是空目录，文件像莫名丢失。
   原因：两处名字必须逐字一致，写错时卷没挂进路径。
   怎么避免：对照 Deployment 的 spec 核对两个 name 字段。

5. **只看 PVC Bound 就以为存储没问题**
   现象：NFS 断开、云盘被占用在 Bound 之后才暴露。
   原因：Bound 只表示绑定成功，不代表后端可达、权限正确或空间充足。
   怎么避免：真正写数据前进容器实际写入并读取一次。

## 五、检查清单

```text
[ ] 能说清 PV、PVC、StorageClass 各管什么，Pod 只认 PVC
[ ] 会写一份完整可 apply 的 PVC，能看懂 Pending 与 Bound 两种状态
[ ] 知道 RWO、ROX、RWX 差别，能判断多副本该不该共享一卷
[ ] 会在 Deployment 里把 PVC 挂进容器，volumes 与 volumeMounts 名字一致
[ ] 认识 StatefulSet 的 volumeClaimTemplates，能说出副本与 PVC 对应关系
[ ] 会用 describe pvc 的 Events 段定位 Pending 原因
[ ] 知道 Delete 与 Retain 回收策略后果，核心数据选 Retain
[ ] 理解 WaitForFirstConsumer 延迟绑定适用的多可用区场景
[ ] 知道 Bound 不等于后端可达，挂卷后实际写入读取验证一次
[ ] 扩容前确认 StorageClass 开启允许扩容且后端支持在线扩
```
