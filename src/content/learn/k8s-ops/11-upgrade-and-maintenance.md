---
title: 第 11 章 · 集群升级与节点维护
module: 进阶篇
summary: 升级顺序与验证，drain/cordon 边界，运行时与内核升级，五个升级后出事的原因。
minutes: 45
---

## 一、先弄懂它是什么

节点维护像给一段轨道换枕木：先立"暂停上客"牌子（cordon），再把车上乘客转运出去（drain），轨道修好后摘牌子恢复通行；只立牌子不转运，车上的人还留在原地，维修时照样被打断。升级则是按固定顺序逐级换设备，跳级、漏件、不验回滚，事后都会变成事故。

一句话定义：本章讲集群版本升级顺序、节点日常维护的隔离与驱逐边界、容器运行时与内核升级注意，以及升级后就地出事的常见根因；边界：etcd 备份与证书续期细节在第 12 章，升级前检查清单与弃用 API 扫描配合第 3 章使用。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| cordon | 把节点标记为不可调度，只阻止新 Pod 落到该节点，现役 Pod 继续跑 |
| drain | 先 cordon 再驱逐节点上的业务 Pod，把它们疏散到其他节点 |
| DaemonSet Pod | 由 DaemonSet 控制器在每个节点上保障的 Pod，drain 默认不驱逐它 |
| 裸 Pod | 没有任何控制器（Deployment、StatefulSet 等）管理的 Pod，被删后不会再回来 |
| PDB | PodDisruptionBudget，自愿中断期间允许最少可用副本数，会阻断越线的驱逐 |
| --ignore-daemonsets | drain 时忽略 DaemonSet 管理的 Pod，不尝试驱逐它们 |
| --delete-emptydir-data | 允许驱逐使用 emptyDir 的 Pod，清空临时目录数据 |
| --force | 强制删除无控制器管理的裸 Pod，风险是这些 Pod 不会被重建 |

## 二、动手：按顺序升级集群并安全维护一个节点

**Step 1｜升级前四件事：快照、版本矩阵、PDB、回滚**

为什么：升级是高风险变更，快照与回滚路径没备好就动手，失败时只能现场拼环境。

```bash
ETCDCTL_API=3 etcdctl snapshot save /backup/etcd-upgrade.db \
  --endpoints=https://127.0.0.1:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt \
  --key=/etc/kubernetes/pki/etcd/server.key
# 预期：快照写入完成；再用 snapshot status 校验哈希与 revision
```

```bash
# 核对版本路径：kubeadm 每次只升一个小版本，kubelet 不得高于 apiserver
kubectl get nodes
# 预期：列出各节点 kubelet 版本；确认待升级工作负载配了 PDB，且预留了调度余量
```

偏差排查：版本矩阵不允许跨小版本直跳，先升到中间版本；没有 PDB 的有状态服务，驱逐时可能整组不可用。

**Step 2｜读懂 cordon 与 drain 的边界**

为什么：两者常被混用，但行为完全不同；先在练习节点上看清各自效果，再在维护窗口执行。

```bash
kubectl cordon （节点名）
# 预期：节点 Scheduling 列为 SchedulingDisabled；新 Pod 不再调度上来，原有 Pod 继续运行
kubectl get nodes
# 预期：节点状态仍 Ready，只是不可调度；现役 Pod 数量没有变化
```

```bash
kubectl drain （节点名） --ignore-daemonsets --delete-emptydir-data
# 预期：业务 Pod 被驱逐到其他节点；DaemonSet Pod 保留在本节点，emptyDir Pod 被清空后疏散
```

边界逐条：`cordon` 只停新调度，不碰现役 Pod；`drain` 先做 cordon 再驱逐。DaemonSet 管理的 Pod 不会被 drain 驱逐，它由 DaemonSet 在本节点保障；裸 Pod 没有控制器，一旦被删除就不会再回来。`--ignore-daemonsets` 的含义是跳过 DaemonSet Pod 的驱逐，而不是把它们赶走。

偏差排查：drain 卡在 `evicting pod` 很久不动，先看是否有 PDB 阻止副本低于下限；要先确认被驱逐的 Pod 都有控制器托管，再考虑是否加 `--force`。

**Step 3｜控制面升级：plan、apply、逐节点 node**

为什么：必须先升完控制面再动工作节点；多个控制面要逐个升级，不能并行打断。

```bash
kubeadm upgrade plan
# 预期：列出当前版本与可升级版本，确认路径不跨小版本后再继续

# 第一个控制面节点执行
kubeadm upgrade apply v1.30.x
# 预期：控制面组件升级完成；其余控制面节点执行 node 子命令跟随
kubeadm upgrade node
# 预期：该控制面配置与证书对齐到目标版本
```

偏差排查：apply 中途失败，先保留现场与快照，按报错回退组件；控制面未全部升完前，不要开始升级工作节点 kubelet。

**Step 4｜工作节点：drain → 升 kubelet → uncordon**

为什么：逐节点腾空后再维护，业务 Pod 已疏散到健康节点；升完必须摘 cordon，否则节点一直空着不接新 Pod。

```bash
kubectl drain （节点名） --ignore-daemonsets --delete-emptydir-data
# 预期：业务 Pod 疏散完成；DaemonSet Pod 保留
# 升级 kubeadm 与 kubelet 包，重启 kubelet
apt-get install -y kubelet kubeadm
systemctl daemon-reload
systemctl restart kubelet
kubectl uncordon （节点名）
# 预期：节点恢复可调度，SchedulingDisabled 标记消失；版本不得高于 apiserver
kubectl get nodes
# 预期：该节点 Ready 且版本与控制面兼容
```

偏差排查：节点升完 NotReady，先核对 kubelet 版本是否高于 apiserver、cgroup 驱动是否一致；忘了 `uncordon` 时节点虽 Ready 却一直不接 Pod。

**Step 5｜运行时与内核升级注意、升级后验证**

为什么：容器运行时升级会重启节点上的容器，必须先 drain；内核升级通常要重启节点，余量不足时业务会受影响。

```text
① containerd 等运行时逐节点升级：先 drain，再换包重启，最后 uncordon
② 内核升级需重启节点：同样先腾空，确认其他节点容量够承接疏散 Pod
③ 升级后验证：节点 Ready、CoreDNS 与 CNI Pod Running、PV 挂载正常、核心业务端点可访问
```

```bash
kubectl get pods -n kube-system
# 预期：CoreDNS、CNI、CSI 插件均 Running；再抽查业务命名空间 Pod 与 Service 连通性
```

偏差排查：升级后网络不通，先核对 CNI/CSI 是否跟随版本升级；部署失败且日志提示 API 不存在，是用到了已被移除的废弃 API。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| drain 长时间停在 evicting pod | PDB 阻断驱逐，副本数低于允许下限 | 查该服务 PodDisruptionBudget 与当前可用副本 |
| drain 报裸 Pod 无法安全删除 | 存在无控制器管理的 Pod，删除后不回来 | `kubectl get pods` 核对每个 Pod 的控制器归属 |
| 加了 ignore-daemonsets 仍有 DS Pod 残留 | 这是正常行为，DaemonSet Pod 不被驱逐 | 确认残留的是 DaemonSet Pod，业务 Pod 已疏散 |
| 节点升级后 NotReady | kubelet 版本高于 apiserver 或 cgroup 驱动不一致 | 对比节点与 apiserver 版本，查 kubelet 日志 |
| 升级后集群网络不通 | CNI/CSI 插件未同步升级 | 查 kube-system 中 CNI、CSI Pod 状态与版本 |
| 升级后业务部署失败 | 用到已被新版本移除的废弃 API | 扫描清单中的 API 组，对照版本弃用说明 |
| 维护完节点一直不接新 Pod | 执行了 drain 后忘了 uncordon | `kubectl get nodes` 查 SchedulingDisabled 标记并摘牌 |

## 四、五个坑

1. **把 cordon 当成 drain 用**：cordon 只停止新调度，现役 Pod 继续在节点上跑；以为立了牌子乘客就转运了，重启 kubelet 或运行时时代理上的业务 Pod 会被原地打断。要腾空节点必须执行 drain。
2. **裸 Pod 被删后以为会回来**：没有控制器托管的 Pod，drain 驱逐或 `--force` 删除后不会被重建，业务直接中断。维护前先核对 Pod 归属，裸 Pod 要么迁回控制器管理，要么提前备份数据并手动恢复。
3. **用 --force 强删 PDB 保护下的业务 Pod**：`--force` 会绕过控制器与 PDB 的约束删除 Pod，副本瞬间跌破下限，有状态服务可能丢连接、起不来。PDB 卡住时先扩副本或调整 PDB，不靠强制删除硬推进度。
4. **没做 drain 就重启 kubelet 或运行时**：节点上的业务 Pod 被一并中断，有状态服务丢连接、本地缓存清空。运行时与内核升级前必须先 drain 疏散，升完再 uncordon 恢复调度。
5. **升级前不留快照、不验回滚**：快照存在但从没恢复过，真出事时不知道恢复步骤；版本、配置与旧包也没留退路。升级前先备 etcd 快照并验证可用，记录旧版本包位置，回滚路径在演练中走过一次。

## 五、检查清单

```text
[ ] 升级前备 etcd 快照并用 status 校验，确认版本路径不跨小版本
[ ] 知道 cordon 只停新调度、现役 Pod 继续跑，drain 才会驱逐疏散
[ ] 说得出 --ignore-daemonsets 的含义：跳过 DS Pod，而不是把它们赶走
[ ] 分得清裸 Pod 与控制器管理的 Pod，知道裸 Pod 被删后不会回来
[ ] 遇到 drain 卡在 evicting 先查 PDB，不直接用 --force 强删业务 Pod
[ ] 按控制面逐个升级、工作节点 drain → 升 kubelet → uncordon 的顺序执行
[ ] 运行时与内核升级先 drain，确认其他节点容量承接疏散 Pod
[ ] 升级后核对节点 Ready、CoreDNS/CNI/CSI 状态、PV 挂载与业务连通性
```
