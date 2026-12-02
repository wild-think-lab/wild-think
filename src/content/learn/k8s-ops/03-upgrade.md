---
title: 第 3 章 · 集群升级不回滚
module: 入门篇
summary: 版本约束与升级顺序，弃用 API 扫描，etcd 快照，逐台 drain，以及升级后验证清单。
minutes: 45
---

## 一、先弄懂它是什么

集群升级像给行驶中的列车换发动机：不能把整列车停下来大拆，也不能一节车厢跳到相隔两节的位置；必须先确认路线允许的停靠站，备份好行车记录，先换车头再逐节换车厢，每换完一节确认能跑再换下一节。顺序错了或没留退路，出问题时只能重建集群。

一句话定义：集群升级是按版本约束把控制面组件、kubelet 与配套插件逐级升到目标版本的过程；kubeadm 一次只允许升一个小版本，控制面先于 kubelet，工作节点逐台腾空后维护。边界：本章讲版本升级流程与检查清单；证书续期与 etcd 日常运维在第 12 章，灾难恢复在第 9 章。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 版本偏差（skew） | kubelet 版本不得高于 apiserver，跨小版本不允许跳级 |
| kubeadm upgrade | 官方升级命令，plan 看路径，apply 执行控制面升级 |
| 弃用 API | 在目标版本被移除或改名的接口，不先改造会导致清单失效 |
| etcd 快照 | 集群全部元数据的备份文件，升级失败时作为回滚依据 |
| drain | 腾空节点上的业务 Pod 并标记不可调度，维护前必做 |
| CoreDNS | 集群内服务名解析组件，网络就绪前一直 Pending 属正常 |
| CNI | 容器网络插件，版本必须兼容目标内核与 Kubernetes 版本 |
| CSI | 容器存储接口插件，升级后要确认卷挂载仍正常 |
| 容量余量 | 腾空一台节点后，其余节点接得住其 Pod 的资源与副本空间 |

## 二、动手：按清单完成一次可控升级

**Step 1｜确认版本偏差与升级路径**

为什么：先看当前版本与可升级版本，确认没有跨小版本跳级；kubelet 不能高于 apiserver，顺序反了节点会脱离支持范围。

```bash
kubectl get nodes
# 预期：列出节点与版本；记录当前 apiserver 与 kubelet 版本
kubeadm upgrade plan
# 预期：列出当前版本、可升级版本与差异；路径必须是相邻小版本，不允许 1.25 直跳 1.27
```

偏差排查：plan 提示版本不支持直跳，先升到中间小版本再继续；节点 kubelet 版本高于 apiserver 时，先把该节点 kubelet 降到匹配范围。

**Step 2｜升级前检查清单：API、快照、证书、PDB 与容量**

为什么：升级失败的代价远高于升级前多花的准备时间；这一步逐项排除会在新版本上炸掉的隐患，并留下可回滚的备份。

```bash
# 扫描弃用 API：对照目标版本清单，找出仍在用的旧接口
kubectl get ingresses -A -o yaml | grep -i apiVersion
# 预期：列出所有 Ingress 的 apiVersion；旧 v1beta1 类接口必须先改造

# etcd 快照并验证完整性
etcdctl snapshot save /backup/etcd.db --endpoints=192.0.2.10:2379
etcdctl snapshot status /backup/etcd.db
# 预期：快照文件生成；status 显示哈希与大小，说明文件可读可恢复

# 检查证书有效期
kubeadm certs check-expiration
# 预期：列出各证书有效期；存在 EXPIRED 先续期再升级

# 备份控制面配置目录，便于组件损坏时对照恢复
cp -a /etc/kubernetes /backup/kubernetes-etc
```

同时核对两项：关键服务都有 PDB，避免 drain 时被全量驱逐；其余节点的 requests 余量接得住被腾空节点的 Pod，没有 DaemonSet 与碎片把空间占死。

偏差排查：发现弃用 API 先改造清单并在预发验证；etcd 快照 status 报错就重新采集，不要拿不可读的备份去升级。

**Step 3｜升级控制面，一次一台**

为什么：控制面先升，全部控制面节点升完再动工作节点；多控制面集群逐台 apply，避免组件版本混杂。

```bash
# 在第一台控制面节点执行
kubeadm upgrade apply v1.30.x
# 预期：控制面组件升级完成；提示 kubelet 包随后单独升级
# 其余控制面节点重复同一命令，一次一台，观察 Ready 后再继续
```

偏差排查：apply 中途失败先看输出的最后一条错误；已备 etcd 快照时按第 9 章流程恢复，不要在节点上硬改 apiserver 数据。

**Step 4｜逐台升级工作节点：drain、升 kubelet、uncordon**

为什么：工作节点腾空后再维护，业务 Pod 疏散到健康节点；升完 kubelet 必须恢复调度，否则节点一直闲置。

```bash
# 在控制面腾空待维护节点
kubectl drain node-1 --ignore-daemonsets --delete-emptydir-data
# 预期：业务 Pod 被疏散；节点标记不可调度，只剩 DaemonSet 管理的 Pod
# 在 node-1 上升级组件
apt-get install -y kubelet=1.30.x-* kubeadm=1.30.x-*
kubeadm upgrade node
systemctl daemon-reload
systemctl restart kubelet
# 回到控制面恢复调度
kubectl uncordon node-1
# 预期：节点重新可调度；版本不高于 apiserver
```

偏差排查：drain 卡在 evicting pod，先查 PDB 是否阻断；升级后节点 NotReady，登节点看 kubelet 日志与运行时状态。

**Step 5｜升级后验证清单：节点、DNS、网络、存储、证书**

为什么：节点 Ready 只代表 kubelet 在线，网络解析、CNI 连通、卷挂载与证书都要单独验，这些常在升级后出问题。

```bash
kubectl get nodes
# 预期：全部 Ready，版本一致且 kubelet 不高于 apiserver
kubectl get pods -A | grep -v Running
# 预期：除正常 Pending 的系统组件外，没有 CrashLoopBackOff 或 ImagePullBackOff
kubectl get --raw /healthz
# 预期：apiserver 健康端点返回 ok
kubectl run net --image=registry.example.com/netshoot --rm -it -- sh -c "nslookup kubernetes.default"
# 预期：集群内服务名能解析；解析失败先查 CoreDNS 与 CNI
```

再逐项确认：CNI 插件 Pod 全部 Running，CSI 插件正常供给，现有 PVC 挂载可读写，`kubeadm certs check-expiration` 无过期。

偏差排查：Pod 跨节点不通先核对 CNI 版本与 MTU；卷挂不上按第 4 章六种原因排查；证书报错先校准节点时钟再续期。

**Step 6｜认清回滚边界**

为什么：Kubernetes 官方不支持原地降级，提前知道退路，失败时才不会误操作。

```text
控制面组件损坏：重装对应 kubeadm/kubelet 包并恢复 /etc/kubernetes 配置
元数据损坏：用 Step 2 的 etcd 快照按第 9 章流程恢复到新 data-dir
工作节点异常：逐台修复或重装 kubelet，不影响其余节点
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| plan 提示版本不允许跳级 | 当前与目标跨了小版本 | 按相邻小版本顺序先升中间版本 |
| 升级后旧清单报 404 或接口不存在 | 用到了目标版本已移除的弃用 API | 对照目标版本 API 清单改造对应资源 |
| drain 一直卡在 evicting pod | PDB 阻断驱逐，或副本无处可去 | `kubectl describe pdb`；核对其余节点容量 |
| 工作节点 NotReady，kubelet 起不来 | kubelet 版本与运行时/配置不匹配 | `journalctl -u kubelet`；核对版本与 cgroup 驱动 |
| 集群内服务名解析超时 | CoreDNS 未就绪或 CNI 异常 | 查 kube-system 中 CoreDNS Pod 与日志 |
| 现有 PVC 挂载失败 | CSI 插件版本不兼容或会话残留 | 查 CSI Pod 状态；按第 4 章卷问题排查 |
| 握手报 x509 证书错误 | 证书过期或节点时钟漂移 | `kubeadm certs check-expiration`；校准时间 |

## 四、五个坑

1. **跨小版本直接跳级**：kubeadm 只允许相邻小版本升级，跳级会让控制面组件与数据格式不兼容，中途失败后很难退回。先跑 plan 确认路径，必要时分多次升级。
2. **升级前不做 etcd 快照**：元数据一旦在升级中损坏，没有快照只能从备份重建集群，业务 Pod 与配置全部丢失。快照保存后必须用 status 验证可读，再开始 apply。
3. **控制面与 kubelet 一起乱升**：先升 kubelet 会让节点版本高于 apiserver，脱离支持范围；正确顺序是 plan 确认、控制面逐台 apply、再逐节点 drain 升 kubelet。
4. **忽略配套插件版本矩阵**：CNI、CSI、CoreDNS、metrics-server、Ingress Controller 不跟着目标版本适配，节点 Ready 也会出现网络不通、卷挂不上。升级前先确认各插件支持的版本范围。
5. **只验节点 Ready 就收尾**：Ready 不代表 DNS、网络、存储与证书正常，这些问题要到业务访问时才暴露。按 Step 5 清单逐项验证，留存结果后再关闭升级窗口。

## 五、检查清单

```text
[ ] 跑过 kubeadm upgrade plan，确认升级路径是相邻小版本
[ ] 扫描并处理了目标版本的弃用 API
[ ] etcd 快照已保存并用 snapshot status 验证可读
[ ] 检查过证书有效期，过期项已先续期
[ ] 关键服务有 PDB，且其余节点留有接盘 Pod 的容量余量
[ ] 备份了 /etc/kubernetes 控制面配置目录
[ ] 按控制面先、工作节点后的顺序，逐台 drain 升级并 uncordon
[ ] 升级后验证了节点 Ready、CoreDNS、CNI、CSI 挂载与证书
[ ] 知道官方不支持原地降级，退路是快照恢复或组件重装
```
