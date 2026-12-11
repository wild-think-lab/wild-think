---
title: 第 11 章 · 集群升级与节点维护
module: 进阶篇
summary: 升级顺序与验证，drain/cordon 边界，运行时与内核升级，五个升级后出事的原因。
minutes: 45
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「k8s-ops」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

节点维护像给一段轨道换枕木：先立暂停上客牌子（cordon），再把车上乘客转运出去（drain），轨道修好后摘牌子恢复通行；只立牌子不转运，车上的人还留在原地。升级则按固定顺序逐级换设备，跳级、漏件、不验回滚都会变成事故。本章重心放在节点维护：维护窗口与业务错峰、cordon 到逐 Pod 评估再 drain、维护前 PDB 与副本冗余检查、内核与运行时升级、下线替换重装后的回归，以及维护记录表。版本偏差与弃用 API 扫描、etcd 备份与证书续期不在本章重复。

### 维护窗口与业务错峰

节点维护本质是把一台机器上的业务 Pod 临时疏散出去，因此必须先有别的节点接得住。维护窗口要避开业务高峰，选在流量低谷；先确认集群剩余容量能承接被疏散的副本，再约窗口。多副本服务在窗口内滚动重调度，单副本有状态服务疏散期间会短暂不可用，要在公告里写清影响范围。维护不是随手重启节点，每一步都要可回退、可记录。

### cordon 与 drain 的边界

两者常被混用，但行为完全不同。cordon 把节点标记为不可调度，只阻止新 Pod 落到该节点，现役 Pod 继续跑；drain 先做 cordon，再驱逐节点上的业务 Pod，疏散到其他节点。DaemonSet 管理的 Pod 由控制器在本节点保障，drain 默认不驱逐；裸 Pod 没有控制器托管，被删后不会再回来。--ignore-daemonsets 跳过 DaemonSet Pod 驱逐，--delete-emptydir-data 才允许驱逐使用 emptyDir 的 Pod。

### 维护前的 PDB 与副本冗余检查

drain 能否顺利排空，取决于被驱逐的服务有没有副本冗余和 PDB 保护。PDB（PodDisruptionBudget）定义自愿中断期间允许的最少可用副本数，会阻断越线的驱逐；副本数在其他节点有调度余量时，疏散才不会把服务打空。维护前逐个核对：被维护节点上有哪些服务、每个服务副本数、PDB 下限、是否有裸 Pod 或 emptyDir 本地数据。缺副本冗余的服务，先临时扩副本再维护。

### 控制面与工作节点的升级顺序

集群升级必须先升完控制面再动工作节点；多个控制面要逐个升级，不能并行打断。kubeadm 每次只升一个小版本，kubelet 不得高于 apiserver。工作节点逐节点执行 drain、升 kubelet、重启、uncordon；控制面未全部升完前，不要开始升级工作节点 kubelet。版本路径不允许跨小版本直跳，先升到中间版本。

### 运行时与内核升级、节点替换回归

containerd 等容器运行时升级会重启节点上的容器，必须先 drain 再换包重启，最后 uncordon。内核升级通常要重启节点，同样先腾空，并确认其他节点容量够承接疏散 Pod。节点下线、替换或重装后要做回归：节点 Ready、CoreDNS 与 CNI/CSI Pod Running、PV 挂载正常、核心业务端点可访问。维护后网络不通，先核对 CNI/CSI 是否跟随版本升级。

### 维护记录表与升级后验证

每次维护要留下记录：维护时间、节点、动作（cordon/drain/升级/重启/下线）、影响服务、驱逐与重建结果、回滚路径、验证结论。记录表让下次维护有参照，出问题能回溯哪台节点、哪一步动了什么。升级后验证不只看节点 Ready，还要抽查业务命名空间 Pod 与 Service 连通性；部署失败且日志提示 API 不存在，是用到了已被移除的废弃 API，归第 3 章扫描处理。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| cordon | 标记节点不可调度，只阻止新 Pod 落入，现役 Pod 继续跑 |
| drain | 先 cordon 再驱逐业务 Pod，疏散到其他节点 |
| DaemonSet Pod | 控制器在每个节点保障的 Pod，drain 默认不驱逐 |
| 裸 Pod | 无控制器管理的 Pod，被删后不会再回来 |
| PDB | 自愿中断期间允许最少可用副本数，阻断越线驱逐 |
| 维护窗口 | 与业务高峰错峰、有容量承接的变更时段 |
| 回归验证 | 节点维护后核对 Ready、组件、挂载与业务连通 |

合格节点维护与直接重启机器的差别在窗口容量、排空动作、保护检查与记录留痕：

- 合格：低谷窗口并有余量，先 cordon 评估再 drain，核对 PDB 与副本冗余，逐节点升级，回归验证留记录。
- 不合格：高峰直接重启节点，cordon 当 drain 用，裸 Pod 被强删，没 PDB 就排空，维护完不摘 cordon、不留记录。

**底线：先确认容量与窗口再排空；cordon 不碰现役 Pod，drain 才驱逐；维护前查 PDB 与裸 Pod；先控制面后工作节点；运行时内核升级先 drain；维护后回归验证并记录。**

## 二、动手：按顺序升级集群并安全维护一个节点

1. 升级前四件事：快照、版本矩阵、PDB、回滚：

升级是高风险变更，快照与回滚路径没备好就动手，失败时只能现场拼环境；快照生成与校验见备份章节。

```bash
kubectl get nodes
# 预期：列出各节点 kubelet 版本；确认待升级工作负载配了 PDB，且预留调度余量
```

版本矩阵不允许跨小版本直跳，先升到中间版本；没有 PDB 的有状态服务，驱逐时可能整组不可用。

2. 读懂 cordon 与 drain 的边界：

两者行为完全不同，先在练习节点上看清各自效果，再在维护窗口执行。

```bash
kubectl cordon 节点名
# 预期：节点 Scheduling 列为 SchedulingDisabled；新 Pod 不再调度上来，原有 Pod 继续运行
kubectl get nodes
# 预期：节点状态仍 Ready，只是不可调度；现役 Pod 数量没有变化

kubectl drain 节点名 --ignore-daemonsets --delete-emptydir-data
# 预期：业务 Pod 被驱逐到其他节点；DaemonSet Pod 保留，emptyDir Pod 清空后疏散
```

drain 卡在 evicting pod 很久不动，先看是否有 PDB 阻止副本低于下限；确认被驱逐 Pod 都有控制器托管，再考虑是否加 --force。

3. 控制面升级：plan、apply、逐节点 node：

必须先升完控制面再动工作节点；多个控制面逐个升级，不能并行打断。

```bash
kubeadm upgrade plan
# 预期：列出当前版本与可升级版本，确认路径不跨小版本后再继续
kubeadm upgrade apply v1.30.x
# 预期：第一个控制面组件升级完成
kubeadm upgrade node
# 预期：其余控制面节点配置与证书对齐到目标版本
```

apply 中途失败先保留现场与快照，按报错回退组件；控制面未全部升完前，不要开始升级工作节点 kubelet。

4. 工作节点：drain → 升 kubelet → uncordon：

逐节点腾空后再维护，业务 Pod 已疏散到健康节点；升完必须摘 cordon，否则节点一直空着不接新 Pod。

```bash
kubectl drain 节点名 --ignore-daemonsets --delete-emptydir-data
# 预期：业务 Pod 疏散完成，DaemonSet Pod 保留
apt-get install -y kubelet kubeadm
systemctl daemon-reload
systemctl restart kubelet
kubectl uncordon 节点名
# 预期：节点恢复可调度，SchedulingDisabled 标记消失；版本不得高于 apiserver
kubectl get nodes
# 预期：该节点 Ready 且版本与控制面兼容
```

节点升完 NotReady，先核对 kubelet 版本是否高于 apiserver、cgroup 驱动是否一致；忘了 uncordon 时节点虽 Ready 却一直不接 Pod。

5. 运行时与内核升级、节点替换回归：

运行时升级会重启容器，内核升级通常要重启节点，都必须先 drain 并确认余量；替换/重装后核对节点 Ready、CoreDNS 与 CNI Pod Running、PV 挂载正常、核心端点可访问。

```bash
kubectl get pods -n kube-system
# 预期：CoreDNS、CNI、CSI 插件均 Running；再抽查业务命名空间 Pod 与 Service 连通性
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| drain 长时间停在 evicting pod | PDB 阻断驱逐，副本数低于允许下限 | 查该服务 PodDisruptionBudget 与当前可用副本 |
| drain 报裸 Pod 无法安全删除 | 存在无控制器管理的 Pod，删除后不回来 | kubectl get pods 核对每个 Pod 的控制器归属 |
| 加了 ignore-daemonsets 仍有 DS Pod 残留 | 正常行为，DaemonSet Pod 不被驱逐 | 确认残留的是 DS Pod，业务 Pod 已疏散 |
| 节点升级后 NotReady | kubelet 版本高于 apiserver 或 cgroup 驱动不一致 | 对比节点与 apiserver 版本，查 kubelet 日志 |
| 升级后集群网络不通 | CNI/CSI 插件未同步升级 | 查 kube-system 中 CNI、CSI Pod 状态与版本 |
| 维护完节点一直不接新 Pod | 执行 drain 后忘了 uncordon | get nodes 查 SchedulingDisabled 标记并摘牌 |
| 疏散后业务容量不足 | 其他节点余量不够承接副本 | 维护前核对集群剩余资源与各服务副本冗余 |

## 四、五个坑

1. **把 cordon 当成 drain 用**
   现象：重启 kubelet 或运行时时代理上的业务 Pod 被原地打断。
   原因：cordon 只停止新调度，现役 Pod 继续在节点上跑，没做排空。
   怎么避免：要腾空节点必须执行 drain，把业务 Pod 疏散到健康节点。

2. **裸 Pod 被删后以为会回来**
   现象：drain 驱逐或 --force 删除后业务直接中断，没有副本补位。
   原因：没有控制器托管的 Pod 被删后不会被重建。
   怎么避免：维护前先核对 Pod 归属，裸 Pod 要么迁回控制器管理，要么提前备份数据并手动恢复。

3. **用 --force 强删 PDB 保护下的业务 Pod**
   现象：副本瞬间跌破下限，有状态服务丢连接、起不来。
   原因：--force 绕过控制器与 PDB 约束删除 Pod。
   怎么避免：PDB 卡住时先扩副本或调整 PDB，不靠强制删除硬推进度。

4. **没做 drain 就重启 kubelet 或运行时**
   现象：节点上业务 Pod 被一并中断，有状态服务丢连接、本地缓存清空。
   原因：运行时与内核升级前未疏散业务 Pod。
   怎么避免：升级前必须先 drain 疏散，升完再 uncordon 恢复调度。

5. **维护不留记录、不验回归**
   现象：出问题回溯不到哪台节点、哪一步动了什么，回滚路径没走过。
   原因：维护结论只停在口头，未形成记录表与回归验证。
   怎么避免：记录时间、节点、动作、影响服务与结果，维护后核对组件、挂载与业务连通。

## 五、检查清单

```text
[ ] 维护窗口避开业务高峰，确认集群剩余容量能承接疏散副本
[ ] 知道 cordon 只停新调度、现役 Pod 继续跑，drain 才会驱逐疏散
[ ] 说得出 --ignore-daemonsets 含义：跳过 DS Pod，而不是把它们赶走
[ ] 分得清裸 Pod 与控制器管理 Pod，裸 Pod 被删后不会回来
[ ] 维护前核对各服务副本数、PDB 下限与本地数据，缺冗余先扩副本
[ ] 遇到 drain 卡在 evicting 先查 PDB，不直接用 --force 强删业务 Pod
[ ] 按控制面逐个升级、工作节点 drain → 升 kubelet → uncordon 顺序执行
[ ] 运行时与内核升级先 drain，确认其他节点容量承接疏散 Pod
[ ] 替换重装后核对节点 Ready、CoreDNS/CNI/CSI、PV 挂载与业务连通性
[ ] 每次维护留下记录表：时间、节点、动作、影响服务、结果与回滚路径
```
