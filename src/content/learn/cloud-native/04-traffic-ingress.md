---
title: 第 4 章 · 流量入口：Service、Ingress 与为什么外部访问不到
module: 入门篇
summary: 分清三种 Service 边界，看懂入口域名与路径匹配，沿四层链路定位六类访问不到。
minutes: 40
---

## 一、先弄懂它是什么

把流量访问想成寄快递找门店：收件地址先由 DNS 解析到商场入口（入口负载均衡），入口按店名和片区把人引到对应铺位（Ingress 路由），铺位门口的接待台（Service）再把客人领到在岗店员（Pod）。任何一段对不上，客人要么找不到店，要么被引到空铺位；排查时要从外到内逐层确认，而不是一上来就翻 Pod 日志。

一句话定义：本章讲业务服务怎么把流量接进来：先按暴露范围选 Service 类型，再用 Ingress 做域名与路径路由，外部访问沿 DNS、入口、Service、Pod 四层链路走；"访问不到"按这四层逐段定位。边界：本章不展开 CNI 实现与负载均衡厂商特性，Service 转发原理在网络原理章节讲，这里只讲选型边界与落地判据。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| ClusterIP | 默认 Service 类型，分配集群内部虚拟地址，只在集群内可访问 |
| NodePort | 在每个节点上开一个固定端口，通过节点 IP 加端口访问 |
| LoadBalancer | 由云平台（或本地负载均衡器）分配外部访问入口，转发到后端 |
| Ingress | 七层路由规则，按域名与路径把请求转发到对应 Service |
| IngressClass | 标识这条 Ingress 由哪个入口控制器实现，规则不会凭空生效 |
| Endpoints | Service 选中的后端 Pod 地址列表；列表为空说明后端没选中或未就绪 |
| pathType | 路径匹配方式，分精确匹配、前缀匹配与由控制器决定三类 |
| NetworkPolicy | 网络访问策略，可放行或拦截 Pod 之间、入口到 Pod 的流量 |
| DNS | 域名解析，把访问域名指向入口地址；解析错了后面链路再通也到不了 |

## 二、动手：把服务从集群内暴露到外部

**Step 1｜先确认后端就绪，查看 Endpoints**

为什么：Service 是否有后端，最快的判断是看 Endpoints；后端没选中或没就绪，后面入口配得再对也没流量。

```bash
kubectl get endpoints order-api -n prod
# 预期：ENDPOINTS 列列出若干 Pod 地址加容器端口；列为空先查选择器标签与就绪状态
```

偏差排查：Endpoints 为空时，先核对 Service 的 selector 与 Pod 标签是否一致，再看 Pod 是否 Ready；readiness 未通过的副本不会进入 Endpoints。

**Step 2｜按暴露范围选 Service 类型**

为什么：三种类型边界不同，选错会让内部服务暴露过宽，或外部流量没有可用入口。

```yaml
# svc-order-api.yaml
apiVersion: v1
kind: Service
metadata: { name: order-api, namespace: prod }
spec:
  selector: { app: order-api }
  ports: [{ port: 80, targetPort: 8080 }]
  type: ClusterIP
```

```yaml
# 需要通过节点直连时改为 NodePort，端口落在 30000–32767 范围
spec:
  type: NodePort
  ports: [{ port: 80, targetPort: 8080, nodePort: 30080 }]
```

```yaml
# 需要外部入口时改为 LoadBalancer，由入口分配外部地址
spec:
  type: LoadBalancer
```

```bash
kubectl apply -f svc-order-api.yaml
kubectl get svc order-api -n prod
# 预期：ClusterIP 只显示集群内地址；NodePort 显示节点端口；LoadBalancer 额外显示外部入口地址
```

边界：ClusterIP 是集群内服务互访的默认选择；NodePort 让每台节点都开端口，适合临时调试或节点直连场景；LoadBalancer 面向正式外部流量，由入口设备转发。ClusterIP 虚拟地址由 kube-proxy 实现转发，ping 不通属正常，端口连通性要靠实际请求判断。

偏差排查：外部能访问到 NodePort 却访问不到 ClusterIP，是类型边界造成的，不是故障；反过来内部服务被配成 NodePort 或 LoadBalancer，要按暴露范围收回。

**Step 3｜写 Ingress，核对 host、path 与后端端口**

为什么：入口按域名和路径路由，host 不匹配、路径不命中、后端端口写错都会落到默认后端或 404。

```yaml
# ingress-order-api.yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata: { name: order-api, namespace: prod }
spec:
  ingressClassName: nginx
  rules:
  - host: api.example.com
    http:
      paths:
      - path: /v1
        pathType: Prefix
        backend:
          service: { name: order-api, port: { number: 80 } }
```

```bash
kubectl apply -f ingress-order-api.yaml
kubectl get ingress order-api -n prod
# 预期：规则显示 host 为 api.example.com，后端指向 order-api 的 80 端口
```

匹配要点：pathType=Prefix 按路径段匹配，`/v1` 能匹配 `/v1` 与 `/v1/x`，不匹配 `/v1x`；后端 port 填的是 Service 的端口，不是容器 targetPort。Ingress 只是一条规则，必须有对应控制器在集群内运行，规则才会被实现。

偏差排查：返回 404 先核对请求 Host 头是否与规则 host 一致、路径是否命中前缀；后端 502 先查 Service 端口号与 Endpoints 是否有就绪副本。

**Step 4｜沿四层链路逐层验证**

为什么：外部访问链路是 DNS → 入口 → Service → Pod，哪一层断了问题就在哪一层，逐层请求可以一次定位断点。

```bash
# 第一层：Pod 自身
kubectl exec -n prod deploy/order-api -- curl -s http://127.0.0.1:8080/healthz
# 预期：返回健康响应；不通先查容器内端口与进程

# 第二层：Service，在临时调试容器里访问
kubectl run tmp-check --rm -it --image=registry.example.com/curl:latest -n prod -- \
  curl -s http://order-api.prod.svc.cluster.local/v1/healthz
# 预期：经 Service 访问到后端；不通先看 Endpoints 与 Service 端口

# 第三层：入口控制器内带 Host 头访问
kubectl exec -n ingress-nginx deploy/ingress-nginx-controller -- \
  curl -s -H "Host: api.example.com" http://127.0.0.1/v1/healthz
# 预期：控制器按规则转发到后端；不通查 IngressClass 与 host/path

# 第四层：外部域名访问
curl -s http://api.example.com/v1/healthz
# 预期：经 DNS 与入口返回业务响应；不通先查 DNS 解析到的地址
```

偏差排查：某一层返回连接拒绝，问题留在该层；Pod 通、Service 不通查选择器与端点，Service 通、入口不通查路由规则，入口通、外部不通查 DNS 与入口健康检查。

**Step 5｜按六类顺序排查"访问不到"**

为什么：访问不到的原因分布在链路各层，按从外到内的固定顺序排查，能避免在 Pod 日志里反复打转。

```bash
# 1. DNS 是否解析到入口地址
nslookup api.example.com
# 预期：返回入口对应的保留段地址；解析不到或地址不符先查 DNS 记录

# 2. 入口控制器是否在运行
kubectl get pods -n ingress-nginx
# 预期：控制器副本 Running；缺失时 Ingress 规则不会被实现

# 3. 后端 Endpoints 是否就绪
kubectl get endpoints order-api -n prod
# 预期：列出就绪 Pod 地址；为空回到选择器与探针排查
```

六类排查点依次为：DNS 没解析到入口地址；入口负载均衡健康检查失败、后端被标记异常；Ingress 控制器未运行或 IngressClass 对不上；请求 Host 与规则 host 不一致；Service 端口写错或后端选择器不匹配；NetworkPolicy 或节点防火墙拦住入口到 Pod 的流量。

偏差排查：用控制器内 `curl` 带 Host 头能通、外部不通，问题在 DNS 或入口健康检查；控制器内也不通，问题在 Service 之后。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 域名解析不到入口地址 | DNS 记录未配或指向了错误地址 | `nslookup` 看解析结果，核对域名与入口地址绑定 |
| 入口把所有后端标记异常，返回 502/503 | 健康检查路径或端口配错 | 核对入口健康检查指向的端口与路径，查后端就绪状态 |
| Ingress 规则建好了但完全不生效 | 控制器未运行，或 IngressClass 不匹配 | `kubectl get pods -n ingress-nginx` 与 `kubectl get ingressclass` |
| 带域名访问返回默认后端或 404 | 请求 Host 与规则 host 不一致 | 用 `curl -H "Host: api.example.com"` 复现并核对规则 host |
| 规则命中路径但后端 502 | 后端 Service 端口写错，或 Endpoints 为空 | 核对后端 port 是 Service 端口，查 `kubectl get endpoints` |
| 控制器内能通，Pod 却收不到请求 | NetworkPolicy 或防火墙拦截 | 从控制器 exec 到 Pod 网络路径逐段测，查策略放行规则 |
| ClusterIP 地址 ping 不通但请求正常 | 虚拟地址由 kube-proxy 转发，不响应 ICMP | 用 curl 发真实请求判断，不要把 ping 不通当故障 |

## 四、五个坑

1. **把 Service 类型按"能暴露就行"随意选**：内部互访服务被配成 NodePort 或 LoadBalancer，每台节点都开端口，攻击面被放大。错了会怎样：内部数据库、缓存入口暴露到节点或外部；选型先看访问范围，集群内互访优先 ClusterIP。
2. **以为建了 Ingress 资源就有入口**：Ingress 只是规则描述，没有对应控制器监听并实现规则，流量不会自动进来。错了会怎样：规则存在却无人转发，外部访问不到；先确认控制器副本运行，再核对 IngressClass 与规则匹配。
3. **后端端口填成容器端口**：Ingress 后端指向的是 Service 的 port，写成容器 targetPort 会转发到错误端口。错了会怎样：规则命中但后端拒绝连接；核对顺序是 Service port 再到 targetPort。
4. **pathType 不写或路径段理解错**：前缀按路径段匹配，`/v1` 不匹配 `/v1x`；缺 pathType 时行为由控制器决定，规则与预期不一致。错了会怎样：部分路径 404，上线后才发现路由漏配；规则里显式写 Exact 或 Prefix，并用请求逐条验证。
5. **只在一层做链路排查**：从 Pod 日志开始翻，DNS、入口、策略层的问题被漏掉。错了会怎样：故障定位绕远路，后端没动却反复重启 Pod；固定按 DNS → 入口 → Service → Pod 顺序逐层发请求，断点停在哪层就查哪层。

## 五、检查清单

```text
[ ] 能按访问范围说清 ClusterIP、NodePort、LoadBalancer 三者的边界
[ ] 会用 kubectl get endpoints 判断后端是否选中且就绪
[ ] Ingress 配了 ingressClassName，且集群内有对应控制器运行
[ ] 规则写明 host 与 pathType，后端端口填的是 Service 端口
[ ] 能沿 Pod → Service → 入口控制器 → 外部四层逐层发请求定位断点
[ ] 能按 DNS、入口健康检查、控制器、host、后端端口、网络策略六类顺序排查
[ ] 知道 ClusterIP 虚拟地址 ping 不通属正常，连通性靠真实请求判断
[ ] 练习目录保留 Service 与 Ingress YAML，敢改 host 或路径复现 404 再修回
```
