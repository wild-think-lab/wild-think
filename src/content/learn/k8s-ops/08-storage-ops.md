---
title: 第 8 章 · 存储运维：扩容、迁移与回收
module: 熟练篇
summary: PVC 扩容前提与文件系统 resize，卷迁移、快照克隆，五个盘扩了容量没变的原因。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「k8s-ops」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

存储运维像给住户换储物间：先确认房间归属哪张图纸（StorageClass）、哪间是实物（PV）、申请单写了多大（PVC）；申请单改大之前，要先看图纸允不允许扩、后端仓库有没有空位，最后还要把房间里的柜子重新排布（文件系统扩容），光改申请单数字，实物并不会变大。本章讲 Kubernetes 持久卷的日常运维，包括 PVC 在线扩容、卷在 StorageClass 或后端之间迁移、VolumeSnapshot 快照与克隆、性能基线与回收策略；数据库本身的备份属于应用级备份与灾难恢复章节。存储排障顺序在网络与存储排障章节，本章聚焦扩容、迁移与回收操作。

### 三个对象的关系

StorageClass 是存储类型定义，包含后端参数、回收策略与是否允许扩容。PV 是一块实际绑定到集群的存储卷，由后端提供并与 PVC 绑定。PVC 是应用对存储的容量与访问模式声明，Pod 通过它挂载卷。扩容、迁移都沿这三者的绑定关系判断能不能动。

### 在线扩容的两道闸

在线扩容要过两道闸：StorageClass 上 `allowVolumeExpansion` 为 true 才允许在线改大 PVC；后端块空间变大后，还要把卷上的文件系统扩展到新大小。部分 CSI 自动 growfs，部分需要重启 Pod 或手工扩容。只 patch 声明，后端与文件系统都不动，常见结果是 describe 变了、df 没变，业务仍报磁盘满。

### 文件系统 resize 与设备重扫

后端盘变大只是第一步，文件系统没 resize 时 df 看到的可用空间仍是旧值。iSCSI 或多路径卷扩容后需要重新扫描设备；后端存储池配额到顶时扩容会卡在卷修改状态。RWO 卷被多个 Pod 同时挂载时，扩容行为不确定，先核对挂载 Pod 数量。

### 快照与克隆

VolumeSnapshot 是 CSI 提供的卷快照对象，可作为回滚点或克隆数据源。卷克隆是基于已有 PVC 或快照复制出一份新卷，常用于测试环境造数据。快照与克隆都依赖 CSI 快照能力，先确认后端支持再创建；快照 ReadyToCreate 变 True、大小就绪后才能被引用，快照未就绪就克隆会得到空卷。

### 卷迁移流程

PVC 绑定后的 StorageClass 不可改，要换类型只能新建 PVC、同步数据、再切流量，直接 patch SC 字段不会被接受。迁移五步：按新 SC 建空 PVC、停写或缩副本、rsync 同步、改挂载指向新 PVC、观察正常后回收旧卷。迁移后新卷数据不全，多是同步发生在停写之前、增量没追完，需二次 rsync 直到两边一致再切流量。

### 回收策略与性能基线

回收策略是 PV 删除 PVC 后的处置方式：Retain 保留、Delete 自动删后端、Recycle 已废弃。关键业务卷应为 Retain，数据可在删 PVC 后手工清理；Delete 策略下误删 PVC 后端数据一起消失。卷能不能扛住业务 IO 要靠实测基线，写速率明显低于后端正常水平时记录为性能基线并排查拥塞；RWX 需求要在选 SC 时确认后端支持。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| StorageClass | 存储类型定义，含后端参数、回收策略与扩容开关 |
| PV | 绑定到集群的实际存储卷 |
| PVC | 应用对容量与访问模式的声明 |
| allowVolumeExpansion | SC 上允许在线扩容的开关 |
| 文件系统 resize | 后端空间变大后扩展文件系统的步骤 |
| VolumeSnapshot | 卷快照对象，作回滚点或克隆数据源 |
| 卷克隆 | 基于 PVC 或快照复制出新卷 |
| 回收策略 | 删 PVC 后 PV 的 Retain/Delete 处置方式 |

合格存储运维与只改数字的差别在两道闸分清、resize 到位、迁移按流程、快照验证可恢复、回收策略按关键程度选：

- 合格：先核对 SC 扩容开关，describe 与 df 一起看，迁移停写同步再切，快照就绪后克隆，关键卷 Retain 并实测基线。
- 不合格：patch 数字就等盘变大，绑定后改 SC，RWO 多副本硬挂，关键数据用 Delete，快照不验证可恢复。

**底线：在线扩容先看 SC 开关再做文件系统 resize；绑定后 SC 不可变，换类型走迁移；快照就绪后再克隆；迁移停写后二次同步一致再切流；关键卷 Retain，删前确认备份；性能靠实测基线。**

## 二、动手：给 PVC 扩容并打一个快照回滚点

1. 确认 SC 是否允许扩容：

```bash
kubectl get pvc -A
kubectl get sc
# 预期：列出 PVC 绑定的 PV、容量与 SC；核对 allowVolumeExpansion 开关
```

2. 在线改大 PVC 并核对容量：

```bash
kubectl patch pvc data-app-0 -p '{"spec":{"resources":{"requests":{"storage":"20Gi"}}}}'
kubectl describe pvc data-app-0 | grep -i capacity
kubectl exec -it app-0 -- df -h /data
# 预期：Capacity 显示新值，文件系统可用空间随之变大；没变则查 CSI resize
```

3. 打快照：

```bash
kubectl apply -f snapshot.yaml
kubectl get volumesnapshot -A
# 预期：ReadyToCreate 变 True，显示就绪快照大小
```

4. 从快照克隆测试卷：

```yaml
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

5. 性能基线与回收策略：

```bash
kubectl exec -it app-0 -- sh -c "dd if=/dev/zero of=/data/test bs=1M count=200 conv=fdatasync"
kubectl get pv
# 预期：返回写入速率作基线；关键业务 PV 回收策略为 Retain
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| patch PVC 后容量仍是旧值 | SC 未开 allowVolumeExpansion | get sc 核对目标 SC 扩容开关 |
| describe 新容量但 df 没变 | 文件系统未 resize | 查 CSI 自动 growfs，必要时重启 Pod 或手工扩 |
| 扩容卡在卷修改中 | RWO 多 Pod 挂载或后端配额到顶 | 查挂载 Pod 数量与后端存储池剩余空间 |
| VolumeSnapshot 创建失败 | CSI 快照 CRD 或后端能力不支持 | 查 CSI 控制器 Pod 状态与后端快照能力 |
| 迁移后新卷数据为空 | rsync 在停写窗口外同步增量未追完 | 二次同步直到两边一致再切流量 |
| 删 PVC 后后端数据一起没 | PV 回收策略为 Delete | 关键卷改 Retain，删除前确认备份 |
| 卷挂载持续超时 | SC 不存在、绑错 PV、亲和或权限问题 | describe pvc 看事件，核对后端 Attach 状态 |
| 克隆卷数据为空 | 快照未就绪就被引用 | 确认快照 Ready 后再创建克隆 PVC |

## 四、五个坑

1. **以为改了 PVC 数字盘就会变大**
   现象：describe 变了、df 没变，业务仍报磁盘满。
   原因：只 patch 声明，SC 扩容与文件系统 resize 两道闸没过。
   怎么避免：先确认 SC 开关，扩容后同时核对 describe Capacity 与容器内 df。

2. **PVC 绑定后直接改 StorageClass**
   现象：patch SC 字段不被接受。
   原因：绑定后 SC 不可变。
   怎么避免：换类型走迁移：新建 PVC、停写同步、切换挂载、确认后回收旧卷。

3. **RWO 卷被多个 Pod 同时挂载**
   现象：扩容与一致性不可预期，挂载冲突。
   原因：单节点读写卷被多副本挂到不同节点。
   怎么避免：多副本共享写入选支持 RWX 的后端，不硬挂 RWO。

4. **关键数据用 Delete 回收策略**
   现象：误删 PVC 后端数据直接消失，快照可能随之失效。
   原因：Delete 自动删后端存储。
   怎么避免：数据库等关键卷设 Retain，人工确认备份后再清理。

5. **打了快照却不验证可恢复**
   现象：真要回滚时快照不可用。
   原因：快照创建成功不等于能还原，后端故障、配额满、数据源变更都会失效。
   怎么避免：回滚点先在练习环境验证恢复流程，再留到生产。

## 五、检查清单

```
[ ] 会用 get sc 核对 allowVolumeExpansion，确认目标卷支持在线扩容
[ ] 扩容后同时核对 describe Capacity 与容器内 df 文件系统大小
[ ] 知道部分 CSI 需重启 Pod 或手工 growfs 完成文件系统扩展
[ ] 会创建 VolumeSnapshot 并从快照克隆测试卷，确认 Ready 后再引用
[ ] 说得出卷迁移五步：新 PVC、停写、rsync、切流量、回收旧卷
[ ] 会用 dd 写测试建立存储性能基线，识别后端拥塞
[ ] 核对关键业务 PV 为 Retain，删 PVC 前确认备份在位
[ ] 理解绑定后 SC 不可变，换类型必须走迁移
[ ] 知道 RWO 与 RWX 的后端支持边界
[ ] 在练习环境完成一次扩容与快照恢复，确认数据能按回滚点取回
```
