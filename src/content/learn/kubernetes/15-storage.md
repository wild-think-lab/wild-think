---
title: 第 15 章 · 存储实战：PV / PVC / StorageClass 与有状态服务
module: 进阶篇
summary: StatefulSet 稳定标识、有序启停与专属卷，掌握扩容、快照与迁移步骤。
minutes: 50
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

## 一、先弄懂它是什么

把有状态服务想成带固定房号的公寓：副本房号不变，重建回来还住同一间，数据跟着房号走；先住满 0 号再安排 1 号。StatefulSet 为副本提供稳定网络标识、有序启停和一一对应的专属持久卷，配合 PVC、PV、StorageClass 落地数据。本章讲编排、扩容、快照与迁移；绑定流程与访问模式原理另见前置章节。主从复制、选主、一致性仍由应用或 Operator 保证，StatefulSet 只负责身份、顺序与卷对应。

### StatefulSet 与稳定身份

StatefulSet 管有状态副本，副本名固定为 web-0、web-1，重建后名字与 DNS 名不变。Deployment 副本名随机、身份不固定，适合可随意替换的无状态应用；数据库、消息队列等需要固定标识的服务用 StatefulSet。稳定身份让副本按名字互访，卷与副本一一对应。

### Headless Service 与有序启停

稳定 DNS 名由 headless Service 提供：clusterIP 为 None，不做负载均衡，直接挂出副本 DNS 记录，域名形如 `web-0.web-headless.default.svc.cluster.local`。StatefulSet 用 `serviceName` 指向它。扩容从 web-0 依次往后起，缩容从高序号往前停；前一副本未就绪后一个等待。有序只控制起停顺序，不代表数据一致。

### volumeClaimTemplates 专属卷

卷模板写在 `volumeClaimTemplates` 里，控制器为每个副本自动生成专属 PVC，命名是卷名加副本序号，如 `data-web-0`。副本挂载模板声明的路径，卷随身份走，删 Pod 重建后仍绑原来那块卷。PVC 是申请单，PV 是落地卷，StorageClass 是供给模板，Pod 只认 PVC。

### 动态供给与 WaitForFirstConsumer

动态供给由 StorageClass 驱动：PVC 提交后存储驱动自动创建 PV 并绑定。`WaitForFirstConsumer` 模式下 PV 延迟到 Pod 调度到具体节点后才创建，避免卷在不支持该节点的拓扑上提前供给，本地盘或有拓扑约束的存储常用它。类名填错、容量不足或访问模式不匹配，PVC 卡在 Pending，需 describe 看 Events。

### 在线扩容与 allowVolumeExpansion

卷容量不够时在 PVC 提交更大 requests，后端卷在线扩到新容量。前提是 StorageClass 开启 `allowVolumeExpansion`，CSI 驱动支持在线扩容；两者缺一扩容不生效。文件系统是否随之扩展取决于驱动与类型，部分场景还需进副本扩展文件系统。

### VolumeSnapshot 与迁移恢复

VolumeSnapshot 是基于 CSI 的快照对象，给某块 PVC 打时间点副本，用于备份与回滚。快照不等于应用一致性：数据库要先刷盘、停写或走应用层备份再打快照，否则恢复出来可能损坏。迁移时卷与身份一起搬：先备份旧卷，目标环境准备同规格卷恢复数据，确认完整后再切流。

## 二、动手：用 StatefulSet 跑起一组带专属卷的副本

1. 先确认集群可用的存储类与现有卷：

写卷模板前必须知道有哪些 StorageClass、默认类是哪个；类名填错，PVC 会一直卡在 Pending。

```bash
kubectl get storageclass
# 预期：列出可用存储类及默认标记；表为空说明没有动态供给驱动
kubectl get pvc,pv -n default
# 预期：列出现有 PVC 与 PV；无输出表示当前命名空间还没申请过卷
```

连不上服务器先确认 kubectl 上下文；看不到默认存储类时，卷模板里必须显式写对 storageClassName。

2. 建 headless Service，再提交 StatefulSet：

稳定 DNS 名靠 headless Service 提供；StatefulSet 通过 volumeClaimTemplates 为 web-0、web-1 各生成专属 PVC，卷跟着副本身份走。

```yaml
apiVersion: v1
kind: Service
metadata: { name: web-headless, namespace: default }
spec:
  selector: { app: web }
  clusterIP: None
  ports: [{ port: 80, targetPort: 8080 }]
---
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
# 预期：web-0 先就绪再起 web-1，副本名固定；get pvc 见 data-web-0、data-web-1 各绑独立 PV
```

`serviceName` 漏写时稳定 DNS 名不成立；PVC 仍 Pending 时 describe pvc 看 Events 是类名不存在、容量不足还是访问模式不匹配。

3. 扩副本、扩卷，并打一个卷快照：

有状态服务扩容时新副本自动拿到专属卷；卷不够大要在线扩；快照是备份与回滚的时间点手段。

```bash
kubectl patch sts web -p '{"spec":{"replicas":3}}'
# 预期：web-2 最后创建并自动生成 data-web-2 专属 PVC
kubectl patch pvc data-web-0 -p '{"spec":{"resources":{"requests":{"storage":"20Gi"}}}}'
kubectl get pvc data-web-0 -w
# 预期：扩到 20Gi；前提是存储类开了 allowVolumeExpansion 且 CSI 支持
kubectl apply -f snap-web-0.yaml
kubectl get volumesnapshot
# 预期：ReadyToUse 为 true；失败先查快照控制器与 CRD 是否安装
```

扩容后容量没变化，先 describe storageclass 看是否允许扩容；快照不等于应用一致，数据库要先刷盘停写或走应用层备份再打快照。

4. 验证删 Pod 后数据在不在，并走一遍迁移步骤：

删了 Pod 数据还在不在取决于卷类型；迁移有状态服务时，卷与身份要一起搬，不能只搬工作负载。

```bash
kubectl exec -it web-0 -- sh -c 'echo hello > /var/lib/app/hello'
kubectl delete pod web-0
# 预期：控制器拉起新的 web-0；进新容器 cat /var/lib/app/hello，文件仍在
```

新容器文件不见了，先核对挂的是不是 PVC；用 emptyDir 存数据，Pod 一删就清空。迁移顺序：先快照或应用层备份旧卷，目标环境准备同规格卷恢复数据，确认完整后再切流；本地盘 PV 绑死原节点，漂移会 Pending，迁移连同节点亲和规划。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| PVC 一直 Pending | 类名写错、容量不足或无匹配 PV | describe pvc 看 Events，get sc 核对类名 |
| web-1 不起而 web-0 就绪 | 有序等待前一副本，或 web-0 探针失败 | get pods 看 READY，describe pod web-0 |
| 重建后身份混乱拿到旧数据 | 误用 Deployment 或缺 serviceName | 核对负载类型，describe sts 看 serviceName |
| 扩 PVC 后容量没变 | 未开 allowVolumeExpansion 或 CSI 不支持 | describe sc 查扩容标记，看 PV 事件 |
| VolumeSnapshot 创建失败 | 快照控制器、CRD 或快照类未装 | get volumesnapshotclass，查控制器 Pod |
| 删 Pod 后文件丢失 | 用了 emptyDir 或持久卷没挂上 | 查 spec.volumes 是否引用 PVC |
| 本地盘 Pod 漂移后 Pending | 本地盘 PV 绑死原节点，缺亲和 | get pv 看节点关联，补 nodeAffinity |

## 四、五个坑

1. **用 Deployment 跑有状态服务**
   现象：副本名随机变化，滚动替换后身份不固定，多副本争用同一块卷。
   原因：Deployment 面向可随意替换的无状态实例，没有稳定标识与专属卷对应关系。
   怎么避免：数据库、消息队列等有状态服务改用 StatefulSet，配合 volumeClaimTemplates 给每个副本独立卷。

2. **StatefulSet 漏写 serviceName**
   现象：副本之间按名字互访解析不到，DNS 记录起不来。
   原因：稳定 DNS 名由 StatefulSet 与 headless Service 配合产生，serviceName 指向的 Service 不存在或名字写错。
   怎么避免：提交前先建好 headless Service，再在 StatefulSet 里写对 serviceName。

3. **以为有序启停能保证数据一致**
   现象：web-0 先起被当成主节点，换节点后仍出现主从数据不一致。
   原因：有序只控制 Pod 起停顺序，主从复制、选主、数据同步仍要应用自己实现。
   怎么避免：把顺序与一致性分开看待，一致性交给应用复制或 Operator 机制保证。

4. **把卷快照当成完整备份**
   现象：数据库未刷盘就打快照，恢复出来是损坏状态。
   原因：快照是后端存储的时间点副本，不等于应用层一致；集群整体故障时卷和快照可能一起丢失。
   怎么避免：数据库先刷盘停写或走应用层备份，核心数据在集群外另有备份副本。

5. **跨节点迁移忽略本地盘与 RWO 限制**
   现象：有状态工作负载搬到新节点后卷挂不上或数据损坏。
   原因：本地盘 PV 绑死原节点，RWO 卷不能跨节点多副本同时读写。
   怎么避免：迁移前确认后端是本地盘还是网络盘，规划卷搬迁、节点亲和与切流顺序。

## 五、检查清单

1. [ ] 能说清 StatefulSet 副本名固定、按序启停、各带专属卷
2. [ ] 会先建 headless Service，再在 StatefulSet 里写 serviceName 指向它
3. [ ] 会用 volumeClaimTemplates 为每个副本生成专属 PVC 并核对一一对应
4. [ ] 认识 RWO、ROX、RWX 差别，数据库写服务选 RWO
5. [ ] 会扩副本与在线扩 PVC，前提是存储类与 CSI 都支持
6. [ ] 认识 WaitForFirstConsumer 延迟绑定与本地盘拓扑约束
7. [ ] 认识 VolumeSnapshot，快照不等于应用一致，核心数据另有集群外备份
8. [ ] 能按备份、准备新卷、恢复、切流说出迁移步骤
9. [ ] 删 Pod 后会进新容器核对数据是否还在，确认挂的是 PVC 而非 emptyDir
10. [ ] 能复述存储类、卷模板与快照类的关系
