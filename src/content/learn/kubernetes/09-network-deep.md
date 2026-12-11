---
title: 第 9 章 · 网络模型深入：Pod 是怎么被"连起来"的（手把手）
module: 熟练篇
summary: 从一个 Pod 拿 IP 开始，逐步看 veth、网桥、隧道与 VXLAN 端口，再建 Service 验证名字稳定，最后复现 MTU 导致的大包不通。
minutes: 80
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 机器要求

本章实验会**在节点上抓包、看网桥**，所以不能只用一个托管集群的 kubeconfig，必须能登到节点上。

| 路线 | 需要什么 | 能否看网桥/抓包 |
| --- | --- | --- |
| A 本机 kind（推荐） | 8 GB 内存、Docker、2 核 | 能，节点就是容器 |
| B 云主机 + k3s | 2 核 2 GB 起 | 能，直接 ssh 上去 |
| C 云托管 K8s | 只能 kubectl | 不能，本章第 3、4 步会缺一环 |

**路线 A：本机 kind（本章按这条写）**

```bash
# Docker 没装？Ubuntu: sudo apt install -y docker.io && sudo systemctl enable --now docker
#              Rocky : sudo dnf install -y docker-ce && sudo systemctl enable --now docker
docker run --rm hello-world
# 预期：Hello from Docker!

# kind
curl -Lo ./kind https://kind.sigs.k8s.io/dl/v0.23.0/kind-linux-amd64
chmod +x ./kind && sudo mv ./kind /usr/local/bin/kind
kind version
# 预期：kind v0.23.0 go1.22.x linux/amd64

# kubectl
curl -LO "https://dl.k8s.io/release/$(curl -Ls https://dl.k8s.io/release/stable.txt)/bin/linux/amd64/kubectl"
chmod +x kubectl && sudo mv kubectl /usr/local/bin/

kind create cluster --name lab
# 预期：Set kubectl context to "kind-lab"，约 60–120 秒
kubectl get nodes
# 预期：lab-control-plane   Ready   control-plane   1m
```

**要练跨节点，就起双节点**（8 GB 内存起，两个节点各吃 1.5 GB 左右）：

```bash
cat > kind-2node.yaml <<'EOF'
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
nodes:
- role: control-plane
- role: worker
EOF
kind create cluster --name lab2 --config kind-2node.yaml
kubectl get nodes
# 预期：lab2-control-plane、lab2-worker 都是 Ready
```

- **前置章节**：[第 1 章](/wild-think/learn/kubernetes/01-what-is-kubernetes/)（kind 起集群）、[第 3 章](/wild-think/learn/kubernetes/03-service-and-ingress/)（Service 基本用法）。
- **镜像**：后面用 `nicolaka/netshoot`（自带 ip、ping、tcpdump、dig），首次拉取约 200 MB，国内网络慢可先 `docker pull` 预热。

## 一、先弄懂：一个 Pod 的包要走哪几段路

园区里每个工位有门牌号（Pod IP），同楼走走廊（网桥 cni0），跨楼走专线（VXLAN 隧道）；前台目录牌写的是部门（Service），不是工位号，工位换人目录牌不用改。

### 第 1 段：Pod 有独立的网络命名空间

一个 Pod 里多个容器**共享同一个网络命名空间**——同一组网卡、同一个端口空间、同一张路由表。所以同 Pod 内容器 A 占了 8080，容器 B 就绑不上 8080。

Pod 里看到的 `eth0` 不是物理网卡，是 **veth 对**的一端：

```
vethXXXX（宿主机侧） ── 网桥 cni0
   │
   └─ eth0（Pod 命名空间侧，持有 Pod IP）
```

### 第 2 段：CNI 负责"发门牌 + 接网线"

kubelet 创建 Pod 时调用 CNI 插件（kind 默认 kindnet，其它集群常见 Calico/Flannel/Cilium）。CNI 干三件事：

1. **IPAM**：从 Pod 网段里挑一个没被占的 IP；
2. 建 veth 对，一端塞进 Pod 命名空间；
3. 把宿主机这一端挂上网桥，写路由。

所以"Pod 一直 ContainerCreating、IP 是 none"，问题一定在这条链路上，跟你的业务镜像无关。

### 第 3 段：同节点走网桥，跨节点走隧道

- 同节点：两个 veth 都挂在 `cni0` 上，二层直接转发；
- 跨节点（overlay）：把 Pod 的包**整个塞进**节点之间的 UDP 包里发出去，对端拆开再送给目标 Pod。VXLAN 默认端口 **8472**（Flannel）或 4789（标准 VXLAN）；
- 跨节点（underlay）：不封装，直接用 BGP/云路由把 Pod 网段通告出去，如 Calico BGP 模式、云厂商 VPC 路由。

### 第 4 段：封装会让 MTU 变小

外层要加 VXLAN 头（约 50 字节）+ UDP/IP 头，所以容器网卡 MTU 通常设成 **1450**，比物理网卡的 1500 小。

**症状非常典型**：`ping` 小包通、`curl` 大文件卡死或 `kubectl exec` 卡住。这不是"网断了"，是包被丢在隧道里。

### 第 5 段：Service 是稳定门牌，靠 EndpointSlice 维护

| 对象 | 存什么 | 谁在维护 |
| --- | --- | --- |
| Service | 一个固定 ClusterIP + 名字 | 你创建，基本不变 |
| EndpointSlice | 后端 Pod 的真实 IP:端口 列表 | 控制器随 Pod 变化实时更新 |
| kube-proxy | 把 ClusterIP 转成后端 IP 的规则（iptables/IPVS） | 监听 EndpointSlice 变化 |
| CoreDNS | `net-svc.default.svc.cluster.local` → ClusterIP | 集群内置 |

**关键认知**：解析出 ClusterIP ≠ 能连上。DNS 只管"名字→虚拟 IP"，转发是 kube-proxy 的事，后端有没有人接是 EndpointSlice 的事。三层要分开查。

## 二、动手 A：跟着一个 Pod 的 IP 走完全程

### 第 1 步：确认 CNI 就绪

```bash
kubectl get nodes -o wide
# 预期：STATUS=Ready，INTERNAL-IP 有值

kubectl get pods -n kube-system -o wide
# 预期：kindnet-xxxx（或 calico-node-xxx）Running，RESTARTS 为 0
```

**出了错怎么办**：

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| CNI Pod `ContainerCreating` 超过 2 分钟 | 镜像拉不下来 | `kubectl describe pod -n kube-system <pod>` 看 Events 里的 pull 错误；配镜像加速或预拉 |
| CNI Pod `CrashLoopBackOff` | 网段冲突或内核模块缺失 | `kubectl logs -n kube-system <pod> --previous` |
| 节点 `NotReady` | kubelet 起不来 | `docker exec -it lab-control-plane crictl ps -a` 看容器状态 |

### 第 2 步：起一个自带网络工具的 Pod

```bash
kubectl run net-demo --image=nicolaka/netshoot:latest --restart=Never -- sleep 3600
kubectl get pod net-demo -o wide
# 预期：READY 1/1，IP 形如 10.244.0.5，NODE 是 lab-control-plane
```

记下这个 IP，后面每一步都拿它对照。

```bash
kubectl get pod net-demo -o jsonpath='{.status.podIP}'
# 预期：只输出 IP，方便脚本取
```

**IP 是 `<none>`**：说明 CNI 没完成分配，回第 1 步，别在这里改 YAML。

### 第 3 步：进 Pod 看网卡与路由

```bash
kubectl exec -it net-demo -- ip -br addr
# 预期：lo UNKNOWN 127.0.0.1/8；eth0@ifXX UP 10.244.0.5/24
```

`eth0@ifXX` 里的 `ifXX` 就是宿主机侧 veth 的编号。去节点上验证：

```bash
docker exec -it lab-control-plane bash
ip -br link | grep -E 'cni0|veth'
# 预期：cni0 UP 10.244.0.1/24；一堆 vethXXXX@ifYY
ip route
# 预期：10.244.0.0/24 dev cni0 ...（本节点 Pod 网段直连）
```

```bash
kubectl exec -it net-demo -- ip route
# 预期：
# default via 10.244.0.1 dev eth0
# 10.244.0.0/24 dev eth0 scope link
```

**看到 `default via 10.244.0.1`**，说明 Pod 的网关就是节点上的 cni0，这一步对了。

### 第 4 步：验证同节点与跨节点

只有一个节点时：

```bash
kubectl run net-demo2 --image=nicolaka/netshoot:latest --restart=Never -- sleep 3600
kubectl get pods -o wide | grep net-demo
# 预期：两个 Pod 的 NODE 相同，IP 同网段
kubectl exec -it net-demo -- ping -c 3 <net-demo2 的 IP>
# 预期：3 packets transmitted, 3 received, 0% packet loss
```

双节点集群时：

```bash
# 把第二个 Pod 钉到 worker 上
kubectl run net-demo3 --image=nicolaka/netshoot:latest --restart=Never \
  --overrides='{"spec":{"nodeName":"lab2-worker"}}' -- sleep 3600
kubectl get pod net-demo3 -o wide
# 预期：NODE=lab2-worker，IP 是另一个网段（如 10.244.1.x）

kubectl exec -it net-demo -- ping -c 3 <net-demo3 的 IP>
# 预期：0% packet loss —— 这一跳就是 overlay 隧道
```

在节点上抓隧道包，亲眼看到封装：

```bash
docker exec -it lab2-control-plane tcpdump -i any -n udp port 8472 -c 5
# 另开终端再 ping 一次，预期：能看到 10.244.x.x.8472 > 10.244.y.y.8472 的 UDP 包
```

**出了错怎么办**：

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| 同节点也不通 | cni0 没起来 / FORWARD 被 DROP | `iptables -L FORWARD -n \| head`，看默认策略 |
| 同节点通、跨节点不通 | 隧道端口被防火墙拦 | 放行 UDP 8472（Flannel）/4789（标准 VXLAN） |
| 跨节点 `ping` 通但 `curl` 大文件卡死 | MTU 太大 | 见第 5 步 |
| 双节点 IP 同网段冲突 | 节点 PodCIDR 分配异常 | `kubectl get node -o jsonpath='{range .items[*]}{.metadata.name}{" "}{.spec.podCIDR}{"\n"}{end}'` |

### 第 5 步：复现 MTU 问题（本章最有价值的一步）

```bash
kubectl exec -it net-demo -- ip link show eth0
# 预期：mtu 1450（overlay 集群），单节点 kind 可能是 1500

# 不分片探测：1472 是 1500 MTU 下的上限，1450 MTU 时 1422 才能过
kubectl exec -it net-demo -- ping -c 2 -M do -s 1472 <net-demo3 的 IP>
# 预期（跨节点）：ping: local error: message too long 或 100% packet loss
kubectl exec -it net-demo -- ping -c 2 -M do -s 1400 <net-demo3 的 IP>
# 预期：0% packet loss
```

这就是"能 ping 通、下载卡住"的根因。处置：把应用侧 MTU 或 CNI 的 MTU 调成一致（常见 1450），别在应用里硬编码 1500。

### 第 6 步：建 Service，验证名字比 IP 稳

```bash
# 先给 net-demo 起个 HTTP 服务
kubectl exec -it net-demo -- sh -c 'mkdir -p /tmp/www && echo hi > /tmp/www/index.html && (cd /tmp/www && nohup python3 -m http.server 8080 >/tmp/http.log 2>&1 &)'
kubectl exec -it net-demo -- curl -sS localhost:8080
# 预期：hi

kubectl expose pod net-demo --port=80 --target-port=8080 --name=net-svc
# 预期：service/net-svc exposed
kubectl get svc net-svc
# 预期：CLUSTER-IP 10.96.x.x，PORT 80/TCP
```

```bash
kubectl get endpointslices -l kubernetes.io/service-name=net-svc -o wide
# 预期：ENDPOINTS 列有 10.244.0.5:8080

kubectl exec -it net-demo -- nslookup net-svc.default.svc.cluster.local
# 预期：Name 解析出 10.96.x.x（与上面 CLUSTER-IP 一致）

kubectl exec -it net-demo -- curl -sS http://net-svc.default.svc.cluster.local
# 预期：hi —— 走名字能通
```

现在把 Pod 删掉重建，观察"IP 变了、名字不变"：

```bash
kubectl delete pod net-demo
kubectl run net-demo --image=nicolaka/netshoot:latest --restart=Never -- sleep 3600
kubectl get pod net-demo -o wide
# 预期：IP 变了（如 10.244.0.7）

kubectl get endpointslices -l kubernetes.io/service-name=net-svc
# 预期：ENDPOINTS 已自动刷成新 IP —— 这就是 Service 稳定的原因
```

**出了错怎么办**：

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| `nslookup` 报 `server can't find` | CoreDNS 挂了或 Pod 的 resolv.conf 错 | `kubectl get pods -n kube-system -l k8s-app=kube-dns`；`kubectl exec net-demo -- cat /etc/resolv.conf` |
| 解析出 IP 但 `curl` 拒绝连接 | EndpointSlice 为空（标签不匹配/Pod 未就绪） | `kubectl get endpointslices`，空就先查 `kubectl get pod --show-labels` |
| `curl` 超时不是拒绝 | kube-proxy 规则没下发 | `kubectl logs -n kube-system -l k8s-app=kube-proxy`，或 `iptables -t nat -L KUBE-SERVICES -n` |

## 三、判据表

| 现象 | 最可能原因 | 先跑什么 |
| --- | --- | --- |
| Pod IP 为 none，ContainerCreating | CNI 未就绪或网段冲突 | `kubectl describe pod`，看 kube-system 下 CNI Pod |
| 同节点通、跨节点超时 | 隧道端口被拦 / 节点路由缺失 | 节点上 `ip route`，防火墙放行 8472/4789 |
| 小包通、大包卡死 | MTU 被封装压小 | `ip link show eth0` 看 mtu，`ping -M do -s` 二分测 |
| 名字解析失败、直连 IP 正常 | CoreDNS 或 resolv.conf | `nslookup`、看 kube-dns Pod |
| 解析出 ClusterIP 但连不上 | EndpointSlice 空 / kube-proxy 异常 | `kubectl get endpointslices` |
| Pod 重建后客户端全挂 | 业务写死了旧 Pod IP | 改成 Service 域名 |
| 节点 NotReady 且新 Pod 无 IP | CNI DaemonSet 异常 | `kubectl logs -n kube-system <cni-pod>` |
| 同 Pod 两容器端口冲突 | 共享网络命名空间 | 容器端口错开，或拆成两个 Pod |

## 四、五个坑

1. **把 Pod IP 当固定地址写进配置**
   现象：Pod 一重建，客户端全连不上。
   原因：Pod IP 随调度、重建而变，本来就不固定。
   怎么避免：跨 Pod 访问只走 Service 名，IP 只用于临时排障。

2. **CNI 当成"只是插根网线"**
   现象：拿不到 IP，却一直在业务镜像里找问题。
   原因：CNI 同时管 IPAM、veth、网桥、路由。
   怎么避免：IP/路由异常先看 kube-system 下 CNI Pod 的日志与事件。

3. **跨节点不通就改应用代码**
   现象：同节点互访正常，跨节点超时，应用日志没报错。
   原因：问题在隧道端口、MTU 或节点路由。
   怎么避免：先 `ping` 对端 Pod IP，分清同节点/跨节点再决定查哪层。

4. **DNS 一挂就以为全网断了**
   现象：直连 IP 通、名字不通；或名字通但连不上。
   原因：前者是 CoreDNS/resolv.conf，后者是 EndpointSlice/kube-proxy。
   怎么避免：DNS 与转发分开验证，别一出问题就重启 CoreDNS。

5. **不看 EndpointSlice 就怀疑 Service 坏了**
   现象：Service 有 ClusterIP，流量却没后端。
   原因：后端 Pod 未就绪时 EndpointSlice 为空。
   怎么避免：先看 `endpointslices` 列表，空就查标签与 readinessProbe。

## 五、本章要点与练习

**要点**

- Pod 共享网络命名空间；`eth0` 是 veth 对容器端，宿主机侧挂 `cni0`；
- CNI = IPAM + veth + 网桥/路由，IP 异常先查这里；
- 同节点走网桥，跨节点走 overlay（VXLAN 8472/4789），封装会压小 MTU；
- Service 稳定的是名字和 ClusterIP，EndpointSlice 随 Pod 变，kube-proxy 下发规则；
- 排障顺序：Pod IP → 同/跨节点 → MTU → DNS → EndpointSlice。

**练习**

1. 用 `ping -M do -s` 二分法找出你集群的实际可用 MTU（从 1472 往下试）。
2. 起双节点 kind 集群，在节点上 `tcpdump` 抓到 VXLAN 包并截图记录。
3. 故意把 `net-svc` 的 selector 改错，观察 EndpointSlice 变空、`curl` 报错，再改回来。
4. 用 `kubectl run` 起两个容器在同一个 Pod（`--overrides` 加第二个容器），验证端口冲突报错。
5. 把 `net-demo` 删掉重建三次，记录每次 IP 与 EndpointSlice，确认 Service 始终可用。
