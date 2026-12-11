---
title: 第 9 章 · 备份恢复与集群灾难演练
module: 进阶篇
summary: etcd 恢复完整流程、Velero 能力边界、三类最坏情况处置顺序与灾难演练设计。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「k8s-ops」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

灾难恢复像消防演练：平时冗余扛得住单点故障，真正要靠备份的是整栋楼着火这类最坏情况；备份文件只是存了图纸，能不能按图纸原样复原，必须在没着火的时候演练过一次才算数。从没搬过家的单据，不能在失火当天现拼。本章讲集群级备份与恢复：etcd 快照保存整个集群的对象状态即定义、RBAC、CRD，Velero 按命名空间导出工作负载清单并可对接卷快照。PV 内真实业务数据要靠 CSI 快照或文件级备份，etcd 快照不含卷内文件，多集群切换不等于备份。

### etcd 快照与 data-dir

etcd 快照是 etcd 数据的一致性拷贝文件，可恢复集群对象定义、权限与 CRD。data-dir 是 etcd 本地数据目录，restore 时先重建到新目录，再改启动参数指向。恢复时不能让 apiserver 继续往旧数据写；restore 先重建到新 data-dir，改完启动参数再拉起，避免覆盖现役目录出意外。

### Velero 与卷快照边界

Velero 是集群应用级备份工具，按命名空间导出资源清单，可对接 PV 卷快照。卷快照是 CSI 或后端提供的 PV 数据快照，备份卷里的真实业务文件。Velero 擅长按命名空间找回单个服务，不擅长救整个集群；PV 真实数据必须另配卷快照，否则恢复出来是空库。

### RTO 与异地存放

RTO 是恢复目标时间，从故障发生到业务恢复可用允许的最长耗时。异地存放是备份文件放到与集群不同的存储位置，防本机磁盘同时损坏。备份只存在集群本机磁盘，主机损坏即备份全丢；快照与应用备份要推到异地对象存储，保留最近多份。

### 恢复顺序

恢复顺序是先 CRD 与 Operator、再配置与工作负载、最后接数据与入口的固定次序。恢复后 Pod 报找不到 CRD，多为恢复顺序错、先起了工作负载。只恢复 YAML 后业务是空库，是没配 CSI 快照或文件级备份；恢复时先 apply CRD，再恢复控制器、配置与服务，最后接数据。

### 三类最坏情况

单点冗余能自愈，控制面与 etcd 故障才需要备份介入。单节点故障先看 Pod 是否漂移到健康节点，核对剩余容量与 PDB，再隔离坏节点；控制面全挂时 etcd 数据完好优先修复控制面组件，etcd 不可用再从快照恢复；etcd 数据损坏或误删时停止写入、保留现场目录，用最近快照 restore 到新目录，再拉起控制面。

### 灾难演练设计

演练要覆盖异常分支并留下耗时记录，否则无法证明 RTO 达标；演练在隔离环境进行，不在生产上直接试。场景覆盖单节点断电、etcd 快照恢复、误删命名空间、存储后端不可用。每个场景记录发现时间、处置耗时、卡住步骤、后续改进项。演练只走顺利路径、跳过快照损坏与网络不通分支，真实故障遇到这些环节就会卡住。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| etcd 快照 | etcd 数据一致性拷贝，恢复对象定义权限 CRD |
| data-dir | etcd 本地数据目录，restore 先重建到新目录 |
| Velero | 应用级备份，按命名空间导出清单，对接卷快照 |
| 卷快照 | CSI 或后端提供的 PV 数据快照 |
| RTO | 恢复目标时间，故障到可用允许的最长耗时 |
| 异地存放 | 备份放到与集群不同的存储位置 |
| 恢复顺序 | 先 CRD Operator，再配置工作负载，最后数据入口 |

合格灾难恢复与只存备份不演练的差别在备份可用、恢复流程、工具边界、顺序正确、演练留痕：

- 合格：快照通过 status 校验推异地，恢复先停 apiserver 再 restore 新目录，Velero 配卷快照，按 CRD 到数据顺序恢复，演练覆盖异常分支对照 RTO 记录。
- 不合格：指望 Velero 救整集群，恢复不停 apiserver，备份留本机同盘，演练只走顺利路径，演练完不改 runbook。

**底线：etcd 快照存对象定义不含卷内文件；恢复先停 apiserver、restore 到新 data-dir、改参数、先起 etcd 再起控制面；Velero 只导出命名空间清单，PV 数据靠卷快照；恢复先 CRD Operator 再工作负载最后数据；备份异地多份；演练在隔离环境覆盖异常分支并回填 runbook。**

## 二、动手：走通一次 etcd 恢复并定出最坏情况处置顺序

1. 确认快照在位且通过校验：

```bash
ETCDCTL_API=3 etcdctl snapshot status /backup/etcd-2026-12-01.db -w table
ls -lh /backup/
# 预期：显示 hash、revision、key 数与大小；快照落在独立目录或异地存储
```

2. etcd 恢复完整流程：

```bash
systemctl stop kube-apiserver 2>/dev/null || true

ETCDCTL_API=3 etcdctl snapshot restore /backup/etcd-2026-12-01.db \
  --data-dir=/var/lib/etcd-restore \
  --initial-cluster=k8s-node-1=https://192.0.2.10:2380 \
  --initial-advertise-peer-urls=https://192.0.2.10:2380
# 预期：数据重建到 /var/lib/etcd-restore，目录结构完整
```

```bash
# 核对 etcd.yaml 中 --data-dir 指向新目录，先起 etcd 再起 apiserver 与 kubelet
systemctl start etcd
systemctl start kubelet
# 预期：etcd 起来后 apiserver 重新挂上，kubectl get nodes 读到快照时点状态
```

3. Velero 备份与边界核对：

```bash
velero backup create app-2026-12-01 --include-namespaces app
velero backup describe app-2026-12-01 --details
# 预期：导出 app 命名空间资源定义；详情列出卷快照状态，缺失会被标出
```

4. 三类最坏情况处置顺序：

```text
① 单节点故障：看 Pod 漂移到健康节点，核对剩余容量与 PDB，再隔离坏节点
② 控制面全挂：etcd 完好优先修组件；etcd 不可用按快照恢复
③ etcd 损坏误删：停止写入保留现场，最近快照 restore 到新目录再拉起
```

5. 演练场景与记录项：

```text
场景 A：单节点断电，验证 Pod 漂移与剩余容量
场景 B：etcd 快照恢复，验证回到快照时点全流程与耗时
场景 C：误删命名空间，验证 Velero 按命名空间恢复
场景 D：存储后端不可用，验证业务降级与人工介入步骤

每场景记录：发现时间、处置耗时对照 RTO、卡住步骤、后续改进项
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| restore 后 apiserver 读不到数据 | 没停 apiserver 就恢复，或 data-dir 未改 | 先停 apiserver，核对 etcd.yaml 指向新目录 |
| Velero 恢复后业务是空库 | 只导出资源声明，没配 PV 卷快照 | 查备份详情卷快照状态，补 CSI 快照或文件级备份 |
| 恢复后 Pod 报找不到 CRD | 恢复顺序错，先起了工作负载 | 先恢复 CRD 与 Operator，再恢复控制器配置服务 |
| 多控制面恢复后成员不一致 | 未按成员拓扑逐个恢复 | 核对 etcd 成员列表与 initial-cluster 配置 |
| snapshot status 哈希或版本异常 | 快照拷贝未完成或文件损坏 | 重新 snapshot save，写入完成后再复制到异地 |
| 演练记录里没有处置耗时 | 演练没对照 RTO 计时 | 按场景记录发现时间与恢复耗时，回填 runbook |
| 备份只存在集群本机磁盘 | 没有异地存放，主机损坏即备份全丢 | 备份推到独立对象存储或异地介质，保留多份 |

## 四、五个坑

1. **指望 Velero 救整个集群**
   现象：控制面全挂时清单和数据都对不上。
   原因：Velero 是应用级工具，按命名空间导出清单，不恢复全量 RBAC 与集群拓扑。
   怎么避免：集群级状态靠 etcd 快照，Velero 只用于按命名空间找回服务。

2. **恢复时不停 apiserver 直接 restore**
   现象：恢复过程被新写入干扰，目录状态混乱。
   原因：apiserver 继续往旧 etcd 写数据。
   怎么避免：先停 apiserver，restore 到新 data-dir，改完参数再逐个拉起 etcd 与控制面。

3. **备份文件留在集群本机同一块盘**
   现象：节点磁盘损坏或误删 etcd 目录时本地备份一起没掉。
   原因：未做异地存放。
   怎么避免：快照与应用备份推到异地对象存储，保留最近多份，按周期清理过期。

4. **演练只走顺利路径**
   现象：真实故障遇到快照损坏、网络不通就卡住。
   原因：提前通知所有人，跳过异常分支，演练变成表演。
   怎么避免：异常分支在隔离环境练过一次，runbook 写出对应处置步骤。

5. **演练完不改 runbook**
   现象：下次出事还是踩同一个坑。
   原因：卡住步骤、缺的备份项、超时环节不回填文档。
   怎么避免：改进项落到备份策略、恢复顺序与告警配置，并复测一次。

## 五、检查清单

```
[ ] etcd 按节奏生成快照并推到异地，保留最近多份且通过 status 校验
[ ] 说得出恢复四步：停 apiserver、restore 新 data-dir、改参数、先起 etcd 再起控制面
[ ] 知道恢复顺序：先 CRD 与 Operator，再配置工作负载，最后接数据入口
[ ] 能说清 Velero 只导出命名空间清单，PV 数据靠卷快照或文件级备份
[ ] 能区分三类最坏情况：单节点漂移、控制面修复、etcd 快照恢复顺序
[ ] 演练在隔离环境进行，覆盖快照损坏、网络不通等异常分支
[ ] 每个场景记录发现时间、处置耗时、卡点与改进项，对照 RTO 评估
[ ] 练习环境完整走过一次恢复，核对节点 Pod Service 与数据回到快照时点
[ ] 知道多控制面要按成员拓扑逐个恢复，不能简单覆盖单成员目录
[ ] 备份保留多份并按周期清理过期，不图省事只留一份本机
```
