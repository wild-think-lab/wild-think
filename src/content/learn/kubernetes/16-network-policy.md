---
title: 第 16 章 · NetworkPolicy 与多租户隔离
module: 进阶篇
summary: 讲清网络策略白名单语义与 CNI 前提，会写最小隔离策略并正反验证命中。
minutes: 45
---

## 一、先弄懂它是什么

把集群网络想成一栋开放式办公楼：默认情况下任何房间都能走到任何房间，门不上锁。NetworkPolicy 是给被选中的房间装上门禁：没写进允许清单的人进不来、没写进清单的地方也出不去。注意门禁只装在被策略选中的房间上，没被选中的房间仍然全通；而且门禁系统要楼里本来就有，写了规则却没有对应设备，门照样敞开。

一句话定义：NetworkPolicy 是集群层的网络隔离规则，用选择器圈定 Pod，按 ingress、egress 两个方向写允许清单；它是白名单语义，被选中的 Pod 未明确放行的流量默认拒绝。边界：它只做三层到四层的网段、标签、端口隔离，不做七层内容过滤、用户身份授权和流量加密，那些要靠网关或服务网格。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| NetworkPolicy | 圈定一组 Pod 并声明允许哪些进出流量的规则对象 |
| 白名单语义 | 被策略选中的 Pod，未明确写进允许清单的方向一律拒绝 |
| podSelector | 按标签选中"谁被约束"；空 `{}` 表示本命名空间所有 Pod |
| namespaceSelector | 按命名空间标签选择来源或目标命名空间 |
| ipBlock | 按 IP 段选择来源，只认网段，不认服务名 |
| policyTypes | 声明约束 Ingress 还是 Egress；只写一个方向，另一个方向仍全通 |
| ingress / egress | 入方向规则与出方向规则，两个方向都要单独写 |
| CNI | 容器网络插件，真正在节点上拦包执行策略的是它，Kubernetes 只存规则对象 |
| CoreDNS | 集群内域名解析组件，跑在 kube-system，UDP/TCP 53 端口 |
| default-deny | 选中命名空间全部 Pod、两个方向都拒绝的基线策略，再逐条放行 |

## 二、动手：从基线拒绝到逐条放行并验证命中

**Step 1｜先确认 CNI 支持策略，再看现有规则**

为什么：NetworkPolicy 要靠 CNI 真正拦包；不支持的 CNI 会把规则静默忽略，写再多策略流量照样通。先确认执行方，再谈规则。

```bash
kubectl get pods -n kube-system -o wide
# 预期：看到 calico、cilium 等支持策略的插件 Pod；只看到 flannel 一类不支持策略的插件，规则不会生效
kubectl get networkpolicy -A
# 预期：列出各命名空间现有策略；没有输出表示当前还没配任何隔离规则
```

偏差排查：策略写了流量照通，第一步查 CNI 而不是查规则；不支持策略的网络插件不会报错，只会安静地忽略规则。

**Step 2｜写 default-deny 基线，并单独放行 DNS**

为什么：基线策略选中命名空间全部 Pod、两个方向都拒绝；不放行 CoreDNS，服务名解析先断掉，所有跨服务调用都会超时。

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

```bash
kubectl apply -f default-deny.yaml
kubectl get netpol -n app
# 预期：default-deny 出现在列表；此时 app 命名空间内 Pod 除 DNS 外进出都被拒绝
```

偏差排查：加完基线全部超时，基本是 DNS 没放行；核对 egress 里 namespaceSelector 是否指向 kube-system、53 端口 UDP 与 TCP 是否都写了。

**Step 3｜按标签放行网关到业务服务的入方向流量**

为什么：最小隔离只放行该放的来源；同一个 `from` 项里 namespaceSelector 与 podSelector 是"与"关系，分成两项才是"或"关系，写错会把放行范围放大。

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

```bash
kubectl apply -f allow-from-gateway.yaml
kubectl describe netpol allow-from-gateway -n app
# 预期：摘要显示选中的 Pod 数量与来源选择器；选中数量为 0 说明标签没匹配上
```

偏差排查：describe 里选中 Pod 数为 0，先核对业务 Pod 标签与 podSelector；来源标签对不上，网关流量仍被拒绝。出方向如果也要限制，必须另写 egress 段，只写 Ingress 不会约束外连。

**Step 4｜正反两面测连通性，确认规则真的命中**

为什么：策略是否生效不能凭感觉；该通的要通、该断的要断，两边都测过才算落地。

```bash
kubectl exec -n app deploy/client -- nc -zv order 8080
# 预期：来源在放行清单内时连接成功；来源不在清单内时连接被拒或超时
kubectl exec -n app deploy/client -- nslookup order.default.svc.cluster.local
# 预期：DNS 解析正常；解析失败回到 Step 2 核对 DNS 放行
kubectl get netpol -n app
# 预期：列出策略；describe 某条策略可复查选择器命中的 Pod 与端口
```

偏差排查：服务网格 sidecar 劫持流量后，源地址变成代理地址，按 ipBlock 写的策略会失效；网格内的授权要用网格自己的授权规则，不要把两套机制混用。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 策略写了，流量照样互相访问 | CNI 不支持 NetworkPolicy，规则被静默忽略 | `kubectl get pods -n kube-system` 确认插件类型；不支持时换支持策略的 CNI |
| 加完策略全线超时、服务名解析失败 | Egress 没放行 CoreDNS 的 53 端口 | 核对 egress 段 namespaceSelector 指向 kube-system，UDP 与 TCP 53 都写了 |
| 入方向被管，Pod 仍能随意外连 | 只写了 Ingress，policyTypes 缺 Egress | 策略里补 policyTypes: Egress 并写 egress 规则 |
| describe 显示选中 Pod 数为 0 | podSelector 标签写错，圈不到任何 Pod | `kubectl get pods --show-labels` 对照业务标签改选择器 |
| 按服务名写在 ipBlock 里不生效 | ipBlock 只认 IP 网段，不认域名 | 改用 namespaceSelector 加 podSelector；按网段限制才用 ipBlock |
| 上了 sidecar 后按 IP 的规则失效 | 代理劫持流量，源地址变成代理地址 | 理清源 IP 来源；网格内用网格授权规则，不混用两套 |
| 放行范围比预期大 | 同一项内选择器被当成"或"，或多写了一条 from | 复查每条 from：同一项内是"与"，分多项是"或"；收窄到必要来源 |

## 四、五个坑

1. **以为 NetworkPolicy 默认就是全拒绝**：集群默认网络是全通的，策略不是"加规则限制"，而是被选中后改变默认行为。某个 Pod 被任一策略选中，它未明确允许的方向才变白名单拒绝；没被选中的 Pod 仍和从前一样全通。先搞清楚谁被选中，再谈隔离范围。
2. **忽略 CNI 是否支持，策略静默失效**：Kubernetes 只存策略对象，真正拦包的是 CNI 插件；不支持策略的插件不会报错，只会安静忽略所有规则。配隔离前先确认插件类型，上线后必须正反两面测试，不能 apply 完就当隔离已生效。
3. **只写 Ingress，以为出方向也被管住**：ingress 与 egress 是两个独立方向，只写入方向规则，Pod 外连仍然全通。要防数据外流或限制访问数据库，必须单独写 egress 段，并在 policyTypes 里声明 Egress。
4. **忘放 DNS，基线拒绝后全链路超时**：解析服务名要走 kube-system 的 CoreDNS 53 端口；Egress 一拒绝，DNS 先挂，表现为所有跨服务调用超时，而不是单个接口不通。配 default-deny 后第一件事就是放行 DNS，再逐条加业务放行。
5. **把 ipBlock 当服务名规则用，或混用网格授权**：ipBlock 只对 IP 网段生效，写服务名不会匹配；引入 sidecar 后源地址被代理改写，按 IP 判断的规则整体失效。集群内服务间隔离优先用标签与命名空间选择器，网格内授权交给网格自己的机制。

## 五、检查清单

```text
[ ] 能说清 NetworkPolicy 是白名单语义：被选中的 Pod 未放行方向默认拒绝
[ ] 配策略前先确认 CNI 支持 NetworkPolicy，知道不支持会静默失效且不报错
[ ] 会用 podSelector、namespaceSelector、ipBlock 圈定来源，分清"与"和"或"
[ ] 知道 ingress 与 egress 两个方向要分别写、分别在 policyTypes 声明
[ ] 会写 default-deny 基线并单独放行 CoreDNS 的 UDP、TCP 53 端口
[ ] 会用 describe netpol 复查选择器命中的 Pod 数量与端口
[ ] 隔离策略上线前做过正反两面测试：该通的通、该断的断
[ ] 练习目录保留基线与放行策略 YAML，改动前先在测试命名空间验证再推广
```
