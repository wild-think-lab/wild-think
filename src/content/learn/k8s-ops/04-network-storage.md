---
title: 第 4 章 · 网络与存储排障
module: 入门篇
summary: 五层排查 Pod 网络与 CNI/MTU，PVC 挂不上六因，NFS/iSCSI 卡住处理。
minutes: 50
---

## 一、先弄懂它是什么

网络与存储排障像查一条供水管线：先看水龙头出不出水，再看户内阀门、楼内总管、小区泵房，最后看市政水源；一段一段往下测，比一上来就怀疑总闸有效得多。存储卷则像独立的一间仓库，门牌号、钥匙、仓库容量、能不能多人同时进，任何一项对不上，货都搬不进去。

一句话定义：网络排障按容器内、同节点、跨节点、Service、Ingress 五层逐层定位；存储排障从 PVC 绑定事件倒推到 StorageClass、PV、CSI 插件与后端存储。边界：本章讲集群内网络与持久卷的常见故障；监控指标与容量治理在第 7、10 章。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| Endpoints | Service 选中的就绪后端 Pod 列表，为空说明没有可转发实例 |
| EndpointSlice | Endpoints 的分片形式，承载 Service 后端与端口信息 |
| CNI | 容器网络插件，负责 Pod 地址分配与跨节点互通 |
| MTU | 单帧最大传输单元，封装隧道后 Pod MTU 通常要比宿主机小 |
| StorageClass | 描述后端存储类型与供给方式的模板，PVC 按它找可用卷 |
| PV | 持久卷，集群里一块已分配或待供给的存储资源 |
| accessMode | 卷的访问模式，RWO 单节点读写，RWX 多节点读写 |
| CSI | 容器存储接口插件，负责在节点上挂载与卸载卷 |
| 会话残留 | iSCSI/NFS 旧会话未释放，导致新挂载被后端拒绝 |

## 二、动手：按层定位网络不通与卷挂不上

**Step 1｜进调试容器，先看容器内网络**

为什么：问题先从最内层排除，端口没监听、地址没拿到，后面几层测了也没有意义。

```bash
kubectl debug -it 应用Pod名 --image=registry.example.com/netshoot --target=应用容器名
# 预期：进入调试容器；没有 --target 时是新开的调试容器，网络命名空间需另行确认
ip a
# 预期：看到 eth0 与 Pod 地址；没有地址先查 CNI 分配
ip r
# 预期：默认路由指向 Pod 网段网关
```

偏差排查：容器内连 127.0.0.1 的端口都不通，先确认应用监听地址与 containerPort；地址缺失回到节点侧查 CNI 插件状态。

**Step 2｜按五层顺序测连通性**

为什么：每层有独立的检查点，按顺序能把故障收敛到具体一层，避免反复怀疑 CNI。

```bash
# 同节点：找同节点另一 Pod 互测；跨节点：找其他节点 Pod 互测
nslookup kubernetes.default
# 预期：能解析集群服务地址；超时先查 CoreDNS
curl -sv http://服务名.命名空间.svc:80
# 预期：访问到 Service；不通再看 Endpoints
kubectl get endpointslices -l kubernetes.io/service-name=服务名
# 预期：列出后端 Pod 与端口；为空先核对 selector 与 readiness
kubectl get svc 服务名 -o yaml | grep -A3 ports
# 预期：核对 port、targetPort 与容器端口一致
```

五层顺序：容器内进程与端口 → 同节点 Pod 互通 → 跨节点 Pod 互通 → Service 与 Endpoints → Ingress 规则与外部访问。

偏差排查：同节点通、跨节点不通，先查节点路由与隧道；Service 无后端，先对齐标签与 readiness；Ingress 返回 404 查规则匹配，502 查后端实例。

**Step 3｜识别 MTU 与 CNI 不一致问题**

为什么：VXLAN 等封装会占用帧空间，Pod MTU 偏大时小包能通、大包卡住，表现为连接建立后传输停滞。

```bash
ip link show eth0 | grep mtu
# 预期：看到 Pod 接口 MTU；封装网络常见为 1450 左右
ping -M do -s 1400 目标地址
# 预期：大包不分片能通；丢包或超时说明 MTU 偏大
```

偏差排查：小包通、大包卡是典型 MTU 问题；核对 CNI 配置的 MTU 与宿主机网卡、底层网络是否一致，CNI Pod 异常先看 kube-system 插件日志。

**Step 4｜PVC 挂不上：按六种原因逐项核对**

为什么：卷绑定失败的原因集中在供给、匹配、容量、权限与插件几类，describe 事件段通常直接写明类别。

```bash
kubectl get pvc
# 预期：列出 PVC 状态；Pending 即未绑定
kubectl describe pvc 卷申领名
# 预期：Events 段给出缺 PV、SC 不存在、容量不足或挂载失败等字样
kubectl get sc
# 预期：确认引用的 StorageClass 名称存在
kubectl get pods -n kube-system | grep csi
# 预期：CSI 插件 Pod 全部 Running
```

六类原因：StorageClass 不存在或名字写错；PVC 绑到了不匹配的旧 PV；PV 节点亲和与待调度节点不符；后端容量不足；访问权限或访问模式不匹配；CSI Attach 超时或插件未就绪。

偏差排查：accessMode 与卷类型冲突时，RWO 卷不能被多 Pod 同时挂载；Attach 超时先查节点到后端存储的网络与会话状态。

**Step 5｜处理 NFS/iSCSI 卡住与 df 挂死**

为什么：后端不可达时，访问挂载点的命令会阻塞，`df -h` 也可能被挂住；先别在挂死路径上反复敲命令，按会话与服务端两侧清理。

```bash
# 查看已挂载的 NFS 条目，不要直接对挂死目录反复执行 df
mount | grep nfs
# 预期：列出 NFS 挂载点与服务端地址；服务端不可达即阻塞来源
showmount -e 192.0.2.20
rpcinfo -p 192.0.2.20
# 预期：能列出导出目录与 RPC 服务；超时说明服务端或网络不通
# 确认无进程占用后懒卸载，解除阻塞
umount -l /mnt/nfs
```

```bash
# iSCSI 会话残留清理
iscsiadm -m session
# 预期：列出现有会话；异常重启后残留会话会让新挂载被拒
iscsiadm -m node -u
iscsiadm -m node -o delete
# 预期：登出并删除残留节点记录，再由 CSI 重新建立会话
```

偏差排查：`df -h` 本身挂住，说明某个挂载点后端不可达；先在另一个终端用 `mount` 定位挂死条目，懒卸载后再执行磁盘查看，不要重启节点硬清。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 容器内无 Pod 地址 | CNI 未分配地址或插件异常 | `ip a`；查 kube-system 中 CNI Pod 状态 |
| 同节点通、跨节点不通 | 节点路由或隧道配置错误 | 节点 `ip r`；核对 CNI 跨节点封装与 MTU |
| Service 有配置但无流量 | selector 未选中后端或实例未就绪 | `kubectl get endpointslices`；对齐标签与 readiness |
| 连接能建立但传输停滞、大包丢 | MTU 偏大，封装后帧超过链路上限 | `ip link` 看 MTU；`ping -M do -s 1400` 测大包 |
| PVC 一直 Pending | 缺可用 PV、SC 异常或容量不足 | describe PVC 的 Events；`kubectl get sc` |
| Pod 卡 ContainerCreating | 卷挂载失败或 Attach 超时 | describe Pod Events；查 CSI Pod 与后端网络 |
| 访问 NFS 目录命令 hang 住 | 服务端不可达或会话残留 | `mount` 定位 nfs 条目；`showmount`/`rpcinfo` 测服务端 |

## 四、五个坑

1. **一上来就怀疑 CNI 全断**：多数不通只在某一层，容器内端口、Service 标签、Ingress 规则都可能是根因。按五层顺序逐层测，先收敛到具体层再动插件配置。
2. **只看小包通就判断网络正常**：MTU 问题下小包能通、大包卡住，连接建立后传输停滞，容易被误判为应用慢。封装网络必须用大包不分片探测核对 MTU。
3. **PVC Pending 就去删了重建**：根因可能是 SC 名字写错、容量不足或访问模式冲突，重建后仍会卡在同一环节。先读 describe Events 定位类别，再改清单或后端容量。
4. **RWO 卷交给多副本同时挂载**：单节点读写卷被多个 Pod 争抢，挂载冲突或数据损坏；有状态多副本场景要确认卷的访问模式与副本调度位置。
5. **后端不可达时反复在挂死目录执行 df**：命令继续阻塞会占住终端与文件句柄，清理更困难。先用 mount 定位挂死条目，懒卸载解除阻塞，再排查服务端与会话。

## 五、检查清单

```text
[ ] 会用调试容器查看容器内地址、路由与端口监听
[ ] 能按容器内、同节点、跨节点、Service、Ingress 五层顺序定位
[ ] 会核对 EndpointSlice、selector 与 targetPort 是否一致
[ ] 能识别小包通大包卡的 MTU 问题并核对 CNI 配置
[ ] 会读 PVC describe Events，区分 SC、PV、容量、权限与 Attach 六类原因
[ ] 知道 RWO 与 RWX 的访问模式边界
[ ] 能定位 NFS 挂死条目并懒卸载，会清理 iSCSI 残留会话
[ ] 有自己的网络与存储排障记录，回填现象、根因与修法
```
