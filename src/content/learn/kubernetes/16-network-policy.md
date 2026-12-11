---
title: 第 16 章 · NetworkPolicy 与多租户隔离
module: 进阶篇
summary: 讲清网络策略白名单语义与 CNI 前提，会写最小隔离策略并正反验证命中。
minutes: 45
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

把集群网络想成一栋开放式办公楼：默认任何房间都能走到任何房间，门不上锁。NetworkPolicy 是给被选中的房间装上门禁：没写进允许清单的人进不来、没写进清单的地方也出不去。门禁只装在被策略选中的房间上，没被选中的房间仍然全通；门禁系统要楼里本来就有，写了规则却没有对应设备，门照样敞开。NetworkPolicy 用选择器圈定 Pod，按 ingress、egress 两个方向写允许清单，白名单语义；它只做三层到四层网段、标签、端口隔离，七层内容过滤与身份授权靠网关或服务网格。CNI/Service 实现原理见第 9 章。

### 默认拒绝与白名单思路

集群默认网络是全通的，策略不是加规则限制，而是被选中后改变默认行为。某个 Pod 被任一策略选中，它未明确允许的方向才变白名单拒绝；没被选中的 Pod 仍和从前一样全通。落地思路是先写 default-deny 基线，选中命名空间全部 Pod、两个方向都拒绝，再逐条放行该放的来源与目标。先搞清楚谁被选中，再谈隔离范围。

### 三段选择器语义

podSelector 按标签选中谁被约束，空 {} 表示本命名空间所有 Pod。namespaceSelector 按命名空间标签选择来源或目标命名空间。ipBlock 按 IP 段选择来源，只认网段不认服务名。同一个 from 项里 namespaceSelector 与 podSelector 是与关系，分成两项才是或关系，写错会把放行范围放大。describe netpol 能复查选择器命中的 Pod 数量；选中数量为 0 说明标签没匹配上。

### 多条策略叠加：并集还是交集

一个 Pod 可能被多条 NetworkPolicy 同时选中。判读规则：入方向（或出方向）上，所有选中该 Pod 的策略在该方向的规则取并集——只要有一条策略放行，流量就允许；不是取交集收紧。多条策略是叠加放宽，不能靠再加一条策略去缩小另一条已经放开的范围；要收窄必须回到原策略改选择器与端口。

### DNS 出口必须放行

解析服务名要走 kube-system 的 CoreDNS 53 端口。Egress 一拒绝，DNS 先挂，表现为所有跨服务调用超时，而不是单个接口不通。配 default-deny 后第一件事就是放行 DNS，UDP 与 TCP 53 都要写；再逐条加业务放行。加完基线全线超时、服务名解析失败，基本是 DNS 没放行，核对 egress 里 namespaceSelector 是否指向 kube-system、53 端口两种协议是否都写了。

### CNI 是否支持策略的确认方法

Kubernetes 只存策略对象，真正在节点上拦包执行策略的是 CNI。不支持策略的插件不会报错，只会安静忽略所有规则。配隔离前先确认插件类型：kubectl get pods -n kube-system -o wide 看是 Calico、Cilium 这类支持策略的插件，还是 Flannel 一类不支持策略的插件。策略写了流量照样通，第一步查 CNI 而不是查规则；不支持时要先换支持策略的网络插件。

### 多租户三套模板

多租户隔离常用三套模板。第一套命名空间级 default-deny：每个租户独立命名空间，基线拒绝后只放行本命名空间内部与必要出口。第二套按标签分段：同命名空间内用 app 标签把前端、后端、中间件分段，只允许指定段互访。第三套按网段或外部来源 ipBlock：对来自集群外部的入口做网段限制。三套模板都要配合 DNS 放行与正反连通测试；引入 sidecar 后源地址被代理改写，按 IP 判断的规则整体失效，网格内授权交给网格自己的机制。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| NetworkPolicy | 圈定一组 Pod 并声明允许哪些进出流量的规则对象 |
| 白名单语义 | 被选中 Pod 未明确写进清单的方向一律拒绝 |
| podSelector | 按标签选中谁被约束，空 {} 表示本命名空间所有 Pod |
| namespaceSelector | 按命名空间标签选择来源或目标命名空间 |
| ipBlock | 按 IP 段选择来源，只认网段不认服务名 |
| policyTypes | 声明约束 Ingress 还是 Egress，只写一个方向另一个仍全通 |
| CNI | 真正在节点上拦包执行策略的网络插件 |
| default-deny | 选中全部 Pod、两方向都拒绝的基线策略，再逐条放行 |

合格隔离策略与写了规则就以为安全的差别在选中范围、方向完整、DNS 放行、CNI 前提与正反验证：

- 合格：先确认 CNI 支持，default-deny 基线放行 DNS，选择器与端口最小化，多策略并集判读清楚，上线正反测试。
- 不合格：默认以为全拒绝，忽略 CNI 静默失效，只写 Ingress，忘放 DNS，ipBlock 写服务名，apply 完不测试。

**底线：被选中才变白名单拒绝；三条选择器分清与或；多策略同方向取并集；先放 DNS 再放业务；先确认 CNI 支持；上线正反两面测连通。**

## 二、动手：从基线拒绝到逐条放行并验证命中

1. 先确认 CNI 支持策略，再看现有规则：

NetworkPolicy 靠 CNI 真正拦包；不支持的 CNI 会把规则静默忽略，写再多策略流量照样通。

```bash
kubectl get pods -n kube-system -o wide
# 预期：看到 calico、cilium 等支持策略的插件；只看到 flannel 一类则规则不会生效
kubectl get networkpolicy -A
# 预期：列出各命名空间现有策略；没有输出表示当前还没配隔离规则
```

策略写了流量照通，第一步查 CNI 而不是查规则。

2. 写 default-deny 基线，单独放行 DNS：

基线选中命名空间全部 Pod、两方向都拒绝；不放行 CoreDNS，服务名解析先断掉。

```yaml
# default-deny.yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: default-deny, namespace: app }
spec:
  podSelector: {}
  policyTypes: [Ingress, Egress]
  egress:
  - to:
    - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: kube-system } }
      ports:
      - { protocol: UDP, port: 53 }
      - { protocol: TCP, port: 53 }
```

apply 后 get netpol -n app 应看到 default-deny；app 内 Pod 除 DNS 外进出都被拒绝。

加完基线全部超时，核对 egress namespaceSelector 是否指向 kube-system、53 端口 UDP 与 TCP 是否都写了。

3. 按标签放行网关到业务服务的入方向：

最小隔离只放行该放的来源；同一项内 namespaceSelector 与 podSelector 是与，分成两项才是或。

```yaml
# allow-from-gateway.yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: allow-from-gateway, namespace: app }
spec:
  podSelector: { matchLabels: { app: order } }
  policyTypes: [Ingress]
  ingress:
  - from:
    - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: ingress-nginx } }
      podSelector: { matchLabels: { app.kubernetes.io/name: ingress-nginx } }
    ports:
    - { protocol: TCP, port: 8080 }
```

apply 后 describe netpol allow-from-gateway -n app，摘要显示选中 Pod 数量与来源选择器；选中为 0 说明标签没匹配上。

出方向也要限制必须另写 egress 段，只写 Ingress 不会约束外连。

4. 正反两面测连通性，确认规则真命中：

策略是否生效不能凭感觉；该通的要通、该断的要断，两边都测过才算落地。

```bash
kubectl exec -n app deploy/client -- nc -zv order 8080
# 预期：来源在放行清单内连接成功；不在清单内连接被拒或超时；解析失败回基线核对 DNS 放行
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 策略写了流量照样互相访问 | CNI 不支持 NetworkPolicy，规则被静默忽略 | get pods -n kube-system 确认插件类型，不支持换支持策略的 CNI |
| 加完策略全线超时、解析失败 | Egress 没放行 CoreDNS 的 53 端口 | 核对 egress namespaceSelector 指向 kube-system，UDP/TCP 53 都写了 |
| 入方向被管，Pod 仍能随意外连 | 只写 Ingress，policyTypes 缺 Egress | 策略补 policyTypes: Egress 并写 egress 规则 |
| describe 显示选中 Pod 数为 0 | podSelector 标签写错，圈不到 Pod | get pods --show-labels 对照业务标签改选择器 |
| 按服务名写在 ipBlock 里不生效 | ipBlock 只认 IP 网段不认域名 | 改用 namespaceSelector 加 podSelector；按网段限制才用 ipBlock |
| 上 sidecar 后按 IP 的规则失效 | 代理劫持流量，源地址变成代理地址 | 理清源 IP 来源；网格内用网格授权，不混用两套 |
| 放行范围比预期大 | 同一项内选择器被当成或，或多写一条 from | 复查每条 from：同项内是与，分多项是或，收窄到必要来源 |

## 四、五个坑

1. **以为 NetworkPolicy 默认就是全拒绝**
   现象：没被选中的 Pod 仍和从前一样全通，隔离没覆盖到。
   原因：集群默认网络全通，策略只改变被选中 Pod 的默认行为。
   怎么避免：先搞清楚谁被选中，未明确允许的方向才拒绝。

2. **忽略 CNI 是否支持，策略静默失效**
   现象：apply 了策略，流量照样互相访问。
   原因：Kubernetes 只存策略对象，拦包的是 CNI；不支持的插件安静忽略规则且不报错。
   怎么避免：配隔离前先确认插件类型，上线后正反两面测试。

3. **只写 Ingress，以为出方向也被管住**
   现象：Pod 仍能随意外连，数据可能外流。
   原因：ingress 与 egress 是两个独立方向，只写入方向外连仍全通。
   怎么避免：限制外连单独写 egress 段，并在 policyTypes 声明 Egress。

4. **忘放 DNS，基线拒绝后全链路超时**
   现象：所有跨服务调用超时，而不是单个接口不通。
   原因：解析服务名走 CoreDNS 53，Egress 一拒 DNS 先挂。
   怎么避免：default-deny 后第一件事放行 UDP、TCP 53，再加业务放行。

5. **把 ipBlock 当服务名规则用，或混用网格授权**
   现象：按 IP 判断的规则整体失效。
   原因：ipBlock 只对网段生效，sidecar 后源地址被代理改写。
   怎么避免：集群内服务间隔离用标签与命名空间选择器，网格内授权交给网格机制。

## 五、检查清单

```text
[ ] 能说清白名单语义：被选中 Pod 未放行方向默认拒绝
[ ] 配策略前先确认 CNI 支持 NetworkPolicy，知道不支持会静默失效
[ ] 会用 podSelector、namespaceSelector、ipBlock 圈定来源，分清与和或
[ ] 知道多条策略同方向取并集，收窄范围要改原策略而非加新策略抵消
[ ] 知道 ingress 与 egress 两方向分别写、分别在 policyTypes 声明
[ ] 会写 default-deny 基线并单独放行 CoreDNS 的 UDP、TCP 53
[ ] 会用 describe netpol 复查选择器命中 Pod 数量与端口
[ ] 隔离上线前正反两面测试：该通的通、该断的断
[ ] 多租户按命名空间、标签分段、网段三类模板规划隔离范围
[ ] 练习目录保留基线与放行 YAML，改动前先在测试命名空间验证再推广
```
