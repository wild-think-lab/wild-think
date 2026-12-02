---
title: 第 9 章 · 网络模型深入：Pod 是怎么被"连起来"的
module: 熟练篇
summary: 讲清 CNI 分配 Pod IP、网桥与隧道路线，Service 名为何不怕 IP 变。
minutes: 50
---

## 一、先弄懂它是什么

园区里每个工位要先有门牌号（Pod IP），楼内各工位走走廊（同节点网桥），跨楼走专用专线（overlay 隧道）；前台目录牌（Service）记的是部门而不是工位号，工位换人目录牌不用改。

一句话定义：Kubernetes 网络模型解决三件事——给每个 Pod 一个可路由的 IP、让同节点与跨节点 Pod 互通、让 Service 用虚拟名字稳定找到后端。边界：本章讲集群内 Pod 与 Service 的网络链路；Ingress 七层入口、NetworkPolicy 流量隔离分别在后续章节展开。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| CNI | 容器网络接口插件，kubelet 在 Pod 启动时调用它完成建网卡、配 IP、写路由 |
| IPAM | 地址分配模块，从 Pod 网段里挑一个没被占用的 IP 给 Pod |
| veth 对 | 一对虚拟网卡，一端进 Pod 网络命名空间，一端挂在宿主网桥或隧道设备上 |
| cni0 / 网桥 | 同节点上的虚拟网桥，同节点 Pod 的 veth 都挂在这里互相转发 |
| overlay（VXLAN） | 跨节点通信的隧道方案，把 Pod 数据包封装在节点报文里经物理网络转发，对端解封装后到达 |
| underlay | 直接用物理网络路由发布 Pod 网段的方案，不做封装，常见于 BGP 或云厂商弹性网卡 |
| Pod 网段（CIDR） | 集群为 Pod 预留的一段 IP 范围，练习时可用 192.0.2.0/24 这类保留地址 |
| EndpointSlice | 记录 Service 后端 Pod IP 列表的对象，后端变动时由控制器实时更新 |
| CoreDNS | 集群内 DNS 服务，把 Service 名解析成 ClusterIP |

## 二、动手：把一个 Pod 的 IP 从分配到连通走完一遍

**Step 1｜确认集群网络前提：节点状态与 CNI 插件**

为什么：动手前先确认 CNI 插件已就绪、节点都 Ready；CNI 没装好时 Pod 拿不到 IP，后面所有排查都无从谈起。

```bash
kubectl get nodes -o wide
# 预期：节点 STATUS 为 Ready，内部 IP 列正常；NotReady 时先回到本章判据表第一行
kubectl get pods -n kube-system
# 预期：看到 CNI 插件 Pod（calico、cilium、flannel 这类命名）全部 Running、重启次数接近 0
```

偏差排查：CNI Pod 一直 ContainerCreating 或 CrashLoopBackOff，说明插件本身没起来，先 describe 看事件，不要先改业务 YAML。

**Step 2｜起一个测试 Pod，用 -o wide 看它拿到的 IP 与落点节点**

为什么：`-o wide` 会把 Pod IP 和所在节点列出来；这是判断"同节点还是跨节点"最直接的入口。

```bash
kubectl run net-demo --image=registry.example.com/netshoot:1.0.0 --restart=Never -- sleep 3600
# 预期：pod/net-demo created；练习镜像也应使用固定版本号，不把 latest 当生产写法
kubectl get pod net-demo -o wide
# 预期：列出 POD IP 与 NODE；记下 IP 最后一段，后面对照两个测试 Pod 用
```

偏差排查：Pod IP 列为 `<none>` 或节点列空，说明 CNI 还没完成分配；回 Step 1 检查插件状态与 Pod 网段是否冲突。

**Step 3｜进容器用 ip addr 看网卡，确认 IP 来自 veth 对**

为什么：Pod 内看到的网卡不是物理网卡，而是 veth 对的容器端；理解这一点，才能解释 IP 是怎么挂上的。

```bash
kubectl exec -it net-demo -- ip addr
# 预期：lo 之外有一块 eth0（或 CNI 命名网卡），inet 地址就是上一步 get -o wide 看到的 Pod IP
kubectl exec -it net-demo -- ip route
# 预期：默认路由指向网桥或隧道设备，网段内流量走本地，其它流量出宿主
```

偏差排查：容器内没有 ip 命令时，改用读 `/proc/net/route`；精简镜像工具缺失不要回头改业务镜像。

**Step 4｜起第二个测试 Pod，分别测同节点与跨节点连通**

为什么：同节点流量走网桥，跨节点走 overlay 隧道；两条路线故障表现不同，要先分清流量走的是哪一条。

```bash
kubectl run net-demo2 --image=registry.example.com/netshoot:1.0.0 --restart=Never -- sleep 3600
kubectl get pods -o wide
# 预期：记下两个 Pod 各自的 NODE 与 IP；同节点走网桥，不同节点走 overlay 封装
kubectl exec -it net-demo -- ping -c 2 <另一 Pod 的 IP>
# 预期：收到回包，丢包率 0%；超时说明同节点网桥或跨节点隧道有问题
```

偏差排查：同节点通、跨节点不通，优先查 overlay 隧道端口（VXLAN 常用 8472）与节点防火墙；小包通、大包卡，是 MTU 被隧道压小的典型表现。

**Step 5｜建 Service，验证"Pod 换了 IP，名字照样能用"**

为什么：Service 稳定的是名字与 ClusterIP，后端 Pod IP 随时会变；kube-proxy 维护转发规则，CoreDNS 负责把名字解析成 ClusterIP。

```bash
kubectl expose pod net-demo --port=80 --target-port=8080 --name=net-svc
# 预期：service/net-svc exposed；记下 ClusterIP
kubectl get endpointslices -l kubernetes.io/service-name=net-svc
# 预期：列表里是后端 Pod 的 IP 与端口；后端重建后这里的 IP 会刷新，Service 名不变
kubectl exec -it net-demo -- nslookup net-svc.default.svc.cluster.local
# 预期：解析出 ClusterIP；解析失败先查 CoreDNS Pod 与容器内 /etc/resolv.conf
```

偏差排查：能解析出 IP 但连不上，问题不在 DNS，而在 kube-proxy 规则或后端 Pod 没就绪；查 EndpointSlice 是否为空。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Pod IP 列为 `<none>`，状态 ContainerCreating | CNI 插件未就绪或 Pod 网段冲突 | `kubectl get pods -n kube-system` 看 CNI Pod；describe 读事件 |
| 同节点 Pod 互通，跨节点 Pod ping 超时 | overlay 隧道端口被拦截或节点路由缺失 | 查节点防火墙是否放通 8472；`ip route` 看对端网段路由 |
| 小包能通、大包卡住甚至丢包 | VXLAN 封装后 MTU 被压小，大包分片失败 | 容器内 `ip link show` 查 MTU；对照宿主物理网卡 MTU 减去封装开销 |
| nslookup Service 名失败，能直连 Pod IP | CoreDNS 异常或容器 DNS 配置不对 | `kubectl get pods -n kube-system` 看 kube-dns；容器内 cat /etc/resolv.conf |
| 解析出 ClusterIP 但连接被拒 | kube-proxy 规则未下发，或后端没有就绪 Pod | `kubectl get endpointslices` 看后端 IP 列表是否为空 |
| Pod 重建后业务用旧 IP 连不上 | 业务把 Pod IP 写死，没用 Service 名 | 改走 Service 域名；检查配置里是否硬编码了 Pod IP |
| 节点一直 NotReady，Pod 拿不到 IP | CNI 守护进程异常或节点网络配置残留 | `kubectl describe node <名>` 看 Conditions；查节点上插件日志 |

## 四、五个坑

1. **以为 Pod IP 像虚拟机 IP 一样固定不变**：Pod 重建、漂移到其它节点后 IP 都会变；写死 Pod IP 的客户端重启一次就断。跨实例访问一律走 Service 名，IP 只用于临时排障对照。
2. **把 CNI 当成只负责"插根网线"**：CNI 同时干 IPAM 分配、veth 对创建、网桥与路由配置几件事；只理解网桥就解释不清跨节点流量。IP 拿不到、路由不通都要回到 CNI 这条链路排查。
3. **跨节点不通却一直调业务代码**：跨节点走 overlay 封装，常见堵点是隧道端口、MTU 与节点路由，跟应用无关。先 ping 对端 Pod IP 分清同节点与跨节点，再决定是查网络还是查进程。
4. **以为 DNS 挂了就等于网络全断**：直连 Pod IP 能通但名字解析失败，说明 Pod 互通正常，问题在 CoreDNS 或容器 resolv.conf；反过来解析正常连不上，才去查 kube-proxy 与后端就绪状态。
5. **不看 EndpointSlice 就判断后端健康**：Service 能解析、有 ClusterIP，但后端 Pod 没就绪时 EndpointSlice 为空，流量没有可转发的目标。排障先看后端列表，再怀疑代理规则。

## 五、检查清单

```text
[ ] 会用 get nodes -o wide 与 kube-system 下的 CNI Pod 判断网络插件是否就绪
[ ] 会用 get pods -o wide 读出 Pod IP 与所在节点，区分同节点与跨节点
[ ] 能进容器用 ip addr 认出 veth 对的容器端网卡，并说出 IP 由 CNI 的 IPAM 分配
[ ] 说得出网桥与 overlay 两条路线各自承担哪一段流量，以及 MTU 为什么会变小
[ ] 会用 nslookup 解析 Service 全名，并知道解析成功不等于后端可达
[ ] 会查 EndpointSlice 上的后端 Pod 列表，理解 Pod 换 IP 后 Service 名为何不变
[ ] 能把"同节点通跨节点不通"和"小包通大包卡"对应到大致根因
[ ] 在练习目录保留两个测试 Pod 与 Service 的 YAML，可随时重建对照
```
