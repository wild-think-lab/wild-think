---
title: 第 9 章 · 网络模型深入：Pod 是怎么被"连起来"的
module: 熟练篇
summary: 讲清 CNI 分配 Pod IP、网桥与隧道路线，Service 名为何不怕 IP 变。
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

园区里每个工位要先有门牌号（Pod IP），楼内各工位走走廊（同节点网桥），跨楼走专用专线（overlay 隧道）；前台目录牌（Service）记的是部门而不是工位号，工位换人目录牌不用改。Kubernetes 网络模型解决三件事：给每个 Pod 一个可路由的 IP、让同节点与跨节点 Pod 互通、让 Service 用虚拟名字稳定找到后端。本章讲集群内 Pod 与 Service 的网络链路；Ingress 七层入口、NetworkPolicy 流量隔离分别在后续章节展开，这里不写策略规则语法。

### Pod 网络命名空间与 veth 对

Pod 内所有容器共享同一个网络命名空间，看到同一组网卡、端口与路由表。Pod 内看到的网卡不是物理网卡，而是 veth 对的容器端：一对虚拟网卡一端进 Pod 命名空间，一端挂在宿主网桥或隧道设备上。同一 Pod 内两个容器不能绑同一端口，这是共享端口空间的直接后果。

### CNI 与 IPAM 分工

CNI 是容器网络接口规范，kubelet 在 Pod 启动时调用插件完成建网卡、配 IP、写路由。IPAM 是其中的地址分配模块，从 Pod 网段里挑一个没被占用的 IP。CNI 不只“插根网线”，它同时干地址分配、veth 对创建、网桥与路由配置几件事；IP 拿不到、路由不通都要回到这条链路排查。

### 同节点网桥与跨节点隧道

同节点 Pod 的 veth 都挂在本地网桥 cni0 上，互访走二层网桥转发。跨节点通信常见 overlay 方案：把 Pod 数据包封装在节点报文里经物理网络转发，对端解封装后到达；VXLAN 常用 8472 端口。underlay 则直接用物理网络路由发布 Pod 网段，不做封装，常见于 BGP 或云厂商弹性网卡。两条路线故障表现不同，先分清流量走哪一条。

### MTU 与封装开销

隧道封装会在原始报文外加上头部，可用 MTU 被压小；小包能通、大包卡住甚至丢包，是 MTU 被压小的典型表现。对照容器网卡 MTU 与宿主物理网卡 MTU，扣除封装开销后取一致值。节点间 MTU 不一致时，大包在隧道里分片失败，表现为间歇性卡顿而非完全不通。

### Service、EndpointSlice 与 kube-proxy

Service 稳定的是名字与 ClusterIP，后端 Pod IP 随时会变。EndpointSlice 记录后端 Pod IP 端口清单，后端变动时由控制器实时更新；kube-proxy 监听这些变化，把虚拟 IP 的转发规则写到节点 iptables 或 IPVS。CoreDNS 把 Service 名解析成 ClusterIP，规则再把流量负载到后端。

### 为什么名字不怕 IP 变

客户端记的是 Service 域名或虚拟 IP，不是后端 Pod IP；后端集合由标签选择器动态维护，Pod 漂移、扩容、重建后 EndpointSlice 自动刷新。这层间接把易变实例与稳定入口分开，业务配置只依赖稳定入口。解析成功不等于后端可达，能解析出 ClusterIP 但连不上，问题在转发规则或后端就绪状态。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| CNI | 容器网络接口插件，完成建网卡、配 IP、写路由 |
| IPAM | 地址分配模块，从 Pod 网段挑未占用 IP |
| veth 对 | 一对虚拟网卡，一端进 Pod 命名空间，一端挂网桥或隧道 |
| 网桥 | 同节点虚拟网桥，同节点 Pod 的 veth 在此互相转发 |
| overlay | 跨节点隧道方案，封装后经物理网络转发再解封装 |
| underlay | 直接用物理网络路由发布 Pod 网段，不做封装 |
| EndpointSlice | 记录 Service 后端 Pod IP 端口清单的对象 |
| kube-proxy | 监听后端变化并写入 iptables 或 IPVS 规则的组件 |
| CoreDNS | 集群内 DNS 服务，把 Service 名解析成 ClusterIP |

合格网络理解与只会背命令的差别在链路分段、实现原理与稳定入口认知：

- 合格：说得出 IP 怎么分到、网桥与隧道两段路线、Service 虚拟 IP 与转发规则关系，调用走 Service 名。
- 不合格：把 Pod IP 当固定地址写死，分不清四层转发与七层入口，不通时只 ping 一下就下结论。

**底线：Pod 共享网络命名空间；CNI 含 IPAM 与 veth 配置；同节点走网桥、跨节点走隧道；注意封装对 MTU 的影响；Service 稳定入口由标签与 EndpointSlice 维护；跨服务调用走 Service 名；分层排查链路。**

## 二、动手：把一个 Pod 的 IP 从分配到连通走完一遍

1. 确认节点状态与 CNI 插件：

动手前先确认 CNI 插件已就绪、节点都 Ready；CNI 没装好时 Pod 拿不到 IP，后面排查都无从谈起。

```bash
kubectl get nodes -o wide
# 预期：节点 STATUS 为 Ready，内部 IP 列正常
kubectl get pods -n kube-system
# 预期：CNI 插件 Pod 全部 Running、重启次数接近 0
```

CNI Pod 一直 ContainerCreating 或 CrashLoopBackOff，说明插件本身没起来，先 describe 看事件，不要先改业务 YAML。

2. 起测试 Pod 看 IP 与落点节点：

宽格式会把 Pod IP 和所在节点列出来，这是判断同节点还是跨节点最直接的入口。

```bash
kubectl run net-demo --image=registry.example.com/netshoot:1.0.0 --restart=Never -- sleep 3600
# 预期：pod/net-demo created；练习镜像也用固定版本号
kubectl get pod net-demo -o wide
# 预期：列出 POD IP 与 NODE；记下 IP 最后一段后面对照
```

Pod IP 列为 none 或节点列空，说明 CNI 还没完成分配；回上一步检查插件状态与 Pod 网段是否冲突。

3. 进容器看网卡与路由：

Pod 内看到的网卡是 veth 对的容器端；理解这一点，才能解释 IP 是怎么挂上的。

```bash
kubectl exec -it net-demo -- ip addr
# 预期：lo 之外有一块 eth0，inet 地址就是 get -o wide 看到的 Pod IP
kubectl exec -it net-demo -- ip route
# 预期：默认路由指向网桥或隧道设备，网段内流量走本地
```

容器内没有 ip 命令时，改读 /proc/net/route；精简镜像工具缺失不要回头改业务镜像。

4. 对照同节点与跨节点连通：

同节点流量走网桥，跨节点走 overlay 隧道；两条路线故障表现不同，要先分清流量走哪一条。

```bash
kubectl run net-demo2 --image=registry.example.com/netshoot:1.0.0 --restart=Never -- sleep 3600
kubectl get pods -o wide
# 预期：记下两个 Pod 各自的 NODE 与 IP
kubectl exec -it net-demo -- ping -c 2 <另一 Pod 的 IP>
# 预期：收到回包，丢包率 0%；超时说明网桥或隧道有问题
```

同节点通、跨节点不通，优先查隧道端口与节点防火墙；小包通、大包卡，是 MTU 被隧道压小的典型表现。

5. 建 Service 验证名字稳定：

Service 稳定的是名字与 ClusterIP，后端 Pod IP 随时会变；kube-proxy 维护转发规则，CoreDNS 负责把名字解析成 ClusterIP。

```bash
kubectl expose pod net-demo --port=80 --target-port=8080 --name=net-svc
# 预期：service/net-svc exposed；记下 ClusterIP
kubectl get endpointslices -l kubernetes.io/service-name=net-svc
# 预期：列表里是后端 Pod IP 与端口；后端重建后这里刷新，Service 名不变
kubectl exec -it net-demo -- nslookup net-svc.default.svc.cluster.local
# 预期：解析出 ClusterIP；解析失败先查 CoreDNS 与 resolv.conf
```

能解析出 IP 但连不上，问题不在 DNS，而在 kube-proxy 规则或后端未就绪；查 EndpointSlice 是否为空。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Pod IP 列为 none 且 ContainerCreating | CNI 插件未就绪或 Pod 网段冲突 | 看 kube-system 下 CNI Pod，describe 读事件 |
| 同节点互通跨节点 ping 超时 | 隧道端口被拦截或节点路由缺失 | 查防火墙是否放通隧道端口，ip route 看对端网段路由 |
| 小包通大包卡住甚至丢包 | 封装后 MTU 被压小，大包分片失败 | 查容器网卡 MTU，对照物理网卡减去封装开销 |
| nslookup Service 名失败可直连 Pod IP | CoreDNS 异常或容器 DNS 配置不对 | 看 kube-dns Pod，读容器内 resolv.conf |
| 解析出 ClusterIP 但连接被拒 | 转发规则未下发或后端无就绪 Pod | 查 EndpointSlice 后端 IP 列表是否为空 |
| Pod 重建后业务用旧 IP 连不上 | 业务写死 Pod IP 没用 Service 名 | 改走 Service 域名，检查配置里是否硬编码 IP |
| 节点一直 NotReady 拿不到 IP | CNI 守护进程异常或节点网络残留 | describe node 看 Conditions，查节点插件日志 |
| 同 Pod 内两容器端口绑冲突 | 共享网络命名空间端口空间 | 同一 Pod 内各容器端口错开 |

## 四、五个坑

1. **以为 Pod IP 像虚拟机 IP 一样固定不变**
   现象：Pod 重建或漂移到其它节点后，写死旧 IP 的客户端重启一次就断。
   原因：Pod 重建、漂移后 IP 都会变，实例地址本就不固定。
   怎么避免：跨实例访问一律走 Service 名，IP 只用于临时排障对照。

2. **把 CNI 当成只负责插根网线**
   现象：IP 拿不到或路由不通，却只在业务镜像里找原因。
   原因：CNI 同时干 IPAM 分配、veth 对创建、网桥与路由配置几件事。
   怎么避免：IP 与路由问题先回到 CNI 链路排查，核对插件状态与网段配置。

3. **跨节点不通却一直调业务代码**
   现象：同节点互访正常，跨节点访问超时，应用层没有明显报错。
   原因：跨节点走 overlay 封装，常见堵点是隧道端口、MTU 与节点路由，跟应用无关。
   怎么避免：先 ping 对端 Pod IP 分清同节点与跨节点，再决定查网络还是查进程。

4. **以为 DNS 挂了就等于网络全断**
   现象：直连 Pod IP 能通，名字解析失败；或解析正常却连不上后端。
   原因：直连通但解析失败说明 Pod 互通正常，问题在 CoreDNS 或 resolv.conf；反之才查规则与后端。
   怎么避免：DNS 与转发分开定位，先 getent 对照解析，再看 EndpointSlice 与规则。

5. **不看 EndpointSlice 就判断后端健康**
   现象：Service 能解析、有 ClusterIP，流量却没有可转发目标。
   原因：后端 Pod 没就绪时 EndpointSlice 为空，规则里没有可用后端。
   怎么避免：排障先看后端列表，列表为空先查标签与就绪探针，再怀疑代理规则。

## 五、检查清单

```text
[ ] 会用 get nodes -o wide 与 kube-system 下 CNI Pod 判断网络插件是否就绪
[ ] 会用 get pods -o wide 读出 Pod IP 与所在节点，区分同节点与跨节点
[ ] 能进容器用 ip addr 认出 veth 对容器端网卡，说出 IP 由 IPAM 分配
[ ] 说得出网桥与 overlay 两条路线各自承担哪一段流量，以及 MTU 为什么变小
[ ] 会用 nslookup 解析 Service 全名，知道解析成功不等于后端可达
[ ] 会查 EndpointSlice 后端 Pod 列表，理解 Pod 换 IP 后 Service 名为何不变
[ ] 能把同节点通跨节点不通、小包通大包卡对应到大致根因
[ ] 核对隧道端口在节点防火墙与安全组已放通
[ ] 跨服务调用使用 Service 域名，配置里不出现单个 Pod IP
[ ] 在练习目录保留两个测试 Pod 与 Service 清单，可随时重建对照
```
