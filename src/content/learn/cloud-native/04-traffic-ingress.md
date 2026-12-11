---
title: 第 4 章 · 流量入口：Service、Ingress 与为什么外部访问不到
module: 入门篇
summary: 分清三种 Service 边界，看懂入口域名与路径匹配，沿四层链路定位六类访问不到。
minutes: 40
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「cloud-native」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

把外部访问想成从大街走进一栋写字楼：先到大门（入口控制器或负载均衡），前台按门牌（域名、路径）引到对应部门（Service），部门再把人领到具体工位（Pod）。任何一段门牌对不上、大门没开、部门没工位，访客都会被挡在外面。本章沿这条链路讲 Service 四类类型的选择、端点与容器端口对齐、ClusterIP 不通与 CNI 的关系、Ingress 控制器就绪与 IngressClass 匹配、externalTrafficPolicy 对源 IP 的影响，以及逐段验证命令。为什么外部访问不到，多半是某一段断了；按链路从外到内逐段取证，比反复重启 Pod 有效。

### 外部访问链路分段

一次外部请求经过：客户端 → 入口（Ingress 控制器 / 云负载均衡 / NodePort）→ Service → 端点（Pod）→ 容器端口。每段都有自己的地址与选择规则：入口按域名和路径匹配 Service，Service 按标签选择 Pod，端点再指向 Pod 内监听端口。排查从最外层开始：先确认入口可达，再看 Service 是否有端点，最后进容器确认端口在听。跨段混查容易误判，先定请求断在哪一段。

### 四类 Service 选择

Service 有四种常用类型。ClusterIP 默认，只在集群内分配虚拟地址，供内部互访。NodePort 在每个节点开一个高位端口，外部经节点端口访问，适合测试与简单暴露。LoadBalancer 由云厂商分配外部负载均衡，面向公网入口。ExternalName 把服务映射到外部域名，做 DNS 别名。选择看访问范围：内部调用用 ClusterIP，临时对外用 NodePort，生产公网用 LoadBalancer 或 Ingress。类型选错，外部自然访问不到；把内部服务建成 ClusterIP 又期待公网直连是常见误配。

### 端点与 targetPort

Service 有 `port`（Service 端口）、`targetPort`（Pod 端口）与容器内 `containerPort`。targetPort 要对准容器实际监听的端口；名字或数字对不上，端点虽可能存在但转发到错误端口，表现为连接拒绝或超时。先确认容器进程监听的端口，再对齐 targetPort。`get endpoints` 列出后端 Pod 与端口；端点为空说明标签选择器没匹配或 Pod 未就绪，端口对不上则端点有地址但后端不通。

### ClusterIP 与 CNI

ClusterIP 是集群内部虚拟服务地址，由 kube-proxy 与 CNI 配合转发。集群内访问不通时，先区分是 Service 无端点，还是跨节点 Pod 网络本身不通。CNI 未装、Pod 网段冲突或节点间路由缺失，会导致 ClusterIP 与 Pod 地址都不可达。Pod 间直连能通而 Service 不通，偏 Service 配置；连 Pod 直连都不通，偏 CNI 与节点网络。用跨节点测试 Pod 分别访问 Service 与 Pod IP，即可区分两层问题。

### Ingress 控制器与 class

Ingress 是七层路由规则，本身不接流量，必须有对应的 Ingress 控制器在集群里运行并监听规则。控制器未就绪、副本未起，Ingress 写了也没有入口承接。每个 Ingress 带 `ingressClassName`，要与控制器声明的 class 匹配；class 不匹配，规则被对应控制器忽略。域名解析先指向控制器入口地址，证书与路径规则在 Ingress 上配置。404 可能是控制器没加载规则、class 不符，也可能是后端服务无端点，逐层区分。

### externalTrafficPolicy 与源 IP

外部流量经 Service 转发时，`externalTrafficPolicy` 影响源 IP 保留。默认 Cluster 模式会把请求再转发到其他节点，源 IP 被换成节点地址；Local 模式保留客户端源 IP，但流量只能落到本节点后端，可能导致负载不均。需要按真实客户端 IP 做限流、审计或黑白名单时用 Local，并配合节点健康检查；不在意源 IP、更看重均衡时用 Cluster。源 IP 丢失先查策略与代理层级，不要误以为应用没取到真实地址。

## 二、动手：把服务从集群内暴露到外部

1. 先在集群内验证后端与 Service 端点：

对外暴露前先确认内部链路通，再谈入口。

```bash
kubectl get svc <svc> -o wide
# 预期：看 port 与 targetPort；核对 targetPort 是否等于容器监听端口
kubectl get endpoints <svc>
# 预期：列出就绪 Pod IP 与端口；为空先查标签选择器与就绪探针
```

```bash
kubectl exec <test-pod> -- curl -s http://<svc>:<port>/
# 预期：集群内能取到响应；不通先看端点，再进容器核对监听端口
```

容器内 `ss -lntp` 确认进程端口；targetPort 与 containerPort 不一致是内部不通的高频诱因。

2. 按访问范围选 Service 类型：

内部互访用 ClusterIP，临时对外用 NodePort，生产公网交给 LoadBalancer 或 Ingress。

```yaml
apiVersion: v1
kind: Service
metadata: { name: web, namespace: default }
spec:
  selector: { app: web }
  type: NodePort
  ports: [{ port: 80, targetPort: 8080, nodePort: 30080 }]
```

```bash
kubectl get svc web
# 预期：NodePort 30080；经任一节点 IP:30080 访问受节点防火墙与安全组限制
```

NodePort 只适合临时验证；生产公网入口用 LoadBalancer 或 Ingress 控制器，不直接把高位端口暴露给公网。

3. 装并核对 Ingress 控制器与 class：

Ingress 规则要有控制器承接，class 必须与控制器一致。

```bash
kubectl get pods -n ingress-nginx
# 预期：控制器副本运行；无副本则先安装对应控制器
kubectl get ingressclass
# 预期：列出可用 class；Ingress 的 ingressClassName 与之匹配
```

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata: { name: web, namespace: default }
spec:
  ingressClassName: nginx
  rules:
  - host: web.example.com
    http:
      paths:
      - path: /
        pathType: Prefix
        backend: { service: { name: web, port: { number: 80 } } }
```

域名先解析到控制器入口；控制器未就绪或 class 不匹配，规则不会被加载，表现为 404 或无入口响应。

4. 逐段从外到内验证，必要时调源 IP 策略：

先入口、再 Service、再端点、最后容器端口；源 IP 需求对应改策略。

```bash
curl -s -H 'Host: web.example.com' http://<控制器入口>/
# 预期：经入口取到响应；不通先看控制器日志与 Ingress 规则
kubectl get endpoints web
# 预期：后端端点就绪；再进容器确认 8080 在监听
```

```yaml
spec:
  externalTrafficPolicy: Local
```

需要保留真实客户端 IP 时设 Local，并关注本节点后端健康与均衡；取不到源 IP 先查策略与前置代理是否已改写地址。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 外部访问不到，集群内也不通 | Service 无端点或 targetPort 错 | get endpoints，核对标签与容器监听端口 |
| Service 有 IP 但端点为空 | 选择器不符或 Pod 未就绪 | 比对标签与探针状态，describe 看事件 |
| 连 Pod 直连都不通 | CNI 未装、网段冲突或节点路由缺失 | 查 CNI 插件状态与 Pod 网段，跨节点测试 |
| Ingress 加载后仍 404 | 控制器未就绪、class 不符或后端无端点 | 查控制器副本、ingressClassName 与后端端点 |
| NodePort 外部连不上 | 节点防火墙、安全组未放通高位端口 | 核对节点端口与安全组，先节点本机测试 |
| 后端拿到的源 IP 是节点地址 | externalTrafficPolicy 为 Cluster | 查策略，需要真实 IP 改 Local 并看健康检查 |
| 域名打不开 | DNS 未解析到控制器入口 | 核对解析记录指向与控制器外部地址 |

## 四、五个坑

1. **把内部服务建成 ClusterIP 又期待公网直连**
   现象：集群内能访问，外部完全连不上。
   原因：Service 类型只允许集群内寻址，没有外部入口。
   怎么避免：按访问范围选类型，公网入口走 LoadBalancer 或 Ingress。

2. **targetPort 与容器端口对不上**
   现象：端点存在但转发连接拒绝或超时。
   原因：Service 转发到错误端口，容器进程监听在另一端口。
   怎么避免：先在容器内确认监听端口，再对齐 targetPort 与 containerPort。

3. **以为写了 Ingress 就有入口**
   现象：规则存在，但请求没有任何控制器承接。
   原因：集群里没装对应 Ingress 控制器，或副本未就绪。
   怎么避免：先确认控制器运行并监听，再核对规则是否被加载。

4. **IngressClass 与控制器不匹配**
   现象：规则被忽略，域名一直 404。
   原因：Ingress 声明的 class 没有控制器对应。
   怎么避免：get ingressclass 核对名称，Ingress 填匹配的 ingressClassName。

5. **源 IP 丢失却只在应用层排查**
   现象：限流、审计拿到的都是节点地址，看不到真实客户端。
   原因：Cluster 策略二次转发改写了源 IP，或前置代理已改写。
   怎么避免：需要真实 IP 时用 Local 策略并配健康检查，同时排查前置代理头。

## 五、检查清单

1. [ ] 能说清客户端到容器端口的完整链路与每段职责
2. [ ] 能按访问范围选 ClusterIP、NodePort、LoadBalancer、ExternalName
3. [ ] 会核对 port、targetPort 与 containerPort 三者对应关系
4. [ ] 排障先看 endpoints 是否为空，再查标签选择器与就绪探针
5. [ ] 能区分 Service 配置问题与 CNI Pod 网络问题
6. [ ] 知道 Ingress 需要对应控制器运行，规则本身不接流量
7. [ ] 会核对 ingressClassName 与控制器 class 是否匹配
8. [ ] 会从入口、Service、端点到容器端口逐段验证
9. [ ] 理解 externalTrafficPolicy Cluster 与 Local 对源 IP 的影响
10. [ ] 部署前确认域名解析、入口地址与后端端点都已就绪
