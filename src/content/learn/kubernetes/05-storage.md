---
title: 第 5 章 · 存储：PV、PVC、StorageClass 与 StatefulSet
module: 入门篇
summary: 讲清 PV、PVC、StorageClass 绑定流程与回收策略，会挂持久卷判断数据去向。
minutes: 35
---

## 一、先弄懂它是什么

把集群存储想成快递柜：应用只填一张取件申请单，柜场管理员（或驱动）按单子分配柜子、装好锁，应用不用管柜子摆在哪个房间、背后是硬盘还是网络盘。应用搬走后，柜子里的东西还在不在，取决于回收规则，而不是应用删没删。

一句话定义：Kubernetes 存储用 PV、PVC、StorageClass 三层抽象，把"申请容量"和"落地存储"分开，Pod 只认 PVC，不关心后端是云盘还是 NFS。边界：本章讲卷的申请、绑定、挂载与回收；数据备份、主从复制和数据库高可用不在本章范围，要由应用或 Operator 自己保证。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| PV | PersistentVolume，集群里一块已落地的存储资源，由管理员或存储驱动提供 |
| PVC | PersistentVolumeClaim，用户提交的申请单，写明容量、访问模式和存储类 |
| StorageClass | 申请单模板，指定用哪种驱动、回收策略和绑定时机 |
| 访问模式 | 卷允许被几个节点读写：RWO 单节点读写、ROX 多节点只读、RWX 多节点读写 |
| 回收策略 | PVC 删除后后端数据怎么办：Delete 连带删除，Retain 保留待人工处理，Recycle 是早期手动清理策略，现已基本弃用 |
| 动态供给 | 不用手工建 PV，驱动看到 PVC 后自动创建对应 PV 并绑定 |
| volumeClaimTemplates | StatefulSet 里的模板段，为每个副本自动生成一个专属 PVC |

## 二、动手：申请一块持久化存储并挂进 Pod

**Step 1｜先确认集群里有哪些存储类可用**

为什么：写 PVC 之前必须知道有哪些 StorageClass 可选；类名填错，PVC 会一直卡在 Pending。

```bash
kubectl get storageclass
# 预期：列出可用存储类及默认标记；表为空说明集群没有可动态供给的存储驱动
kubectl get pvc -n default
# 预期：列出现有 PVC；没有输出表示当前命名空间还没申请过卷
```

偏差排查：命令提示找不到资源或连不上服务器时，先确认 `kubectl` 上下文指向目标集群，再往下写 YAML。

**Step 2｜写一份 PVC 并提交，观察绑定过程**

为什么：PVC 是应用和存储之间的申请单；提交后状态从 Pending 变 Bound，才算申请成功。

```yaml
# pvc-app.yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata: { name: app-data }
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: fast-ssd
  resources: { requests: { storage: 20Gi } }
```

```bash
kubectl apply -f pvc-app.yaml
kubectl get pvc app-data
# 预期：STATUS 由 Pending 变为 Bound，VOLUME 列出现自动生成的 PV 名
```

偏差排查：一直 Pending 时执行 `kubectl describe pvc app-data`，看 Events 段是类名不存在、容量不足还是没有匹配的 PV；把 storageClassName 写成不存在的类名，就能在 Events 里看到 storageclass not found 这类失败原因。

**Step 3｜把 PVC 挂进 Deployment，验证删 Pod 后数据还在**

为什么：PVC 本身不进容器，必须在 volumes 里引用、在 volumeMounts 里指定挂载路径；验证数据是否保留，要删一次 Pod 再进新容器查看。

```yaml
# deploy-app.yaml
apiVersion: apps/v1
kind: Deployment
metadata: { name: app }
spec:
  replicas: 1
  selector: { matchLabels: { app: app } }
  template:
    metadata: { labels: { app: app } }
    spec:
      containers:
      - name: app
        image: registry.example.com/app:v1
        volumeMounts: [{ name: data, mountPath: /var/lib/app }]
      volumes: [{ name: data, persistentVolumeClaim: { claimName: app-data } }]
```

```bash
kubectl apply -f deploy-app.yaml
kubectl exec -it deploy-app -- sh
# 预期：进入容器后向 /var/lib/app/hello 写入一行内容，然后 exit 退出
kubectl delete pod -l app=app
# 预期：控制器拉起新 Pod；再进新容器执行 ls -l /var/lib/app/hello，文件仍在
```

偏差排查：新容器里文件不见了，先核对 `volumes.name` 与 `volumeMounts.name` 是否逐字一致；名字对不上时挂载路径下是一个空目录。

**Step 4｜用 StatefulSet 给每个副本分一块独立卷**

为什么：有状态服务需要稳定身份和稳定存储；StatefulSet 通过 volumeClaimTemplates 为 `web-0`、`web-1` 各生成一个专属 PVC，卷跟着副本走。

```yaml
# sts-web.yaml
apiVersion: apps/v1
kind: StatefulSet
metadata: { name: web }
spec:
  serviceName: web-headless
  replicas: 2
  selector: { matchLabels: { app: web } }
  template:
    metadata: { labels: { app: web } }
    spec:
      containers:
      - name: web
        image: registry.example.com/app:v1
        volumeMounts: [{ name: data, mountPath: /var/lib/app }]
  volumeClaimTemplates:
  - metadata: { name: data }
    spec:
      accessModes: [ReadWriteOnce]
      storageClassName: fast-ssd
      resources: { requests: { storage: 10Gi } }
```

```bash
kubectl apply -f sts-web.yaml
kubectl get pvc
# 预期：看到 data-web-0、data-web-1 两个 PVC，分别绑定到两个副本
```

偏差排查：PVC 仍 Pending，回 Step 2 的 Events 排查；StatefulSet 只管调度与挂载，副本之间的数据复制要应用自己完成。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| PVC 状态一直是 Pending | 没有匹配的 PV、StorageClass 名写错或容量不足 | `kubectl describe pvc <名>` 看 Events，再 `kubectl get storageclass` 核对类名 |
| Events 报 storageclass not found | storageClassName 填了集群里不存在的类 | `kubectl get storageclass` 列出真实类名，改回正确取值 |
| Pod 卡在 ContainerCreating，Events 报 mount volume failed | 后端存储不可达，或卷被别的节点占用 | `kubectl describe pod <名>` 看挂载事件；`kubectl get pv <卷名>` 查后端状态 |
| 两个副本挂同一卷报 RWO 冲突 | 访问模式是 RWO，跨节点不能同时读写 | 改用 RWX 后端，或确认两个副本被调度到同一节点 |
| Pod 删除后文件不见了 | 用的是 emptyDir，或持久卷根本没挂上 | `kubectl get pod <名> -o jsonpath='{.spec.volumes}'` 核对是否引用 PVC |
| PVC 删了后端数据还留在磁盘上 | 回收策略是 Retain，PV 进入 Released 状态 | `kubectl get pv` 找 Released 卷，备份确认后再手工清理 |
| 扩容 PVC 后容量没变化 | StorageClass 未开 allowVolumeExpansion，或后端不支持在线扩 | `kubectl describe sc <类名>` 查允许扩容标记，再看 PV 事件 |

## 四、五个坑

1. **把 RWO 当成"只能一个 Pod 用"**：RWO 限制的是节点而不是 Pod，同一节点的多个 Pod 可以共用，跨节点就不行。两个副本被调度到不同节点时挂同一 RWO 卷会冲突，现象是第二个 Pod 挂载失败；需要跨节点共享写，只能选 RWX 后端。
2. **以为删了 PVC 数据就一定没了**：回收策略为 Retain 时，PVC 删除后 PV 与后端数据仍保留；Delete 策略才会连带删除后端卷。不看策略就清理，要么误删核心数据，要么磁盘上残留一堆旧卷。核心数据应选 Retain，删 PVC 后人工核对再清理。
3. **Deployment 给多副本挂同一块 PV**：RWO 卷不允许跨节点多副本同时写；副本重启漂移到另一节点后挂载失败。有状态、需要稳定身份的服务应改用 StatefulSet，配合 volumeClaimTemplates 给每个副本独立卷。
4. **volumeMounts 与 volumes 名字对不上**：两处名字必须逐字一致；写错时容器启动后挂载路径下是空目录，文件像"莫名丢失"。对照 Deployment 的 spec 核对两个 name 字段。
5. **只看 PVC Bound 就以为存储没问题**：Bound 只表示卷绑定成功，不代表后端可达、权限正确或空间充足。真正写数据前要进容器实际写入并读取一次；NFS 断开、云盘被占用都可能在 Bound 之后才暴露。

## 五、检查清单

```text
[ ] 能说清 PV、PVC、StorageClass 各管什么，Pod 只认 PVC
[ ] 会写一份完整可 apply 的 PVC，能看懂 Pending 与 Bound 两种状态
[ ] 知道 RWO、ROX、RWX 的差别，能判断多副本该不该共享一卷
[ ] 会在 Deployment 里把 PVC 挂进容器，volumes 与 volumeMounts 名字一致
[ ] 认识 StatefulSet 的 volumeClaimTemplates，能说出副本与 PVC 的对应关系
[ ] 会用 describe pvc 的 Events 段定位 Pending 原因
[ ] 知道 Delete 与 Retain 回收策略的后果，核心数据选 Retain
[ ] 有自己的练习目录，敢把 PVC 删了重建来验证数据去留
```
