---
title: 第 9 章 · 备份恢复与集群灾难演练
module: 进阶篇
summary: etcd 恢复完整流程、Velero 能力边界、三类最坏情况处置顺序与灾难演练设计。
minutes: 50
---

## 一、先弄懂它是什么

灾难恢复像消防演练：平时冗余扛得住单点故障，真正要靠备份的是"整栋楼着火"这类最坏情况；备份文件只是存了图纸，能不能按图纸原样复原，必须在没着火的时候演练过一次才算数。从没搬过家的单据，不能在失火当天现拼。

一句话定义：本章讲集群级备份与恢复——etcd 快照保存整个集群的对象状态（定义、RBAC、CRD），Velero 按命名空间导出工作负载清单并可对接卷快照；边界：PV 内真实业务数据要靠 CSI 快照或文件级备份，etcd 快照不含卷内文件，多集群切换不等于备份。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| etcd 快照 | etcd 数据的一致性拷贝文件，可恢复集群对象定义、权限与 CRD |
| data-dir | etcd 本地数据目录，restore 时先重建到新目录，再改启动参数指向 |
| Velero | 集群应用级备份工具，按命名空间导出资源清单，可对接 PV 卷快照 |
| 卷快照 | CSI 或后端提供的 PV 数据快照，备份卷里的真实业务文件 |
| RTO | 恢复目标时间，从故障发生到业务恢复可用允许的最长耗时 |
| 异地存放 | 备份文件放到与集群不同的存储位置，防本机磁盘同时损坏 |
| 恢复顺序 | 先 CRD 与 Operator、再配置与工作负载、最后接数据与入口的固定次序 |

## 二、动手：走通一次 etcd 恢复并定出最坏情况处置顺序

**Step 1｜前提：快照在位且通过 status 校验**

为什么：恢复演练前先确认备份可用；没写完就拷贝出来的快照，恢复时才会发现哈希不一致。

```bash
ETCDCTL_API=3 etcdctl snapshot status /backup/etcd-2026-12-01.db -w table
# 预期：显示 hash、revision、total key 与文件大小；status 成功才算这份备份可用
ls -lh /backup/
# 预期：快照文件落在独立目录或异地存储；不要只存在集群本机同一块盘上
```

偏差排查：status 报损坏或哈希不一致，重新 `snapshot save` 一次；备份按变更节奏定期生成，保留最近多份并推到异地对象存储。

**Step 2｜etcd 恢复完整流程：停 apiserver → restore 到新目录 → 改参数 → 拉起**

为什么：恢复时不能让 apiserver 继续往旧数据写；restore 先重建到新 data-dir，改完启动参数再拉起，避免覆盖现役目录出意外。

```bash
# 1. 停掉控制面的 kube-apiserver；静态 Pod 可先把清单移出 manifests 目录
systemctl stop kube-apiserver 2>/dev/null || true
# 或把 /etc/kubernetes/manifests/kube-apiserver.yaml 移出 manifests 目录

# 2. 从快照恢复到一个新数据目录，保留旧目录以便二次抢救
ETCDCTL_API=3 etcdctl snapshot restore /backup/etcd-2026-12-01.db \
  --data-dir=/var/lib/etcd-restore \
  --initial-cluster=k8s-node-1=https://192.0.2.10:2380 \
  --initial-advertise-peer-urls=https://192.0.2.10:2380
# 预期：数据重建到 /var/lib/etcd-restore，目录结构完整
```

```bash
# 3. 修改 etcd 启动参数 --data-dir 指向新目录
#    核对 /etc/kubernetes/manifests/etcd.yaml 中 --data-dir=/var/lib/etcd-restore
# 4. 先起 etcd，再起 apiserver 与 kubelet
systemctl start etcd
systemctl start kubelet
# 预期：etcd 起来后 apiserver 重新挂上；kubectl get nodes 能读到快照时点的旧状态
```

偏差排查：恢复后 apiserver 起不来，先核对数据目录权限与 `--data-dir` 是否一致；多控制面集群要按成员拓扑逐个恢复，不能简单覆盖单成员目录。

**Step 3｜Velero 备份与边界核对**

为什么：Velero 擅长按命名空间找回单个服务，不擅长救整个集群；PV 真实数据必须另配卷快照，否则恢复出来是空库。

```bash
velero backup create app-2026-12-01 --include-namespaces app
# 预期：备份任务创建，导出 app 命名空间的资源定义
velero backup describe app-2026-12-01 --details
# 预期：详情里列出包含的资源与卷快照状态；缺失 PV 快照会被明确标出
```

偏差排查：只恢复 YAML 后业务是空库，是没配 CSI 快照或文件级备份；恢复时先 apply CRD，再恢复控制器、配置与服务，最后接数据。

**Step 4｜三类最坏情况的处置顺序**

为什么：不同故障的自救路径不同，先判级别再动手；单点冗余能自愈，控制面与 etcd 故障才需要备份介入。

```text
① 单个节点故障：先看 Pod 是否漂移到健康节点，核对剩余容量与 PDB，再隔离坏节点
② 控制面全挂：etcd 数据完好时优先修复控制面组件；etcd 不可用时按 Step 2 从快照恢复
③ etcd 数据损坏或误删：停止写入、保留现场目录，用最近快照 restore 到新目录，再拉起控制面
```

偏差排查：分不清级别时先收集 `kubectl get nodes`、组件 Pod 状态与 etcd 健康结果；不要在没确认 etcd 状态前就删现役数据目录。

**Step 5｜灾难演练设计与记录**

为什么：演练要覆盖异常分支并留下耗时记录，否则无法证明 RTO 达标；演练在隔离环境进行，不在生产上直接试。

```text
场景 A：单节点断电，验证 Pod 漂移与剩余容量
场景 B：etcd 快照恢复，验证"回到快照时点"的全流程与耗时
场景 C：误删命名空间，验证 Velero 按命名空间恢复
场景 D：存储后端不可用，验证业务降级与人工介入步骤
```

```text
每个场景记录四项：发现时间（监控有没有先报）、处置耗时（对照 RTO）、卡住的步骤（runbook 缺什么）、后续改进项
```

偏差排查：演练只走顺利路径、跳过快照损坏与网络不通的分支，真实故障遇到这些环节就会卡住；演练后必须回头更新 runbook。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| restore 后 apiserver 读不到数据 | 没停 apiserver 就恢复，或 --data-dir 未改 | 先停 apiserver；核对 etcd.yaml 启动参数指向新目录 |
| Velero 恢复后业务是空库 | 只导出资源声明，没配 PV 卷快照 | 查备份详情的卷快照状态，补 CSI 快照或文件级备份 |
| 恢复后 Pod 报找不到 CRD | 恢复顺序错，先起了工作负载 | 先恢复 CRD 与 Operator，再恢复控制器、配置与服务 |
| 多控制面恢复后成员不一致 | 未按成员拓扑逐个恢复 | 核对 etcd 成员列表与 initial-cluster 配置 |
| snapshot status 哈希或版本异常 | 快照拷贝未完成或文件损坏 | 重新 snapshot save，写入完成后再复制到异地 |
| 演练记录里没有处置耗时 | 演练没对照 RTO 计时 | 按场景记录发现时间与恢复耗时，回填到 runbook |
| 备份只存在集群本机磁盘 | 没有异地存放，主机损坏即备份全丢 | 备份推到独立对象存储或异地介质，保留多份 |

## 四、五个坑

1. **指望 Velero 救整个集群**：Velero 是应用级恢复工具，按命名空间导出清单，不负责恢复全量 RBAC 状态与集群级拓扑；CRD 定义本身也要先 apply。把它当集群救命方案，控制面全挂时会发现清单和数据都对不上。
2. **恢复时不停 apiserver 直接 restore**：apiserver 继续往旧 etcd 写数据，恢复过程被新写入干扰，目录状态也会混乱。正确做法是先停 apiserver，restore 到新 data-dir，改完启动参数再逐个拉起 etcd 与控制面组件。
3. **备份文件留在集群本机同一块盘**：节点磁盘损坏、误删 etcd 目录时，本地备份一起没掉。快照与应用备份要推到异地对象存储，保留最近多份，按周期清理过期备份，不能图省事只留一份在本机。
4. **演练只走顺利路径**：提前通知所有人、跳过快照损坏与网络不通的分支，演练变成表演。真实故障不会提前打招呼，异常分支必须在隔离环境练过一次，runbook 里写出对应处置步骤。
5. **演练完不改 runbook**：卡住的步骤、缺的备份项、超时的环节不回填文档，下次出事还是踩同一个坑。每次演练结束要把改进项落到备份策略、恢复顺序与告警配置上，并复测一次。

## 五、检查清单

```text
[ ] etcd 按节奏生成快照并推到异地，保留最近多份且通过 status 校验
[ ] 说得出恢复四步：停 apiserver、restore 到新 data-dir、改启动参数、先起 etcd 再起控制面
[ ] 知道恢复顺序：先 CRD 与 Operator，再配置与工作负载，最后接数据与入口
[ ] 能说清 Velero 只导出命名空间清单，PV 数据要靠卷快照或文件级备份
[ ] 会区分三类最坏情况：单节点漂移、控制面修复、etcd 快照恢复的处置顺序
[ ] 演练在隔离环境进行，覆盖快照损坏、网络不通等异常分支
[ ] 每个演练场景记录发现时间、处置耗时、卡点与改进项，对照 RTO 评估
[ ] 在练习环境完整走过一次恢复，核对节点、Pod、Service 与数据回到快照时点
```
