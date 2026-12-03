---
title: CNI 到底怎么让 Pod 通：从 veth 到 overlay
description: Calico 与 Flannel 差异，组件状态、路由隧道排查跨节点不通，MTU 大包症状与策略生效条件。
date: 2026-07-12
tags: [Kubernetes,网络,路由交换]
---

### 起因：新调度到另一节点的 Pod，同节点通、跨节点超时

集群扩容后，一个新 Pod 被调度到第二台节点上。同节点 Pod 互访正常，访问另一节点 Pod 就超时，service 偶发 502。现象先被怀疑成应用问题，查了半天日志没有结论。分层验证后定位到网络：同节点走本机网桥，跨节点要靠路由与隧道；问题要么出在 CNI 组件状态，要么在路由、隧道或 Pod 网段分配，而不在业务代码。跨节点不通是 CNI 排障最典型的入口，排查顺序固定下来，就不用在应用层反复猜。

### Calico 与 Flannel 的差异面

两者都能给 Pod 分配 IP 并打通集群网络，但能力边界不同，选型和排障判断要对齐。

| 维度 | Calico | Flannel |
| --- | --- | --- |
| 数据面 | 可 BGP 直连不封装，也可选 IPIP/VXLAN 封装 | 主要 VXLAN 封装，架构简单 |
| 网络策略 | 原生支持 NetworkPolicy | 不支持 NetworkPolicy |
| 网段管理 | IPPool 对象可查可改，支持网段划分 | 配置集中在 flannel 配置，粒度较粗 |
| 排障工具 | `calicoctl` 查节点、IPPooL、策略与路由 | 主要看 flannel.1 设备与路由表 |
| 适用场景 | 需要细粒度策略、underlay 直连或多网段 | 纯打通网络、策略需求弱、追求简单 |

一个常见误判：用 Flannel 部署后写了 NetworkPolicy 却不生效，以为策略写错了，实际是 Flannel 数据面根本不实现策略。先确认 CNI 类型，再判断策略问题。另一个差异是路由学习：Calico BGP 模式下路由由 BGP 通告，Flannel 靠 VXLAN 直连各节点隧道，跨节点不通的检查路径因此不同。

### 先看 CNI 装没装上：kube-system 与组件状态

Pod 拿到 IP 之前，kubelet 先创建 pause 沙箱，再调 CNI 插件分配 IP、建 veth、配路由。Pod 有 IP 但不通，问题落在 CNI 组件、路由或隧道。第一步先确认 CNI 组件在各节点都正常运行：

```bash
# 看 kube-system 下 CNI 组件是否 Running、有无反复重启
kubectl get pods -n kube-system -o wide | grep -E "calico|cilium|flannel"

# 看节点是否被 CNI 就绪，是否有 NotReady
kubectl get nodes -o wide
```

如果 CNI Pod 没起来、CrashLoopBackOff 或节点 NotReady，先解决组件本身；组件正常再往下查路由与隧道。还要核对节点上 CNI 配置目录与插件二进制是否完整，kubelet 调用 CNI 失败时 Pod 会卡在无 IP 或 ContainerCreating。组件反复重启的常见原因是节点时间不同步、权限不足、配置里的 Pod 网段与集群实际 CIDR 不一致。

### 跨节点不通的排查链：路由、隧道、IPPooL

同节点通、跨节点不通时，按路由、隧道、网段分配三层查。先看本节点路由表里有没有目标 Pod 所在网段：

```bash
# 查看本机到各 Pod 网段的路由（网段按集群实际 CIDR 替换）
ip route | grep 10.244

# Calico：查看已分配的 Pod 网段池与封装模式
calicoctl get ippool -o wide

# 查看 VXLAN/IPIP 隧道设备状态与地址
ip -d link show flannel.1
ip -d link show vxlan.calico
```

跨节点流量在封装模式下走隧道：VXLAN 默认 UDP 8472，IPIP 协议号 4。检查节点间这些端口或协议是否被防火墙、安全组拦截；BGP 直连模式下则要确认底层网络能学到 Pod 网段。IPPooL 地址耗尽或节点被错误排除在网段外，会出现新节点拿不到 IP、跨节点路由缺失。

判断顺序：先确认目标 Pod IP 属于哪个节点和哪个 IPPool，再查源节点路由是否指向该网段，最后查隧道连通性。每一步都能定论，不要跳步。还要核对两端 Pod 的网段是否在同一可路由范围；被划到不同 IPPool 且策略拒绝时，跨池通信会被阻断。

### MTU 误配的典型症状与判定

MTU 误配的典型表现是小包通、大包卡：ping 小包正常，HTTP 小请求能通，大文件传输或 TLS 握手传数据阶段卡住。封装会占用 MTU：VXLAN 约减 50，IPIP 约减 20，再叠加加密隧道还要更小；Pod MTU 与底层物理 MTU 不匹配时，超过阈值的包被丢弃，小包照常通过。

```bash
# 在 Pod 内查看网卡 MTU
ip link show eth0 | grep mtu

# 不分片探测不同包长，找到被丢弃的临界点（目标为对端 Pod IP）
ping -M do -s 1400 <target-pod-ip>
ping -M do -s 1372 <target-pod-ip>
```

判定方法：逐步减小 `-s` 包长，从通到不通的临界点反推封装开销。这里落点是 CNI 场景下核对 Pod MTU 与隧道设备 MTU 是否一致，防火墙是否允许 ICMP 分片；握手成功但传数据卡住，优先怀疑 MTU 而不是应用。常见误配是物理网卡 MTU 1500 而 VXLAN 设备仍配 1500，没有扣掉封装开销，导致跨节点大包被静默丢弃。

### NetworkPolicy 生效条件

策略不生效先看三个条件：CNI 是否实现策略（Calico、Cilium 支持，Flannel 不支持）；策略是白名单叠加模型，默认拒绝后逐条放行；策略只作用于 Pod 间流量，不管宿主机流量。

```bash
# 列出各命名空间策略并查看具体规则
kubectl get networkpolicy -A
kubectl describe networkpolicy <name> -n <namespace>
```

如果业务 Pod 被策略误拦，现象是同节点部分端口不通、来源受限；核对策略的 podSelector、端口与放行方向，确认不是默认拒绝把业务流量挡在外面。策略叠加时多个白名单取并集，新增一条放行不会收紧已有规则；排查时要把相关策略全部列出，而不是只看名字对应的那一条。

### 常用诊断命令与临时容器

排查时用临时调试容器进入网络命名空间，避免在业务镜像里装工具：

```bash
# 挂一个带网络工具的临时容器，进入目标 Pod 的网络命名空间
kubectl debug -it <pod> --image=nicolaka/netshoot --target=app

# 容器内依次看地址、路由、解析、服务连通性
ip a; ip r
nslookup kubernetes.default
curl -sv http://<svc>.<ns>.svc.cluster.local
tcpdump -i any -nn port 80
```

诊断顺序固化为 runbook：Pod 有无 IP → 同节点互通 → 跨节点互通 → DNS 解析 → NetworkPolicy 是否拒绝 → MTU 大包测试。每步记录结论，避免在同一层反复打转。DNS 异常要单独看 CoreDNS Pod 是否正常、上游解析是否可达，它属于集群服务链路，不在 CNI 数据面之内。

排查时区分两个方向：从源 Pod 出不去，先查源节点路由与隧道；目标 Pod 收不到，再查目标节点 IPPool 与策略。两端分别取证，能避免在同一台机器上反复看配置。抓包要在源、宿主机、目标三处对照，确认包是没发出、被隧道丢弃，还是到达后被策略拒绝。

### 本章要点

- 跨节点不通先区分同节点与跨节点：同节点走本机网桥，跨节点靠路由、隧道与网段分配
- Calico 支持策略与 IPPool 管理，Flannel 只打通网络且不实现 NetworkPolicy
- 先看 kube-system 中 CNI 组件是否 Running、节点是否就绪，组件异常先修组件
- 排查链：目标 Pod 归属节点与 IPPool → 源节点路由 → 隧道端口/协议是否被拦
- MTU 误配表现为小包通、大包卡，用 `ping -M do` 找临界点，核对 Pod 与隧道 MTU
- 策略生效前提是 CNI 实现、白名单叠加且只作用于 Pod 间流量，调试用 netshoot 临时容器
