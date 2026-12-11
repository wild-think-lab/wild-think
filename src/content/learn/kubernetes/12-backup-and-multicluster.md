---
title: 第 12 章 · 备份、恢复与多集群
module: 熟练篇
summary: etcd 快照保存、校验与恢复流程，应用侧备份思路，备份必须演练可恢复。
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

集群备份像给账本留底：etcd 是总账本，所有对象定义、权限、CRD 都记在里面；YAML 是单据副本，PV 是仓库实物。只复印账本不拍仓库，恢复出来只是空架子。备份能不能用，要靠定期在另一处恢复出来跑通来证明，从没搬进过新仓库的单据不算备份。本章讲两类备份：etcd 快照保存集群整体状态，应用侧工具按命名空间导出工作负载清单并对接存储快照；多集群只讲隔离与容灾边界，PV 快照依赖 CSI 与存储后端能力。

### etcd 这份总账本存了什么

apiserver 不持久化业务数据，它把集群期望状态写进 etcd：Deployment、Service、ConfigMap、Secret、RBAC 规则、CRD 定义都在里面。快照恢复出来的是“系统应该长什么样”，而不是 PV 卷里的真实业务数据。

### 快照是一次一致性拷贝

快照 snapshot 是 etcd 数据目录在某一时点的一致性拷贝文件。save 命令在前台由 etcd 自己保证拷贝期间数据一致，拷出来的文件可以作为整个集群状态的恢复点。快照文件必须经过 status 校验哈希与 revision，确认没有写坏、没有拷断，才算可用；只看文件大小存在不代表能恢复。

### 应用侧备份与卷快照分工

按命名空间找回单个服务，用集群级备份工具导出工作负载清单更顺手；PV 里的真实数据要另配卷快照或文件级备份。只恢复 YAML 声明、没带卷数据，业务架子起来了库却是空的。三类内容各有方案：etcd 快照管对象定义，清单导出管工作负载编排，CSI 快照或文件拷贝管卷内数据。

### 恢复顺序与恢复前提

etcd 恢复时不能让 apiserver 继续往旧库写数据，否则恢复过程被新写入干扰。restore 生成一套新数据目录，再改 etcd 启动参数指向它，避免覆盖现役目录出意外。恢复顺序固定：先 CRD 定义，再控制器与工作负载，最后数据入口；顺序反了，工作负载引用不到自定义资源会反复报错。

### RTO、异地存放与保留策略

RTO 是从故障到业务恢复可用允许的最长耗时，需要用一次真实演练量出来，而不是拍脑袋写在文档里。备份文件要放到与集群不同的存储位置，本地同一块盘损坏时本地备份一起没掉。保留最近多份，按变更节奏定周期，过期备份按策略清理；敏感备份要加密存放。

### 多集群是隔离与容灾，不是备份

另一个集群不等于备份：复制过去的配置可能同样被改坏，两个集群同时受错误发布影响。多集群解决的是故障隔离与异地切换，它提供的是“另一个活的环境”，而不是“可回滚到某时点的快照”。跨集群灾备仍需定期备份与恢复演练兜底。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| etcd | 集群状态数据库，apiserver 把所有对象数据存在这里 |
| 快照 | etcd 数据的一致性拷贝文件，可用于恢复整个集群状态 |
| 证书三件套 | 访问 etcd TLS 用的 CA 证书、客户端证书与私钥参数 |
| data-dir | etcd 本地数据目录，restore 时可指向新目录再改启动参数 |
| 清单导出 | 按命名空间导出资源定义，不包含卷内真实数据 |
| RTO | 从故障到业务恢复可用允许的最长耗时 |
| 异地存放 | 备份文件放到与集群不同的存储位置，防同时损坏 |
| CSI 快照 | 存储插件提供的卷快照能力，备份 PV 内真实数据 |

合格备份与纸面备份的差别在校验、分工、顺序、异地与演练：

- 合格：快照带齐证书参数保存并跑 status 校验；分清对象定义、清单、卷数据三类备份；恢复先 CRD 再工作负载最后数据；备份异地多份；在练习环境完整走过恢复并记录耗时。
- 不合格：只 etcd 不管 PV；存完不校验；恢复不停 apiserver；备份留在本地同一块盘；拿多集群当备份替代，从没演练过恢复。

**底线：etcd 快照保存后必须 status 校验；PV 数据另配卷快照；恢复前停 apiserver 并落到新目录；先 CRD 后负载最后数据；备份异地保留多份；多集群不替代备份；每次备份策略调整后都要在练习环境验证可恢复。**

## 二、动手：做一次 etcd 快照并走完恢复演练

1. 确认 etcd 端点与证书路径：

etcd 走 TLS 认证，缺证书参数会连不上；先确认端点与三个证书文件在位。

```bash
kubectl get pods -n kube-system -l component=etcd
# 预期：看到 etcd 成员 Pod；练习单机时端点为 https://127.0.0.1:2379
ls /etc/kubernetes/pki/etcd/
# 预期：ca.crt、server.crt、server.key 在位；路径随 kubeadm 部署固定
```

证书路径不对时报 certificate signed by unknown authority；先核对 pki/etcd 目录文件名，不要跳过 cacert 参数。

2. 保存快照并校验可用性：

快照是一致性拷贝，save 时 etcd 在前台保证数据一致；三个证书参数缺一不可，保存后立刻用 status 校验文件可用。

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

status 报损坏或哈希不一致，说明快照没写完就被拷贝；重新 save 一次，备份频率按变更节奏定，保留最近多份并异地存放。

3. 应用侧清单备份：

etcd 快照恢复的是集群整体状态，按命名空间找回单个服务更适合清单导出工具；PV 真实数据要另配卷快照，否则只备份了声明。

```bash
velero backup create app-2026-12-01 --include-namespaces app
# 预期：备份任务创建；清单导出 app 命名空间的资源定义
velero backup describe app-2026-12-01 --details
# 预期：查看备份包含的资源与卷快照状态；缺失 PV 快照会在详情里标出
```

只恢复 YAML 后发现 PV 数据没回来，是没配 CSI 快照或文件级备份；恢复顺序先 CRD、再工作负载、最后数据。

4. restore 到新数据目录：

etcd 恢复时不能让 apiserver 继续写旧数据；restore 生成一套新数据目录，再改 etcd 启动参数指向它，避免覆盖现役目录。

```bash
# 在控制面停掉 apiserver；静态 Pod 可先把清单移出 manifests 目录
systemctl stop kube-apiserver 2>/dev/null || true

ETCDCTL_API=3 etcdctl snapshot restore /backup/etcd-2026-12-01.db \
  --data-dir=/var/lib/etcd-restore \
  --initial-cluster=k8s-node-1=https://192.0.2.10:2380 \
  --initial-advertise-peer-urls=https://192.0.2.10:2380
# 预期：数据重建到 /var/lib/etcd-restore；目录结构完整
```

修改 etcd 启动参数 data-dir 指向新目录，再启动 etcd 与 apiserver。恢复后 apiserver 起不来，先看数据目录权限与启动参数；初始集群配置只在单成员恢复时按实际填写。

5. 验证恢复结果并记录 RTO：

备份只有恢复到能跑才算数；恢复后必须核对对象数量、节点状态与业务端点，记录实际耗时作为 RTO 参考。

```bash
kubectl get nodes
# 预期：节点状态与快照时点一致；不要把恢复集群直接接生产流量
kubectl get pods -A
# 预期：命名空间、控制器与 Pod 定义回到快照时点；再核对 Service 与配置
```

缺对象说明快照时点之后的变更没包含在内；定期在空集群或练习环境演练恢复，验证清单、耗时与步骤都跑得通。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| snapshot save 报证书未知颁发者 | 缺 cacert 或证书路径错 | 核对 pki/etcd 下 ca.crt、server.crt、server.key |
| snapshot status 哈希版本异常 | 快照拷贝未完成或文件损坏 | 重新 save；确认写入完成后再复制到异地 |
| restore 后 apiserver 读不到数据 | 没停 apiserver 就恢复，或 data-dir 未改 | 先停 apiserver；核对 etcd.yaml 启动参数指向新目录 |
| 清单恢复后业务是空库 | 只导出资源声明，没配 PV 快照 | 查备份详情的卷快照状态；补 CSI 快照或文件级备份 |
| 恢复顺序错乱 CRD 缺失 | 先恢复工作负载后恢复 CRD | 先恢复 CRD，再恢复控制器与服务，最后恢复数据 |
| 备份只存在本地同一块盘 | 没有异地存放，主机损坏即备份全丢 | 备份推到独立对象存储或异地介质，保留多份 |
| 从未做过恢复演练 | 备份可用性未经验证，出事才发现恢复不了 | 在练习集群按 restore 全流程走一遍并记录耗时 |
| 多集群被当作备份使用 | 混淆了状态复制与可回滚快照 | 复核灾备设计：双活复制之外仍需定期快照与演练 |

## 四、五个坑

1. **只备份 etcd 不管 PV 数据**
   现象：恢复后服务架子还在，挂载卷里的业务库是空的。
   原因：etcd 快照里只有对象定义，Pod 挂的卷里真实业务数据不在其中。
   怎么避免：PV 靠 CSI 快照或文件级备份另做方案，备份清单里写明卷数据来源。

2. **快照保存后不跑 status 校验**
   现象：出事恢复时发现快照损坏，哈希或 revision 对不上。
   原因：文件拷出来不等于可恢复，写入中断、磁盘错误都会让快照损坏。
   怎么避免：每次 save 后立刻 snapshot status 核对哈希与 revision，并定期做恢复演练。

3. **恢复时不停 apiserver 直接 restore**
   现象：restore 过程被新写入干扰，目录状态混乱，apiserver 起不来。
   原因：apiserver 继续往旧 etcd 写数据，恢复过程无法干净落库。
   怎么避免：先停 apiserver，restore 到新 data-dir，改完启动参数再逐个拉起。

4. **备份文件留在集群本地同一块盘**
   现象：节点磁盘损坏或误删 etcd 目录时，本地备份一起没掉。
   原因：快照与现役数据放在同一故障域内，没有异地冗余。
   怎么避免：快照与应用备份推到异地对象存储，保留最近多份，按周期清理过期备份。

5. **把多集群当成备份替代品**
   现象：错误配置同步到第二个集群，两边一起坏，无法回滚到干净时点。
   原因：另一个集群是活环境，复制过去的配置可能同样被改坏，它不是可回滚快照。
   怎么避免：多集群只用于隔离与容灾切换，定期备份与恢复演练单独建设，两者互不替代。

## 五、检查清单

```text
[ ] 会用 snapshot save 带齐三个证书参数保存 etcd 快照
[ ] 会用 snapshot status 校验快照哈希、revision 与大小
[ ] 知道恢复前先停 kube-apiserver，restore 到新 data-dir 并改启动参数
[ ] 说得出 etcd 备份对象定义、清单导出备份编排、PV 靠卷快照三者分工
[ ] 知道恢复顺序：先 CRD、再工作负载、最后数据
[ ] 备份文件异地存放、保留多份，按节奏定期生成
[ ] 在练习环境完整走过一次恢复，并核对节点、Pod 与 Service 状态
[ ] 清楚多集群只是隔离与容灾边界，不能替代可回滚的定期备份
[ ] 备份策略记录了保留份数、加密要求与过期清理周期
[ ] 演练记录了实际恢复耗时，作为 RTO 评估依据
```
