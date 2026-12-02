---
title: 第 5 章 · 节点故障与容量
module: 熟练篇
summary: NotReady 六因与隔离恢复，驱逐再调度边界，按 requests 核算容量与四类容量假象。
minutes: 45
---

## 一、先弄懂它是什么

节点故障像小区里一栋楼断了水电气：先把这栋楼标记为不再安排新住户（隔离），再逐户把还在里面的人安全转移，然后上楼查是总管、泵机、线路还是表具出了问题；修好验收合格，才重新开放入住。容量核算则像按“承诺给每户的面积”而不是“实际住了几个人”来算楼还能塞几户，否则表面有空房，实际排不进去。

一句话定义：节点故障处置分隔离、定位、修复、验证、恢复调度五步；NotReady 的根因落在 kubelet、运行时、磁盘、网络、压力与证书六类；容量按 requests 而非实际用量核算，要扣除 DaemonSet、碎片、maxPods 与 IP 池四类占用。边界：本章讲单节点故障与容量口径；集群级灾难恢复在第 9 章，成本治理在第 10 章。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| NotReady | 节点未通过就绪检查，新 Pod 不会再被调度上去 |
| Conditions | 节点状态条件集合，写明 kubelet、磁盘、内存、网络等是否异常 |
| cordon | 只停止向节点调度新 Pod，现役 Pod 继续运行 |
| drain | 驱逐节点上业务 Pod 并标记不可调度，维护前使用 |
| 驱逐 | 节点压力或主动维护时把 Pod 移出节点，再由控制器重建 |
| 裸 Pod | 没有控制器管理的 Pod，被删除后不会自动回来 |
| PDB | 约束自愿中断时最少保留副本数，会阻断超出余量的驱逐 |
| requests 碎片 | 各节点剩余资源零散，单 Pod 所需总量凑不齐任何一台 |
| maxPods | 单节点允许运行的 Pod 数量上限，到顶后不再调度 |
| IP 池耗尽 | Pod 地址段分完，节点虽有 CPU 内存也拿不到地址 |

## 二、动手：隔离故障节点并算清真实容量

**Step 1｜读节点 Conditions，先判定故障类别**

为什么：NotReady 只是表象，Conditions 与事件段直接指向运行时、磁盘、网络或证书，先归类再登节点。

```bash
kubectl describe node 节点名 | grep -A10 Conditions
# 预期：看到 KubeletNotReady、DiskPressure、MemoryPressure 等条件与对应时间
kubectl get events -A --field-selector reason=NodeNotReady
# 预期：列出节点失联与恢复事件，记录发生时间
```

偏差排查：多台节点同时 NotReady，先怀疑控制面或网络分区；单台异常再按本机服务逐项查。

**Step 2｜先止血：cordon 与 drain**

为什么：故障节点继续接新 Pod 只会扩大影响；先隔离，再把业务 Pod 疏散到健康节点，避免直接重启造成不确定状态。

```bash
kubectl cordon 节点名
# 预期：节点标记不可调度；现役 Pod 仍继续运行
kubectl drain 节点名 --ignore-daemonsets --delete-emptydir-data
# 预期：业务 Pod 被疏散；DaemonSet 管理的 Pod 保留，emptyDir 数据随驱逐删除
```

偏差排查：drain 卡在 evicting pod，先查 PDB 是否守住最低副本；`--force` 会删除裸 Pod 且不再回来，非必要不要使用。

**Step 3｜登节点排查 NotReady 六因**

为什么：六类根因对应不同的本机检查点，逐项排除能快速定位是服务、磁盘、网络还是证书问题。

```bash
systemctl status kubelet containerd
# 预期：两个服务均 active；failed 或 inactive 即对应根因
journalctl -u kubelet -n 200
# 预期：末尾写明 kubelet 报错；证书过期会出现 x509 字样
df -h
# 预期：查看磁盘用量；分区写满会触发 DiskPressure
df -i
# 预期：查看 inode 用量；inode 满与磁盘满表现不同，同样导致 Pod 无法运行
free -m
# 预期：查看内存余量；内存压力会触发节点驱逐
```

六因对照：kubelet 进程异常或配置错误；容器运行时（containerd）挂掉；磁盘或 inode 写满；网络分区导致与 apiserver 心跳超时；节点压力触发驱逐；kubelet 或组件证书过期。

偏差排查：服务正常但心跳断，测节点到 192.0.2.10:6443 的连通性；证书报错先校准时钟再按第 12 章续期。

**Step 4｜理解驱逐与再调度的边界**

为什么：被驱逐的 Pod 能否回来、回到哪里，取决于控制器、PDB、资源与卷可用性；不理解边界会误判故障恢复时间。

```bash
kubectl get pods -A -o wide
# 预期：被疏散 Pod 出现在健康节点；一直 Pending 即受约束阻断
kubectl describe pdb 应用名
# 预期：PDB 会拒绝把副本降到 minAvailable 以下，drain 因此卡住
```

边界：Deployment、StatefulSet 等控制器管理的 Pod 会被重建；裸 Pod 被删后不再回来；有状态服务漂移前要确认卷能挂到新节点；资源不足或亲和性不满足时，重建 Pod 会停在 Pending。

偏差排查：新 Pod 长期 Pending，回第 1 章核对 requests 余量与亲和性；卷挂不上按第 4 章六因排查。

**Step 5｜按 requests 核算容量，识别四类假象**

为什么：节点可分配不等于总容量，真实占用按 requests 汇总；只看实际使用率会把碎片、DaemonSet、maxPods 与 IP 池漏算。

```bash
kubectl describe node 节点名 | grep -A5 "Allocated resources"
# 预期：列出 requests 与 limits 汇总；对照可分配量判断余量
kubectl get pods -A -o wide | grep 节点名
# 预期：核对该节点 Pod 数量是否逼近 maxPods 上限
```

四类“看起来有空其实没有”：requests 碎片分散在各节点，凑不出单个 Pod 所需；DaemonSet 的日志、监控代理每节点常驻占用；maxPods 到顶后 CPU 内存再有也排不进去；Pod 地址池耗尽，节点拿不到 IP。

判据参考：requests CPU 超过 70%、requests 内存超过 75% 即应规划扩容；容量要留一台节点故障的 N+1 余量，不能按平均值排满。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 节点 NotReady，kubelet 服务 inactive | kubelet 进程挂掉或配置错误 | `systemctl status kubelet`；`journalctl -u kubelet` |
| Pod 无法运行，磁盘命令报错 | 磁盘分区或 inode 写满 | `df -h` 与 `df -i` 分别核对 |
| 节点心跳超时、多台同时失联 | 网络分区或 apiserver 不可达 | 测节点到 6443 端口连通性；查控制面状态 |
| 握手报 x509 certificate has expired | kubelet 或组件证书过期 | `kubeadm certs check-expiration`；校准时钟 |
| drain 卡在 evicting pod | PDB 阻断或副本无处可去 | `kubectl describe pdb`；核对其余节点 requests 余量 |
| 节点有空闲但新 Pod 一直 Pending | 碎片、DaemonSet 占用、maxPods 或 IP 池耗尽 | describe node 看 Allocated resources 与 Pod 数；查地址池 |
| 被驱逐 Pod 没有回来 | 裸 Pod 无控制器，或卷无法挂到新节点 | 查 Pod 是否有控制器；按第 4 章排查卷挂载 |

## 四、五个坑

1. **故障节点不隔离就直接重启**：现役 Pod 在不确定状态下被重建，有状态服务可能丢连接或卷冲突。先 cordon、再 drain 疏散，修复验收后才 uncordon。
2. **只看 CPU 内存使用率判断容量**：调度口径是 requests，实际用量低也可能 requests 早已占满，新 Pod 排不进去。容量核算必须按 requests 汇总，并留 N+1 余量。
3. **忽略 DaemonSet 的常驻占用**：日志、监控、网络代理每节点都吃一份资源，节点越多累计占用越大；只算业务副本会把余量估高。应建立 DaemonSet 资源台账一并扣除。
4. **把 maxPods 与 IP 池当成无限资源**：Pod 数量到 maxPods 上限、地址段分完后，CPU 内存再有也调度不上；这类假象在 describe 与地址分配事件里才能看出来。
5. **drain 时滥用 --force**：强制驱逐会删掉没有控制器的裸 Pod，且不会自动回来；有状态服务还可能因卷未就绪被误移。先按 PDB 与卷可用性判断，必要时手动迁移。

## 五、检查清单

```text
[ ] 会用 describe node Conditions 把 NotReady 归到六类根因
[ ] 故障处置遵循 cordon、drain、修复、验证、uncordon 的顺序
[ ] 登节点会查 kubelet、containerd、磁盘、inode、内存与证书
[ ] 知道 PDB 会阻断超出余量的驱逐，卡住时先核对副本余量
[ ] 能区分控制器管理 Pod 与裸 Pod 的再调度行为
[ ] 有状态服务漂移前确认卷可挂到新节点
[ ] 按 requests 而非实际用量核算容量，扣除碎片、DaemonSet、maxPods 与 IP 池
[ ] 留有一台节点故障的 N+1 余量，并知道扩容触发阈值
```
