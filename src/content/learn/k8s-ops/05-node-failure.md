---
title: 第 5 章 · 节点故障与容量
module: 熟练篇
summary: NotReady 六因与隔离恢复，驱逐再调度边界，按 requests 核算容量与四类容量假象。
minutes: 45
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「k8s-ops」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

节点故障像小区里一栋楼断了水电气：先把这栋楼标记为不再安排新住户即隔离，再逐户把还在里面的人安全转移，然后上楼查是总管、泵机、线路还是表具出了问题；修好验收合格，才重新开放入住。容量核算则像按承诺给每户的面积而不是实际住了几个人来算楼还能塞几户，否则表面有空房，实际排不进去。节点故障处置分隔离、定位、修复、验证、恢复调度五步；NotReady 根因落在 kubelet、运行时、磁盘、网络、压力与证书六类；容量按 requests 而非实际用量核算，要扣除 DaemonSet、碎片、maxPods 与 IP 池四类占用。本章讲单节点故障与容量口径，发布策略与不中断在发布章节，集群级灾难恢复在灾备章节。

### NotReady 与 Conditions

NotReady 是节点未通过就绪检查，新 Pod 不会再被调度上去。Conditions 是节点状态条件集合，写明 kubelet、磁盘、内存、网络等是否异常。NotReady 只是表象，Conditions 与事件段直接指向运行时、磁盘、网络或证书，先归类再登节点。多台节点同时 NotReady，先怀疑控制面或网络分区；单台异常再按本机服务逐项查。

### 隔离：cordon 与 drain

cordon 只停止向节点调度新 Pod，现役 Pod 继续运行。drain 驱逐节点上业务 Pod 并标记不可调度，维护前使用。故障节点继续接新 Pod 只会扩大影响；先隔离，再把业务 Pod 疏散到健康节点，避免直接重启造成不确定状态。drain 卡在 evicting pod，先查 PDB 是否守住最低副本。

### 驱逐与再调度边界

驱逐是节点压力或主动维护时把 Pod 移出节点，再由控制器重建。被驱逐的 Pod 能否回来、回到哪里，取决于控制器、PDB、资源与卷可用性。Deployment、StatefulSet 等控制器管理的 Pod 会被重建；裸 Pod 是没有控制器管理的 Pod，被删除后不会自动回来；有状态服务漂移前要确认卷能挂到新节点；资源不足或亲和性不满足时，重建 Pod 会停在 Pending。

### PDB 与自愿中断

PDB 约束自愿中断时最少保留副本数，会阻断超出余量的驱逐。drain 属于自愿中断，被 PDB 挡住时不会把副本降到 minAvailable 以下。卡住时先核对其余节点 requests 余量与 PDB 定义，而不是强制驱逐。

### 按 requests 核算容量

节点可分配不等于总容量，真实占用按 requests 汇总；只看实际使用率会把碎片、DaemonSet、maxPods 与 IP 池漏算。调度口径是 requests，实际用量低也可能 requests 早已占满。requests CPU 超过 70%、requests 内存超过 75% 即应规划扩容；容量要留一台节点故障的 N+1 余量，不能按平均值排满。

### 四类容量假象

requests 碎片分散在各节点，凑不出单个 Pod 所需；DaemonSet 的日志、监控代理每节点常驻占用；maxPods 到顶后 CPU 内存再有也排不进去；Pod 地址池耗尽，节点虽有 CPU 内存也拿不到地址。这四类看起来有空其实没有，在 describe 与地址分配事件里才能看出来。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| NotReady | 节点未通过就绪检查，不再调度新 Pod |
| Conditions | 节点状态条件集合，标明 kubelet 磁盘内存网络异常 |
| cordon | 停止调度新 Pod，现役 Pod 继续运行 |
| drain | 驱逐业务 Pod 并标记不可调度 |
| 驱逐 | 节点压力或维护时移出 Pod，由控制器重建 |
| 裸 Pod | 无控制器管理，删除后不自动回来 |
| PDB | 约束自愿中断最少保留副本，阻断超余量驱逐 |
| requests 碎片 | 剩余资源零散，凑不齐单个 Pod 所需 |
| maxPods | 单节点 Pod 数量上限，到顶不再调度 |
| IP 池耗尽 | 地址段分完，节点拿不到 Pod 地址 |

合格故障处置与蛮干重启的差别在隔离顺序、根因归类、再调度边界、容量口径、假象识别：

- 合格：先 cordon 再 drain，按 Conditions 归类六因，分清控制器与裸 Pod，有状态先确认卷，按 requests 扣四类占用留 N+1。
- 不合格：不隔离直接重启，只看使用率算容量，忽略 DaemonSet 占用，把 maxPods 与 IP 池当无限，drain 滥用 force。

**底线：故障处置遵循隔离、定位、修复、验证、恢复调度；NotReady 按 Conditions 归六类；驱逐回来与否看控制器、PDB、资源与卷；容量按 requests 汇总扣碎片、DaemonSet、maxPods、IP 池；留 N+1 余量；裸 Pod 被删不自动回来。**

## 二、动手：隔离故障节点并算清真实容量

1. 读 Conditions 判定故障类别：

```bash
kubectl describe node 节点名 | grep -A10 Conditions
kubectl get events -A --field-selector reason=NodeNotReady
# 预期：看到 KubeletNotReady、DiskPressure、MemoryPressure 等条件与时间
```

2. 先止血：cordon 与 drain：

```bash
kubectl cordon 节点名
kubectl drain 节点名 --ignore-daemonsets --delete-emptydir-data
# 预期：业务 Pod 疏散到健康节点；DaemonSet Pod 保留，emptyDir 随驱逐删除
```

3. 登节点排查六因：

```bash
systemctl status kubelet containerd
journalctl -u kubelet -n 200
df -h
df -i
free -m
# 预期：两服务 active；磁盘 inode 内存余量与 kubelet 报错逐项可见
```

4. 理解驱逐与再调度边界：

```bash
kubectl get pods -A -o wide
kubectl describe pdb 应用名
# 预期：疏散 Pod 出现在健康节点；PDB 拒绝把副本降到 minAvailable 以下
```

5. 按 requests 核算容量：

```bash
kubectl describe node 节点名 | grep -A5 "Allocated resources"
kubectl get pods -A -o wide | grep 节点名
# 预期：列出 requests 与 limits 汇总；核对 Pod 数是否逼近 maxPods
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 节点 NotReady，kubelet 服务 inactive | kubelet 进程挂掉或配置错误 | systemctl status kubelet，journalctl 看 kubelet 日志 |
| Pod 无法运行磁盘命令报错 | 磁盘分区或 inode 写满 | df -h 与 df -i 分别核对 |
| 节点心跳超时多台同时失联 | 网络分区或 apiserver 不可达 | 测节点到 6443 连通性，查控制面状态 |
| 握手报证书过期 | kubelet 或组件证书过期 | kubeadm certs check-expiration，校准时钟 |
| drain 卡在 evicting pod | PDB 阻断或副本无处可去 | describe pdb，核对其余节点 requests 余量 |
| 节点有空闲新 Pod 一直 Pending | 碎片、DaemonSet 占用、maxPods 或 IP 耗尽 | describe node 看 Allocated resources 与 Pod 数、地址池 |
| 被驱逐 Pod 没有回来 | 裸 Pod 无控制器，或卷无法挂到新节点 | 查 Pod 控制器，按卷挂载排查 |

## 四、五个坑

1. **故障节点不隔离就直接重启**
   现象：现役 Pod 在不确定状态下被重建，有状态服务可能丢连接或卷冲突。
   原因：跳过 cordon 与 drain 疏散，直接重启节点。
   怎么避免：先 cordon、再 drain 疏散，修复验收后才 uncordon。

2. **只看 CPU 内存使用率判断容量**
   现象：实际用量低，新 Pod 却排不进去。
   原因：调度口径是 requests，用量低也可能 requests 早已占满。
   怎么避免：按 requests 汇总核算，并留 N+1 余量。

3. **忽略 DaemonSet 常驻占用**
   现象：节点越多累计占用越大，业务副本余量被估高。
   原因：日志、监控、网络代理每节点吃一份，未建台账扣除。
   怎么避免：建立 DaemonSet 资源台账，容量核算一并扣除。

4. **把 maxPods 与 IP 池当成无限资源**
   现象：CPU 内存再有也调度不上。
   原因：Pod 数到 maxPods 上限，或地址段分完。
   怎么避免：在 describe 与地址分配事件里核对 Pod 数与地址池余量。

5. **drain 时滥用 --force**
   现象：裸 Pod 被删后不会自动回来，有状态服务卷未就绪被误移。
   原因：强制驱逐跳过 PDB 与卷可用性判断。
   怎么避免：先按 PDB 与卷可用性判断，必要时手动迁移，非必要不用 force。

## 五、检查清单

```
[ ] 会用 describe node Conditions 把 NotReady 归到六类根因
[ ] 故障处置遵循 cordon、drain、修复、验证、uncordon 顺序
[ ] 登节点会查 kubelet、containerd、磁盘、inode、内存与证书
[ ] 知道 PDB 阻断超余量驱逐，卡住时先核对副本余量
[ ] 能区分控制器管理 Pod 与裸 Pod 的再调度行为
[ ] 有状态服务漂移前确认卷可挂到新节点
[ ] 按 requests 而非实际用量核算容量，扣碎片、DaemonSet、maxPods、IP 池
[ ] 留有一台节点故障的 N+1 余量，知道扩容触发阈值
[ ] 能识别 requests 碎片，单 Pod 需求凑不齐任一节点时规划扩容
[ ] 有多台同时失联时先怀疑控制面与网络分区，再查本机
```
