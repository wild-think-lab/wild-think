---
title: 第 15 章 · 存储实战：PV / PVC / StorageClass 与有状态服务
module: 进阶篇
summary: StatefulSet 稳定标识、有序启停与专属卷，掌握扩容、快照与迁移步骤。
minutes: 50
---

## 一、先弄懂它是什么

把有状态服务想成带固定房号的寄宿公寓：每个住户（副本）房号不变，搬家回来还住同一间房，房里的家具（数据）跟着房号走；公寓按入住顺序安排，先住满 0 号再安排 1 号。这和临时工位不同——工位谁来都能坐，桌上东西不固定，那是无状态服务的做法。

一句话定义：StatefulSet 为副本提供稳定的网络标识、有序启停和按副本一一对应的专属持久卷，配合 PVC、PV、StorageClass 把有状态服务的数据落地；本章在卷申请与绑定的基础上，讲 StatefulSet 实战、扩容、快照与迁移。边界：主从复制、选主、数据一致性要由应用或 Operator 自己保证，StatefulSet 只负责身份、顺序与卷的对应关系。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| StatefulSet | 管有状态副本的工作负载，副本名固定、按序启停、各带专属卷 |
| headless Service | clusterIP 为 None 的 Service，给 StatefulSet 副本提供稳定 DNS 名 |
| 稳定网络标识 | 副本永远叫 web-0、web-1，重建后名字与 DNS 名不变 |
| 有序启停 | 扩容从 web-0 依次往后起，缩容从高序号依次往前停 |
| volumeClaimTemplates | StatefulSet 里的卷模板，为每个副本自动生成一个专属 PVC |
| PVC / PV / StorageClass | 申请单、落地卷、供给模板三层抽象，Pod 只认 PVC |
| 访问模式 | RWO 单节点读写、ROX 多节点只读、RWX 多节点读写 |
| 在线扩容 | PVC 提交更大容量后，后端卷在线扩到新容量，前提是驱动支持 |
| VolumeSnapshot | 基于 CSI 的卷快照对象，给某块 PVC 打时间点副本 |
| emptyDir | 临时卷，Pod 删除即清空，不能用来存持久数据 |

## 二、动手：用 StatefulSet 跑起一组带专属卷的副本

**Step 1｜先确认集群里可用的存储类与现有卷**

为什么：写卷模板前必须知道有哪些 StorageClass、默认类是哪个；类名填错，PVC 会一直卡在 Pending。

```bash
kubectl get storageclass
# 预期：列出可用存储类及默认标记；表为空说明没有可动态供给的存储驱动
kubectl get pvc,pv -n default
# 预期：列出现有 PVC 与 PV；没有输出表示当前命名空间还没申请过卷
```

偏差排查：命令提示连不上服务器时，先确认 `kubectl` 上下文指向目标集群；看不到默认存储类时，卷模板里必须显式写对 storageClassName。

**Step 2｜建 headless Service，再提交 StatefulSet**

为什么：稳定 DNS 名靠 headless Service 提供；StatefulSet 通过 volumeClaimTemplates 为 web-0、web-1 各生成专属 PVC，卷跟着副本身份走。

```yaml
# web-headless.yaml
apiVersion: v1
kind: Service
metadata: { name: web-headless, namespace: default }
spec:
  selector: { app: web }
  clusterIP: None
  ports: [{ port: 80, targetPort: 8080 }]
```

```yaml
# sts-web.yaml
apiVersion: apps/v1
kind: StatefulSet
metadata: { name: web, namespace: default }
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
kubectl apply -f web-headless.yaml
kubectl apply -f sts-web.yaml
kubectl get pods -o wide
# 预期：web-0 先就绪，再起 web-1；副本名固定为 web-0、web-1，重建后名字不变
kubectl get pvc
# 预期：data-web-0、data-web-1 两个 PVC 各自绑定独立 PV，卷与副本一一对应
```

偏差排查：`serviceName` 漏写时稳定 DNS 名不成立；副本之间 DNS 名形如 `web-0.web-headless.default.svc.cluster.local`。PVC 仍 Pending 时执行 `kubectl describe pvc <名>`，看 Events 是类名不存在、容量不足还是访问模式不匹配。

**Step 3｜扩副本、扩卷，并打一个卷快照**

为什么：有状态服务扩容时新副本要自动拿到专属卷；卷不够大要在线扩；快照是备份与回滚的时间点手段。

```bash
kubectl patch sts web -p '{"spec":{"replicas":3}}'
# 预期：web-2 最后创建，并自动生成 data-web-2 专属 PVC
kubectl patch pvc data-web-0 -p '{"spec":{"resources":{"requests":{"storage":"20Gi"}}}}'
kubectl get pvc data-web-0 -w
# 预期：容量扩到 20Gi；前提是 StorageClass 开了 allowVolumeExpansion 且 CSI 支持在线扩
```

```yaml
# snap-web-0.yaml
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshot
metadata: { name: data-web-0-snap, namespace: default }
spec:
  volumeSnapshotClassName: csi-snapclass
  source: { persistentVolumeClaimName: data-web-0 }
```

```bash
kubectl apply -f snap-web-0.yaml
kubectl get volumesnapshot
# 预期：快照状态 ReadyToUse 为 true；失败先查 CSI 快照控制器与 CRD 是否安装
```

偏差排查：扩容后容量没变化，先 `describe storageclass` 看是否允许扩容；快照不等于应用一致性，数据库这类服务要先把脏数据刷盘、停写或走应用层备份，再打卷快照。

**Step 4｜验证删 Pod 后数据在不在，并走一遍迁移步骤**

为什么："删了 Pod 数据还在不在"取决于卷类型；迁移有状态服务时，卷与身份要一起搬，不能只搬工作负载。

```bash
kubectl exec -it web-0 -- sh -c 'echo hello > /var/lib/app/hello'
kubectl delete pod web-0
# 预期：控制器拉起新的 web-0；进新容器 cat /var/lib/app/hello，文件仍在，因为卷是 PVC 持久卷
```

偏差排查：新容器里文件不见了，先核对挂的是不是 PVC；用 emptyDir 存数据，Pod 一删就清空。迁移步骤按顺序走：先对旧卷做快照或应用层备份，在目标环境准备同规格卷并恢复数据，确认数据完整后再切流；本地盘 PV 绑死原节点，Pod 漂移到别的节点会 Pending，迁移时要连同节点亲和一起规划。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| PVC 状态一直 Pending | StorageClass 名写错、容量不足或没有匹配 PV | `kubectl describe pvc <名>` 看 Events；`kubectl get storageclass` 核对类名 |
| web-1 一直不起，web-0 已就绪 | 有序启动等待前一个副本就绪，或 web-0 探针失败 | `kubectl get pods` 看 READY；`kubectl describe pod web-0` 看就绪事件 |
| 重建后副本身份混乱、拿到旧数据 | 误用 Deployment 跑有状态服务，或缺 serviceName | 核对工作负载类型；`describe sts web` 看 serviceName 与卷模板 |
| 扩容 PVC 后容量没变化 | StorageClass 未开 allowVolumeExpansion，或 CSI 不支持在线扩 | `kubectl describe sc fast-ssd` 查扩容标记；看 PV 事件 |
| VolumeSnapshot 创建失败 | CSI 快照控制器、CRD 或快照类未安装 | `kubectl get volumesnapshotclass`；查 kube-system 里快照控制器 Pod |
| 删 Pod 后文件不见了 | 用了 emptyDir，或持久卷根本没挂上 | `kubectl get pod <名> -o jsonpath='{.spec.volumes}'` 核对是否引用 PVC |
| 本地盘 Pod 漂移到别的节点后 Pending | 本地盘 PV 绑死原节点，缺节点亲和 | `kubectl get pv` 看节点关联；补 nodeAffinity 让副本留在原节点 |

## 四、五个坑

1. **用 Deployment 跑有状态服务**：Deployment 副本名随机、滚动替换时身份不固定，多副本还容易争用同一块卷。数据库、消息队列、需要固定网络标识的服务应改用 StatefulSet，配合 volumeClaimTemplates 给每个副本独立卷；Deployment 适合无状态、可随意替换的应用。
2. **StatefulSet 漏写 serviceName**：稳定 DNS 名是 StatefulSet 与 headless Service 配合出来的，`serviceName` 指向的 Service 不存在或名字写错，副本间按名字互访就解析不到。提交前先建好 headless Service，再写 StatefulSet。
3. **以为有序启停能保证数据一致**：有序只控制 Pod 起停顺序，主从复制、选主、数据同步仍要应用自己实现。web-0 先起不代表它就是主，把顺序当成一致性保证，换节点后仍可能出现主从数据不一致。
4. **把卷快照当成完整备份**：快照是后端存储的时间点副本，不等于应用层一致；数据库没刷盘就打快照，恢复出来可能是损坏状态。快照还依赖后端 CSI，集群整体故障时卷和快照可能一起丢失，核心数据要在集群外另有应用层备份。
5. **跨节点迁移忽略本地盘与 RWO 限制**：本地盘 PV 绑死在原节点，RWO 卷不能跨节点多副本同时读写；直接把有状态工作负载搬到新节点，卷挂不上或数据损坏。迁移前先确认后端是本地盘还是网络盘，规划好卷搬迁、节点亲和与切流顺序。

## 五、检查清单

```text
[ ] 能说清 StatefulSet 副本名固定、按序启停、各带专属卷这三个特征
[ ] 会先建 headless Service，再在 StatefulSet 里写 serviceName 指向它
[ ] 会用 volumeClaimTemplates 为每个副本生成专属 PVC，并核对卷与副本一一对应
[ ] 认识 RWO、ROX、RWX 的差别，知道数据库类写服务选 RWO
[ ] 会扩副本与在线扩 PVC，知道扩容前提是存储类与 CSI 都支持
[ ] 认识 VolumeSnapshot，知道快照不等于应用一致，核心数据另有集群外备份
[ ] 能按备份、准备新卷、恢复、切流的顺序说出有状态服务迁移步骤
[ ] 删 Pod 后会进新容器核对数据是否还在，练习目录保留 StatefulSet 与卷模板 YAML
```
