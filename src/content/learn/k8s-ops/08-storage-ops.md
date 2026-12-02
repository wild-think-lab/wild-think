---
title: 第 8 章 · 存储运维：扩容、迁移与回收
module: 熟练篇
summary: PVC 扩容前提与文件系统 resize，卷迁移、快照克隆，五个盘扩了容量没变的原因。
minutes: 50
---

## 一、先弄懂它是什么

存储运维像给住户换储物间：先确认房间归属哪张图纸（StorageClass）、哪间是实物（PV）、申请单写了多大（PVC）；申请单改大之前，要先看图纸允不允许扩、后端仓库有没有空位，最后还要把房间里的柜子重新排布（文件系统扩容），光改申请单数字，实物并不会变大。

一句话定义：本章讲 Kubernetes 持久卷的日常运维，包括 PVC 在线扩容、卷在 StorageClass 或后端之间迁移、VolumeSnapshot 快照与克隆、性能基线与回收策略；它不负责数据库本身的备份，那属于应用级备份与灾难恢复章节。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| StorageClass | 存储类型定义，包含后端参数、回收策略与是否允许扩容 |
| PV | 一块实际绑定到集群的存储卷，由后端提供并与 PVC 绑定 |
| PVC | 应用对存储的容量与访问模式声明，Pod 通过它挂载卷 |
| allowVolumeExpansion | StorageClass 上的开关，为 true 才允许在线改大 PVC |
| 文件系统 resize | 后端块空间变大后，把卷上的文件系统扩展到新大小的步骤 |
| VolumeSnapshot | CSI 提供的卷快照对象，可作为回滚点或克隆数据源 |
| 卷克隆 | 基于已有 PVC 或快照复制出一份新卷，常用于测试环境造数据 |
| 回收策略 | PV 删除 PVC 后的处置方式：Retain 保留、Delete 自动删后端、Recycle 已废弃 |

## 二、动手：给 PVC 扩容并打一个快照回滚点

**Step 1｜确认前提：StorageClass 是否允许扩容**

为什么：在线扩容的第一道闸门在 StorageClass 上，开关没开，改 PVC 数字不会生效；先看清绑定关系与访问模式。

```bash
kubectl get pvc -A
# 预期：列出各 PVC 及其绑定的 PV、容量与 StorageClass
kubectl get sc
# 预期：看到各 StorageClass 的 allowVolumeExpansion 字段；为 false 的类型不能在线扩容
```

偏差排查：目标 SC 不允许扩容时，只能走卷迁移到新 SC，不要反复 patch 旧 PVC；RWO（单节点读写）卷被多个 Pod 同时挂载时，扩容行为不确定。

**Step 2｜在线改大 PVC，核对容量与文件系统**

为什么：后端盘变大只是第一步，文件系统没 resize 时 `df` 看到的可用空间仍然是旧值；部分 CSI 自动 growfs，部分需要重启 Pod 或手工扩容。

```bash
kubectl patch pvc data-app-0 -p '{"spec":{"resources":{"requests":{"storage":"20Gi"}}}}'
# 预期：PVC 声明改为 20Gi；事件里出现扩容相关记录
kubectl describe pvc data-app-0 | grep -i capacity
# 预期：Capacity 一行显示新容量；若仍为旧值，先看后端是否已完成扩容
```

```bash
kubectl exec -it app-0 -- df -h /data
# 预期：文件系统可用空间随新容量变大；仍为旧大小时，检查 CSI 是否自动 resize，必要时重启 Pod 触发
```

偏差排查：iSCSI 或多路径卷扩容后需要重新扫描设备；后端存储池配额到顶时扩容会卡在卷修改状态，先查后端剩余空间。

**Step 3｜打快照并从快照克隆一份测试卷**

为什么：升级或改数据前先留回滚点；快照与克隆都依赖 CSI 快照能力，先确认后端支持再创建。

```bash
kubectl apply -f snapshot.yaml
# 预期：VolumeSnapshot 对象创建成功；snapshot.yaml 中写清数据源 PVC 与快照 SC
kubectl get volumesnapshot -A
# 预期：快照状态 ReadyToCreate 变 True，显示已就绪的快照大小
```

```yaml
# 新 PVC 以快照为数据源克隆一份，供测试环境使用
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: data-app-0-clone
spec:
  storageClassName: standard
  dataSource:
    name: data-app-0-snap
    kind: VolumeSnapshot
    apiGroup: snapshot.storage.k8s.io
  resources:
    requests:
      storage: 20Gi
```

偏差排查：快照创建失败，先查 CSI 控制器是否运行、后端是否支持快照；克隆出的卷数据为空，多半是快照未就绪就被引用。

**Step 4｜卷迁移：换 SC 或换后端**

为什么：PVC 绑定后的 StorageClass 不可改，要换类型只能新建 PVC、同步数据、再切流量；直接 patch SC 字段不会被接受。

```bash
# 1. 按新 SC 创建空 PVC，在同命名空间内准备好
# 2. 进入维护窗口：停写应用或把副本缩到 0
# 3. 在挂载临时卷的容器里用 rsync 把旧卷数据同步到新卷
# 4. 改 Deployment 的 volumeClaimTemplate 或 PVC 名指向新 PVC
# 5. 观察业务正常后，再回收旧 PVC 与旧 PV
```

偏差排查：迁移后新卷数据不全，是同步发生在停写之前、增量没追完；二次 rsync 直到两边一致再切流量。

**Step 5｜性能基线与回收策略核对**

为什么：卷能不能扛住业务 IO 要靠实测基线；关键数据用 Delete 策略，误删 PVC 时后端数据会一起消失。

```bash
kubectl exec -it app-0 -- sh -c "dd if=/dev/zero of=/data/test bs=1M count=200 conv=fdatasync"
# 预期：返回写入速率；明显低于该后端正常水平时，记录为性能基线并排查拥塞
```

```bash
kubectl get pv
# 预期：看到各 PV 的 RECLAIMPOLICY；关键业务卷应为 Retain，数据可在删 PVC 后手工清理
```

偏差排查：写速率远低于预期，先看后端是否共享带宽、是否为网络存储；RWX（多节点读写）需求要在选 SC 时确认后端支持。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| patch PVC 后容量仍是旧值 | StorageClass 未开 allowVolumeExpansion | `kubectl get sc` 核对目标 SC 的扩容开关 |
| describe 显示新容量但 df 没变 | 文件系统未 resize | 检查 CSI 自动 growfs 状态，必要时重启 Pod 或手工扩容 |
| 扩容卡在卷修改中 | RWO 卷被多 Pod 挂载或后端配额到顶 | 查挂载 Pod 数量与后端存储池剩余空间 |
| VolumeSnapshot 创建失败 | CSI 快照 CRD 或后端能力不支持 | 查 CSI 控制器 Pod 状态与后端快照能力 |
| 迁移后新卷数据为空 | rsync 在停写窗口外同步，增量未追完 | 二次同步直到两边一致，再切流量 |
| 删掉 PVC 后后端数据一起没 | PV 回收策略为 Delete | 关键业务卷改为 Retain，删除前先确认备份 |
| 卷挂载持续超时 | SC 不存在、绑错 PV、节点亲和或权限问题 | `kubectl describe pvc` 看事件，再核对后端 Attach 状态 |

## 四、五个坑

1. **以为改了 PVC 数字盘就会变大**：在线扩容要过两道闸——SC 允许扩容、文件系统完成 resize；只 patch 声明，后端与文件系统都不动。常见结果是 describe 变了、`df` 没变，业务仍然报磁盘满。
2. **PVC 绑定后直接改 StorageClass**：PVC 的 SC 字段在绑定后不可变，patch 上去不会被接受。换类型必须走迁移：新建 PVC、停写同步、切换挂载、确认后回收旧卷，不能在旧卷上原地换图纸。
3. **RWO 卷被多个 Pod 同时挂载**：单节点读写卷被多副本同时挂到不同节点，行为依赖后端，扩容与一致性都不可预期。需要多副本共享写入时，要选支持 RWX 的后端，而不是硬挂 RWO。
4. **关键数据用 Delete 回收策略**：Delete 策略下删除 PVC 会自动删除后端存储，误删一次数据直接消失，快照也可能随之失效。数据库等关键卷应设 Retain，由人工在确认备份后清理。
5. **打了快照却不验证可恢复**：快照创建成功不等于能还原；后端故障、快照配额满、数据源变更都会让快照不可用。升级前的回滚点要在练习环境验证过恢复流程，再留到生产。

## 五、检查清单

```text
[ ] 会用 kubectl get sc 核对 allowVolumeExpansion，确认目标卷支持在线扩容
[ ] 扩容后会同时核对 describe 的 Capacity 与容器内 df -h 的文件系统大小
[ ] 知道部分 CSI 需要重启 Pod 或手工 growfs 才能完成文件系统扩展
[ ] 会创建 VolumeSnapshot 并从快照克隆测试卷，确认快照 Ready 后再引用
[ ] 说得出卷迁移五步：新 PVC、停写、rsync、切流量、回收旧卷
[ ] 会用 dd 写测试建立存储性能基线，识别后端拥塞
[ ] 核对关键业务 PV 为 Retain 策略，删除 PVC 前确认备份在位
[ ] 在练习环境完成一次扩容与快照恢复，确认数据能按回滚点取回
```
