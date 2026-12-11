---
title: 第 4 章 · 网络与存储排障
module: 入门篇
summary: 五层排查 Pod 网络与 CNI/MTU，PVC 挂不上六因，NFS/iSCSI 卡住处理。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「k8s-ops」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

网络与存储排障像查一条供水管线：先看水龙头出不出水，再看户内阀门、楼内总管、小区泵房，最后看市政水源；一段一段往下测，比一上来就怀疑总闸有效得多。存储卷则像独立的一间仓库，门牌号、钥匙、仓库容量、能不能多人同时进，任何一项对不上，货都搬不进去。网络排障按容器内、同节点、跨节点、Service、Ingress 五层逐层定位；存储排障从 PVC 绑定事件倒推到 StorageClass、PV、CSI 插件与后端存储。本章讲集群内网络与持久卷的常见故障顺序；监控指标与容量治理在对应章节。

### 网络五层排查顺序

```
容器内：进程与端口监听、Pod 地址与路由
同节点：同节点另一 Pod 互测
跨节点：其他节点 Pod 互测
Service：Endpoints/EndpointSlice 与端口对齐
Ingress：规则匹配与外部访问
```

每层有独立检查点，按顺序能把故障收敛到具体一层，避免反复怀疑 CNI。同节点通、跨节点不通，先查节点路由与隧道；Service 无后端，先对齐标签与 readiness；Ingress 返回 404 查规则匹配，502 查后端实例。

### CNI 与 MTU

CNI 是容器网络插件，负责 Pod 地址分配与跨节点互通。MTU 是单帧最大传输单元，VXLAN 等封装会占用帧空间，Pod MTU 通常要比宿主机小。封装网络下小包能通、大包卡住，表现为连接建立后传输停滞；用大包不分片探测核对 MTU。CNI Pod 异常先看 kube-system 插件日志。

### Service 与后端发现

Endpoints 是 Service 选中的就绪后端 Pod 列表，为空说明没有可转发实例；EndpointSlice 是其分片形式，承载后端与端口信息。Service 有配置但无流量，先看 selector 是否选中后端、实例是否就绪，再核对 port、targetPort 与容器端口一致。

### 存储供给链路

StorageClass 描述后端存储类型与供给方式的模板，PVC 按它找可用卷。PV 是集群里一块已分配或待供给的存储资源。CSI 是容器存储接口插件，负责在节点上挂载与卸载卷。PVC 绑定失败沿 StorageClass、PV、CSI 插件、后端存储倒推。

### 访问模式与挂载冲突

accessMode 是卷的访问模式，RWO 单节点读写，RWX 多节点读写。RWO 卷不能被多 Pod 同时挂载；有状态多副本场景要确认卷访问模式与副本调度位置。卷绑定到不匹配的旧 PV、PV 节点亲和与待调度节点不符，都会导致挂不上。

### 会话残留与挂死处理

iSCSI/NFS 旧会话未释放，会导致新挂载被后端拒绝。后端不可达时，访问挂载点的命令会阻塞，`df -h` 也可能被挂住；先别在挂死路径上反复敲命令，按会话与服务端两侧清理。df 本身挂住说明某个挂载点后端不可达，先在另一个终端用 mount 定位挂死条目，懒卸载后再查看磁盘。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| Endpoints | Service 选中的就绪后端 Pod 列表 |
| EndpointSlice | Endpoints 的分片形式 |
| CNI | 负责 Pod 地址分配与跨节点互通的插件 |
| MTU | 单帧最大传输单元，封装后需调小 |
| StorageClass | 后端存储类型与供给方式模板 |
| PV | 集群里已分配或待供给的存储资源 |
| accessMode | RWO 单节点读写，RWX 多节点读写 |
| CSI | 节点上挂载卸载卷的存储插件 |

合格排障与一上来怀疑全断的差别在分层收敛、MTU 用大包测、后端发现对齐标签、存储沿供给链倒推、挂死先定位会话：

- 合格：五层顺序测网络，EndpointSlice 对齐 selector 与端口，大包探测 MTU，PVC Events 分六类原因，NFS/iSCSI 会话残留先清理。
- 不合格：上来就怀疑 CNI 全断，只看小包通判正常，PVC Pending 就删重建，RWO 交多副本，挂死目录反复 df。

**底线：网络按容器内、同节点、跨节点、Service、Ingress 五层收敛；MTU 问题小包通大包卡；Service 无后端先对齐标签与就绪；PVC 沿 SC/PV/CSI/后端倒推；RWO 不可多副本挂载；后端不可达先定位挂死条目再懒卸载。**

## 二、动手：按层定位网络不通与卷挂不上

1. 进调试容器看容器内网络：

```bash
kubectl debug -it 应用Pod名 --image=registry.example.com/netshoot --target=应用容器名
ip a
ip r
# 预期：看到 eth0 与 Pod 地址，默认路由指向 Pod 网段网关
```

2. 按五层测连通性：

```bash
nslookup kubernetes.default
curl -sv http://服务名.命名空间.svc:80
kubectl get endpointslices -l kubernetes.io/service-name=服务名
# 预期：解析服务地址，访问 Service，列出后端 Pod 与端口
```

3. 识别 MTU 与 CNI 不一致：

```bash
ip link show eth0 | grep mtu
ping -M do -s 1400 目标地址
# 预期：封装网络 MTU 常见 1450 左右；大包不分片丢包说明 MTU 偏大
```

4. PVC 挂不上逐项核对：

```bash
kubectl get pvc
kubectl describe pvc 卷申领名
kubectl get sc
kubectl get pods -n kube-system | grep csi
# 预期：Events 写明缺 PV、SC 不存在、容量不足或挂载失败；CSI Pod 全 Running
```

5. 处理 NFS/iSCSI 卡住：

```bash
mount | grep nfs
showmount -e 192.0.2.20
umount -l /mnt/nfs
iscsiadm -m session
iscsiadm -m node -u
iscsiadm -m node -o delete
# 预期：定位挂死条目，清理残留会话后由 CSI 重新建立
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 容器内无 Pod 地址 | CNI 未分配地址或插件异常 | ip a，查 kube-system 中 CNI Pod 状态 |
| 同节点通跨节点不通 | 节点路由或隧道配置错误 | 节点 ip r，核对 CNI 封装与 MTU |
| Service 有配置但无流量 | selector 未选中后端或实例未就绪 | get endpointslices，对齐标签与 readiness |
| 连接建立后大包丢包停滞 | MTU 偏大封装后超链路上限 | ip link 看 MTU，ping 大包不分片探测 |
| PVC 一直 Pending | 缺可用 PV、SC 异常或容量不足 | describe PVC Events，get sc 核对 |
| Pod 卡 ContainerCreating | 卷挂载失败或 Attach 超时 | describe Pod Events，查 CSI Pod 与后端网络 |
| 访问 NFS 目录命令 hang | 服务端不可达或会话残留 | mount 定位 nfs 条目，showmount/rpcinfo 测服务端 |
| 多 Pod 争抢同一 RWO 卷 | 访问模式与副本调度不符 | 核对 accessMode 与副本位置，必要时换 RWX |

## 四、五个坑

1. **一上来就怀疑 CNI 全断**
   现象：多数不通只在某一层，却先动插件配置。
   原因：未按层收敛，容器端口、Service 标签、Ingress 规则都可能是根因。
   怎么避免：按五层顺序逐层测，先收敛到具体层再动插件配置。

2. **只看小包通就判断网络正常**
   现象：连接建立后传输停滞，被误判为应用慢。
   原因：MTU 问题下小包能通、大包卡住。
   怎么避免：封装网络用大包不分片探测核对 MTU 与 CNI 配置。

3. **PVC Pending 就删了重建**
   现象：重建后仍卡在同一环节。
   原因：根因是 SC 名字写错、容量不足或访问模式冲突。
   怎么避免：先读 describe Events 定位类别，再改清单或后端容量。

4. **RWO 卷交给多副本同时挂载**
   现象：挂载冲突或数据损坏。
   原因：单节点读写卷被多个 Pod 争抢。
   怎么避免：确认卷访问模式与副本调度位置，多副本共享用 RWX。

5. **后端不可达时反复在挂死目录执行 df**
   现象：命令继续阻塞，占住终端与文件句柄。
   原因：在挂死路径上反复敲命令。
   怎么避免：先用 mount 定位挂死条目，懒卸载解除阻塞，再排查服务端与会话。

## 五、检查清单

```
[ ] 会用调试容器查看容器内地址、路由与端口监听
[ ] 能按容器内、同节点、跨节点、Service、Ingress 五层定位
[ ] 会核对 EndpointSlice、selector 与 targetPort 是否一致
[ ] 能识别小包通大包卡的 MTU 问题并核对 CNI 配置
[ ] 会读 PVC describe Events，区分 SC、PV、容量、权限与 Attach 原因
[ ] 知道 RWO 与 RWX 的访问模式边界
[ ] 能定位 NFS 挂死条目并懒卸载，清理 iSCSI 残留会话
[ ] 理解会话残留会让新挂载被后端拒绝
[ ] 知道 CSI 插件 Pod 状态是挂载失败的排查入口
[ ] 有网络与存储排障记录，回填现象、根因与修法
```
