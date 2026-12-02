---
title: 第 12 章 · 备份、恢复与多集群
module: 熟练篇
summary: etcd 快照保存、校验与恢复流程，应用侧备份思路，备份必须演练可恢复。
minutes: 50
---

## 一、先弄懂它是什么

集群备份像给账本留底：etcd 是总账本（所有对象、权限、CRD 都在里面），YAML 是单据副本，PV 是仓库实物；只复印账本不拍仓库，恢复出来是空架子。恢复能力要靠定期演练证明，从没搬进过新仓库的单据不算备份。

一句话定义：本章讲两类备份——etcd 快照保存集群状态（对象定义、RBAC、CRD），应用侧工具（如 Velero）按命名空间导出工作负载清单并对接存储快照。边界：多集群只讲动机与代价边界，具体联邦与 GitOps 分发在多集群章节；PV 块级快照依赖 CSI 与存储后端能力。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| etcd | 集群状态数据库，apiserver 把所有对象数据存在这里 |
| 快照（snapshot） | etcd 数据的一致性拷贝文件，可用于恢复整个集群状态 |
| --cacert/--cert/--key | 访问 etcd TLS 用的 CA 证书、客户端证书与私钥三个参数 |
| data-dir | etcd 本地数据目录，restore 时可指向新目录再改启动参数 |
| Velero | 集群级备份恢复工具，按命名空间导出资源清单，可对接 PV 快照 |
| RTO | 恢复目标时间，从故障到业务恢复可用允许的最长耗时 |
| 异地存放 | 备份文件放到与集群不同的存储位置，防机房或本地盘同时损坏 |
| CSI 快照 | 存储插件提供的卷快照能力，备份 PV 内真实数据 |

## 二、动手：做一次 etcd 快照并走完恢复演练

**Step 1｜确认前提：etcd 端点与证书路径**

为什么：etcd 走 TLS 认证，缺证书参数会连不上；先确认端点与三个证书文件在位。

```bash
kubectl get pods -n kube-system -l component=etcd
# 预期：看到 etcd 成员 Pod；练习单机时端点为 https://127.0.0.1:2379
ls /etc/kubernetes/pki/etcd/
# 预期：ca.crt、server.crt、server.key 在位；路径随 kubeadm 部署固定
```

偏差排查：证书路径不对时报 certificate signed by unknown authority；先核对 pki/etcd 目录文件名，不要跳过 --cacert。

**Step 2｜snapshot save 保存快照，带齐三个证书参数**

为什么：快照是一致性拷贝，save 时 etcd 在前台保证数据一致；三个证书参数缺一不可，保存后立刻用 status 校验文件可用。

```bash
ETCDCTL_API=3 etcdctl snapshot save /backup/etcd-2026-12-01.db \
  --endpoints=https://127.0.0.1:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt \
  --key=/etc/kubernetes/pki/etcd/server.key
# 预期：写入 snapshot db file 完成；文件落在 /backup 目录
```

```bash
ETCDCTL_API=3 etcdctl snapshot status /backup/etcd-2026-12-01.db -w table
# 预期：显示 hash、revision、total key 与大小；status 成功才算备份可用
```

偏差排查：status 报损坏或哈希不一致，说明快照没写完就被拷贝；重新 save 一次，备份频率按变更节奏定（如每 30min），保留最近多份并异地存放。

**Step 3｜应用侧备份：Velero 导出命名空间清单（概念与命令）**

为什么：etcd 快照恢复的是集群整体状态，按命名空间找回单个服务更适合 Velero；PV 真实数据要另配卷快照，否则只备份了声明。

```bash
velero backup create app-2026-12-01 --include-namespaces app
# 预期：备份任务创建；清单导出 app 命名空间的资源定义
velero backup describe app-2026-12-01 --details
# 预期：查看备份包含的资源与卷快照状态；缺失 PV 快照会在详情里标出
```

偏差排查：只恢复 YAML 后发现 PV 数据没回来，是没配 CSI 快照或文件级备份；恢复顺序先 CRD、再工作负载、最后数据。

**Step 4｜restore 前先停 kube-apiserver，恢复到新数据目录**

为什么：etcd 恢复时不能让 apiserver 继续写旧数据；restore 生成一套新数据目录，再改 etcd 启动参数指向它，避免覆盖现役目录出意外。

```bash
# 在控制面停掉 apiserver；静态 Pod 可先把清单移出 manifests 目录
systemctl stop kube-apiserver 2>/dev/null || true
# 或把 /etc/kubernetes/manifests/kube-apiserver.yaml 移出 manifests 目录

ETCDCTL_API=3 etcdctl snapshot restore /backup/etcd-2026-12-01.db \
  --data-dir=/var/lib/etcd-restore \
  --initial-cluster=k8s-node-1=https://192.0.2.10:2380 \
  --initial-advertise-peer-urls=https://192.0.2.10:2380
# 预期：数据重建到 /var/lib/etcd-restore；目录结构完整
```

```bash
# 修改 etcd 启动参数 --data-dir 指向新目录，再启动 etcd 与 apiserver
# 核对 /etc/kubernetes/manifests/etcd.yaml 中 --data-dir=/var/lib/etcd-restore
# 预期：etcd 起来后 apiserver 重新挂上；kubectl get nodes 能读到旧状态
```

偏差排查：恢复后 apiserver 起不来，先看 etcd 数据目录权限与 --data-dir 是否一致；初始集群配置只在单成员恢复时按实际填写，多成员恢复要按成员拓扑处理。

**Step 5｜验证恢复结果：资源、节点与业务连通**

为什么：备份只有恢复到能跑才算数；恢复后必须核对对象数量、节点状态与业务端点，记录实际耗时作为 RTO 参考。

```bash
kubectl get nodes
# 预期：节点状态与快照时点一致；不要把恢复集群直接接生产流量
kubectl get pods -A
# 预期：命名空间、控制器与 Pod 定义回到快照时点；再核对 Service 与配置
```

偏差排查：缺对象说明快照时点之后的变更没包含在内；定期在空集群或练习环境演练恢复，验证清单、耗时与步骤都跑得通。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| snapshot save 报证书未知颁发者 | 缺 --cacert 或证书路径错 | 核对 /etc/kubernetes/pki/etcd 下 ca.crt、server.crt、server.key |
| snapshot status 哈希/版本异常 | 快照拷贝未完成或文件损坏 | 重新 save；确认备份写入完成后再复制到异地 |
| restore 后 apiserver 读不到数据 | 没停 apiserver 就恢复，或 --data-dir 未改 | 先停 apiserver；核对 etcd.yaml 启动参数指向新目录 |
| Velero 恢复后业务是空库 | 只导出了资源声明，没配 PV 快照 | 查备份详情的卷快照状态；补 CSI 快照或文件级备份 |
| 恢复顺序错乱、CRD 缺失 | 先恢复工作负载后恢复 CRD | 先恢复 CRD，再恢复控制器与服务，最后恢复数据 |
| 备份只存在本地同一块盘 | 没有异地存放，主机损坏即备份全丢 | 备份推到独立对象存储或异地介质，保留多份 |
| 从未做过恢复演练 | 备份可用性未经验证，出事才发现恢复不了 | 在练习集群按 restore 全流程走一遍并记录耗时 |

## 四、五个坑

1. **只备份 etcd 不管 PV 数据**：etcd 快照里只有对象定义，Pod 挂的卷里真实业务数据不在其中；恢复后服务架子还在、库是空的。PV 要靠 CSI 快照或文件级备份另做方案。
2. **快照保存后不跑 status 校验**：文件拷出来不等于可恢复，写入中断、磁盘错误都会让快照损坏。每次 save 后立刻 `snapshot status` 核对哈希与 revision，并定期做恢复演练。
3. **恢复时不停 apiserver 直接 restore**：apiserver 继续往旧 etcd 写数据，恢复过程会被新写入干扰，目录状态也可能混乱。先停 apiserver，restore 到新 data-dir，改完启动参数再逐个拉起。
4. **备份文件留在集群本地同一块盘**：节点磁盘损坏、误删 etcd 目录时本地备份一起没掉。快照与应用备份要推到异地对象存储，保留最近多份，按周期清理过期备份。
5. **把多集群当成备份替代品**：另一个集群不是备份，复制过去的配置可能同样被改坏；跨集群灾备要分清"状态复制"与"可回滚快照"，多集群解决的是隔离与容灾切换，不能替代定期备份演练。

## 五、检查清单

```text
[ ] 会用 snapshot save 带齐 --cacert/--cert/--key 三个参数保存 etcd 快照
[ ] 会用 snapshot status -w table 校验快照哈希、revision 与大小
[ ] 知道恢复前先停 kube-apiserver，restore 到新 data-dir 并改启动参数
[ ] 说得出 etcd 备份对象定义、Velero 备份命名空间清单、PV 靠卷快照三者分工
[ ] 知道恢复顺序：先 CRD、再工作负载、最后数据
[ ] 备份文件异地存放、保留多份，按节奏定期生成
[ ] 在练习环境完整走过一次恢复，并核对节点、Pod 与 Service 状态
[ ] 清楚多集群只是隔离与容灾边界，不能替代可回滚的定期备份
```
