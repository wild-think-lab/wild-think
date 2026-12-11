---
title: 第 3 章 · 集群升级不回滚
module: 入门篇
summary: 版本约束与升级顺序，弃用 API 扫描，etcd 快照，逐台 drain，以及升级后验证清单。
minutes: 45
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「k8s-ops」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

集群升级像给行驶中的列车换发动机：不能把整列车停下来大拆，也不能一节车厢跳到相隔两节的位置；必须先确认路线允许的停靠站，备份好行车记录，先换车头再逐节换车厢，每换完一节确认能跑再换下一节。顺序错了或没留退路，出问题时只能重建集群。集群升级是按版本约束把控制面组件、kubelet 与配套插件逐级升到目标版本的过程；kubeadm 一次只允许升一个小版本，控制面先于 kubelet，工作节点逐台腾空后维护。本章讲版本升级流程与检查清单；证书续期与 etcd 日常运维另有章节，灾难恢复流程不在此重复。

### 版本偏差与跳级约束

版本偏差指 kubelet 版本不得高于 apiserver，跨小版本不允许跳级。kubeadm upgrade plan 先看当前版本与可升级版本，路径必须是相邻小版本，不允许 1.25 直跳 1.27。plan 提示不支持直跳时，先升到中间小版本再继续；节点 kubelet 版本高于 apiserver 时，先把该节点 kubelet 降到匹配范围。

### 升级前的隐患排除与退路

升级失败的代价远高于升级前多花的准备时间。升级前要扫描弃用 API、留存 etcd 快照并验证可读、检查证书有效期、确认关键服务有 PDB、其余节点留有接盘容量。弃用 API 在目标版本被移除或改名，不先改造会导致清单失效；快照保存后必须 status 验证可读，再开始 apply。

### 控制面先于工作节点

控制面先升，全部控制面节点升完再动工作节点；多控制面集群逐台 apply，避免组件版本混杂。工作节点腾空后再维护，业务 Pod 疏散到健康节点；升完 kubelet 必须恢复调度，否则节点一直闲置。先升 kubelet 会让节点版本高于 apiserver，脱离支持范围，顺序不能反。

### 配套插件版本矩阵

CNI、CSI、CoreDNS、metrics-server、Ingress Controller 要跟着目标版本适配。节点 Ready 只代表 kubelet 在线，配套插件不兼容，照样会出现网络不通、卷挂不上。升级前先确认各插件支持的版本范围；CNI 版本必须兼容目标内核与 Kubernetes 版本，CSI 升级后要确认卷挂载仍正常。

### 升级后验证范围

节点 Ready 不代表 DNS、网络、存储与证书正常，这些问题要到业务访问时才暴露。验证要覆盖：节点版本一致且 kubelet 不高于 apiserver，除正常 Pending 的系统组件外无 CrashLoopBackOff，集群内服务名能解析，CNI 插件 Pod 全部 Running，CSI 正常供给，现有 PVC 挂载可读写，证书无过期。

### 回滚边界

Kubernetes 官方不支持原地降级。控制面组件损坏时重装对应 kubeadm/kubelet 包并恢复 /etc/kubernetes 配置；元数据损坏用升级前 etcd 快照按恢复流程回到新 data-dir；工作节点异常逐台修复或重装 kubelet，不影响其余节点。提前知道退路，失败时才不会误操作。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 版本偏差 | kubelet 不得高于 apiserver，跨小版本不允许跳级 |
| kubeadm upgrade | 官方升级命令，plan 看路径，apply 执行控制面升级 |
| 弃用 API | 目标版本被移除或改名的接口，不改造会导致清单失效 |
| etcd 快照 | 集群全部元数据备份文件，升级失败时作为回滚依据 |
| drain | 腾空节点业务 Pod 并标记不可调度，维护前必做 |
| CoreDNS | 集群内服务名解析组件，网络就绪前 Pending 属正常 |
| CNI | 容器网络插件，版本必须兼容目标内核与 Kubernetes 版本 |
| CSI | 容器存储接口插件，升级后确认卷挂载仍正常 |
| 容量余量 | 腾空一台节点后，其余节点接得住其 Pod 的资源空间 |

合格升级与仓促升级的差别在路径确认、准备退路、顺序控制与验证覆盖：

- 合格：plan 确认相邻版本，扫弃用 API，快照验证可读，PDB 与余量核对，控制面先逐台再升节点，验证 DNS 网络存储证书。
- 不合格：跨版本跳级，无快照直接 apply，控制面与 kubelet 乱升，忽略插件矩阵，只看节点 Ready 就收尾。

**底线：先 plan 确认相邻小版本；弃用 API 先改造；etcd 快照验证可读；控制面先于工作节点逐台 drain 升级；配套插件版本对齐；升级后逐项验证网络存储证书；认清不支持原地降级，退路是快照恢复或组件重装。**

## 二、动手：按清单完成一次可控升级

1. 确认版本偏差与升级路径：

先看当前版本与可升级版本，确认没有跨小版本跳级；kubelet 不能高于 apiserver，顺序反了节点会脱离支持范围。

```bash
kubectl get nodes
# 预期：列出节点与版本；记录当前 apiserver 与 kubelet 版本
kubeadm upgrade plan
# 预期：列出当前版本、可升级版本与差异；路径必须是相邻小版本
```

plan 提示版本不支持直跳，先升到中间小版本再继续；节点 kubelet 版本高于 apiserver 时，先把该节点 kubelet 降到匹配范围。

2. 升级前检查：API、快照、证书、PDB 与容量：

逐项排除会在新版本上炸掉的隐患，并留下可回滚的备份。

```bash
kubectl get ingresses -A -o yaml | grep -i apiVersion
# 预期：列出所有 Ingress 的 apiVersion；旧 v1beta1 类接口必须先改造

etcdctl snapshot save /backup/etcd.db --endpoints=192.0.2.10:2379
etcdctl snapshot status /backup/etcd.db
# 预期：快照文件生成；status 显示哈希与大小，说明文件可读可恢复

kubeadm certs check-expiration
# 预期：列出各证书有效期；存在 EXPIRED 先续期再升级

cp -a /etc/kubernetes /backup/kubernetes-etc
```

同时核对：关键服务都有 PDB，避免 drain 时被全量驱逐；其余节点 requests 余量接得住被腾空节点的 Pod，没有 DaemonSet 与碎片把空间占死。发现弃用 API 先改造清单并在预发验证；快照 status 报错就重新采集。

3. 升级控制面再逐台维护工作节点：

控制面先升，全部控制面节点升完再动工作节点；多控制面集群逐台 apply。工作节点腾空后再维护，升完 kubelet 必须恢复调度。

```bash
kubeadm upgrade apply v1.30.x
# 预期：控制面组件升级完成；其余控制面节点一次一台，观察 Ready 后继续

kubectl drain node-1 --ignore-daemonsets --delete-emptydir-data
# 预期：业务 Pod 被疏散；节点标记不可调度，只剩 DaemonSet 管理的 Pod
apt-get install -y kubelet=1.30.x-* kubeadm=1.30.x-*
kubeadm upgrade node
systemctl daemon-reload
systemctl restart kubelet
kubectl uncordon node-1
# 预期：节点重新可调度；版本不高于 apiserver
```

apply 中途失败先看输出最后一条错误；drain 卡在 evicting pod 先查 PDB 是否阻断；升级后节点 NotReady，登节点看 kubelet 日志与运行时状态。

4. 升级后验证与回滚边界：

节点 Ready 只代表 kubelet 在线，网络解析、CNI 连通、卷挂载与证书都要单独验。官方不支持原地降级，提前认清退路。

```bash
kubectl get nodes
# 预期：全部 Ready，版本一致且 kubelet 不高于 apiserver
kubectl get pods -A | grep -v Running
# 预期：除正常 Pending 系统组件外，没有 CrashLoopBackOff 或 ImagePullBackOff
kubectl run net --image=registry.example.com/netshoot --rm -it -- sh -c "nslookup kubernetes.default"
# 预期：集群内服务名能解析；解析失败先查 CoreDNS 与 CNI
```

再确认 CNI 插件 Pod 全部 Running，CSI 插件正常供给，现有 PVC 挂载可读写，证书检查无过期。控制面组件损坏重装对应包并恢复配置目录；元数据损坏用快照恢复；工作节点异常逐台修复。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| plan 提示版本不允许跳级 | 当前与目标跨了小版本 | 按相邻小版本顺序先升中间版本 |
| 升级后旧清单报 404 或接口不存在 | 用到目标版本已移除的弃用 API | 对照目标版本 API 清单改造对应资源 |
| drain 一直卡在 evicting pod | PDB 阻断驱逐，或副本无处可去 | describe pdb；核对其余节点容量 |
| 工作节点 NotReady，kubelet 起不来 | kubelet 版本与运行时或配置不匹配 | journalctl -u kubelet；核对版本与 cgroup 驱动 |
| 集群内服务名解析超时 | CoreDNS 未就绪或 CNI 异常 | 查 kube-system 中 CoreDNS Pod 与日志 |
| 现有 PVC 挂载失败 | CSI 插件版本不兼容或会话残留 | 查 CSI Pod 状态；按卷问题排查流程定位 |
| 握手报 x509 证书错误 | 证书过期或节点时钟漂移 | check-expiration；校准节点时间 |

## 四、五个坑

1. **跨小版本直接跳级**
   现象：控制面组件与数据格式不兼容，中途失败后很难退回。
   原因：kubeadm 只允许相邻小版本升级，跳级让版本支持范围断裂。
   怎么避免：先跑 plan 确认路径，必要时分多次升级，不直跳跨版本。

2. **升级前不做 etcd 快照**
   现象：元数据在升级中损坏，没有快照只能从备份重建集群。
   原因：跳过退路准备，元数据与配置全部丢失风险兜底缺失。
   怎么避免：快照保存后必须用 status 验证可读，再开始 apply。

3. **控制面与 kubelet 一起乱升**
   现象：节点版本高于 apiserver，脱离支持范围。
   原因：先升 kubelet 打乱了控制面先于工作节点的顺序。
   怎么避免：plan 确认后控制面逐台 apply，再逐节点 drain 升 kubelet。

4. **忽略配套插件版本矩阵**
   现象：节点 Ready 仍出现网络不通、卷挂不上。
   原因：CNI、CSI、CoreDNS、Ingress Controller 没跟目标版本适配。
   怎么避免：升级前先确认各插件支持的版本范围，随控制面一起适配。

5. **只验节点 Ready 就收尾**
   现象：DNS、网络、存储与证书问题到业务访问时才暴露。
   原因：Ready 不代表解析、连通、挂载与证书正常。
   怎么避免：按验证清单逐项核对节点、DNS、CNI、CSI 与证书，留存结果再关窗口。

## 五、检查清单

```text
[ ] 跑过 kubeadm upgrade plan，确认升级路径是相邻小版本
[ ] 扫描并处理了目标版本的弃用 API
[ ] etcd 快照已保存并用 snapshot status 验证可读
[ ] 检查过证书有效期，过期项已先续期
[ ] 关键服务有 PDB，且其余节点留有接盘 Pod 的容量余量
[ ] 备份了 /etc/kubernetes 控制面配置目录
[ ] 按控制面先、工作节点后顺序，逐台 drain 升级并 uncordon
[ ] 升级后验证了节点 Ready、CoreDNS、CNI、CSI 挂载与证书
[ ] 知道官方不支持原地降级，退路是快照恢复或组件重装
[ ] 配套插件 CNI、CSI、CoreDNS、Ingress 版本已对齐目标版本
```
