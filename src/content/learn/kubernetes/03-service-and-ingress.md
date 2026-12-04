---
title: 第 3 章 · Service、Ingress 与集群内外的流量
module: 入门篇
summary: 分清服务四种类型，理解选择器与后端地址清单的对应，看懂入口按域名路径路由的链路。
minutes: 35
---

## 一、先弄懂它是什么

Service 给一组 Pod 一个稳定虚拟地址并做四层负载均衡；Ingress 在七层按域名和路径把外部流量转到 Service。Ingress 本身只是路由规则，真正监听转发要靠已装好的 Ingress Controller；Service 不做七层内容识别。veth、CNI、kube-proxy 转发原理见网络深章节。

### 四类 Service 的用途

ClusterIP 是默认类型，虚拟地址只在集群内部可达；NodePort 在每个节点开放高位端口，外部可经节点端口访问；LoadBalancer 对接云负载均衡器给外部地址；Headless（`clusterIP: None`）不分配虚拟 IP，DNS 直接返回后端 Pod 地址，供 StatefulSet 按稳定标识寻址。

### selector 与 Endpoints 的对应

Service 不靠端口号猜后端，而靠 selector 标签圈定 Pod。Endpoints 是背后实际可转发的就绪 Pod 地址清单，由 selector 匹配通过就绪检查的 Pod 生成。selector 写错或 Pod 没打标签，Endpoints 就是空的，流量无处可去；Pod Running 但 READY 为 0 也不会进清单。

### port、targetPort 与 containerPort 分工

三个端口各管一段：`port` 是 Service 对外端口；`targetPort` 是转发到容器实际监听的端口；`containerPort` 是 Pod 定义里声明的监听端口。容器监听 8080，Service 的 targetPort 就必须写 8080；写错 targetPort 时 Service 存在、端口也开着，后端连接却被拒绝。

### Ingress 的 host/path 与 IngressClass

Ingress 规则按 `host`（域名）和 `path`（路径）把请求分到不同 Service，`pathType: Prefix` 做前缀匹配。`ingressClassName` 标记规则交给哪个 Controller 处理，必须与已装控制器类别一致；写错规则会被静默忽略，表现为配了 Ingress 流量却不走它。

### 调试链路：DNS → Endpoints → Controller 日志

不通时从外往内逐段排除：先在集群内解析 Service 名，解析失败查 DNS 组件；再看 Endpoints 有没有就绪后端；直连 Service 通而走 Ingress 不通，问题在 Controller 或规则，查控制器日志与 ADDRESS 回填。直连 Service 也不通，回到 Endpoints、selector、就绪状态这一层。

### 互访被拦与 NetworkPolicy 边界

默认集群内全通，但某命名空间一旦配了拒绝策略，同一集群两个服务可能互相访问不了；排查互访最后一步查 NetworkPolicy，策略语法见网络策略章节。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| Service | 为一组 Pod 提供稳定虚拟 IP、DNS 名和负载均衡的对象 |
| ClusterIP | 默认类型，虚拟地址只在集群内部可达 |
| NodePort | 在每个节点开放高位端口，外部可经节点端口访问 |
| LoadBalancer | 对接云负载均衡器，给 Service 外部可达地址 |
| Headless | clusterIP: None，DNS 直接返回后端 Pod 地址 |
| Endpoints | Service 背后实际可转发的就绪 Pod 地址清单 |
| Ingress | 七层路由规则，按 host 与 path 把请求分到 Service |
| IngressClass | 标记规则交给哪个 Controller 处理，须与已装控制器匹配 |

合格 Service/Ingress 配置与只看对象存在的差别在 selector 闭环、端口对齐、规则归属与逐段验证：

- 合格：selector 圈到就绪 Pod，targetPort 对齐容器监听，IngressClass 与控制器一致，按链路逐段测通。
- 不合格：selector 写错 Endpoints 为空，targetPort 串错，Ingress 规则当网关，配完不验证。

**底线：Service 靠 selector 圈后端，Endpoints 为空先查标签；port/targetPort/containerPort 三段对齐；Ingress 规则要匹配已装 Controller；不通按 DNS、Endpoints、Controller 顺序逐段排除。**

## 二、动手：从 Service 到 Ingress 走通一条链路

1. 确认后端 Pod 与标签已就绪：

```bash
kubectl get pods -o wide --show-labels
# 预期：列出 Pod 与标签；记下 order-api 一组 Pod 的 app 标签值，下一步 selector 要用
```

标签对不上时 Service 永远没有后端。

2. apply 一个 ClusterIP Service，核对 Endpoints：

核心是 selector 与 Endpoints 的对应，后端就绪时 Endpoints 才有地址。

```yaml
apiVersion: v1
kind: Service
metadata:
  name: order-api
  namespace: default
spec:
  type: ClusterIP
  selector:
    app: order-api
  ports:
  - port: 80
    targetPort: 8080
```

```bash
kubectl apply -f order-api-svc.yaml
kubectl get endpoints order-api
# 预期：ENDPOINTS 列出形如 192.0.2.10:8080 的后端地址；列为空说明没匹配到就绪 Pod
```

port 是 Service 对外端口，targetPort 是容器实际监听端口；容器监听 8080，这里就必须写 8080。

3. 故意写错 selector，看 Endpoints 变空再修回来：

```bash
kubectl apply -f order-api-bad.yaml
kubectl get endpoints order-api-bad
# 预期：ENDPOINTS 列为空；selector 圈定的 Pod 不存在，Service 没有后端可转发
```

selector 改回 app: order-api 后 Endpoints 出现地址；先确认有地址再测访问。

4. apply Ingress 规则，按域名和路径分流：

外部访问通常经 Ingress 进来，规则写明域名、路径和对应后端 Service。

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: web
  namespace: default
spec:
  ingressClassName: nginx
  rules:
  - host: app.example.com
    http:
      paths:
      - path: /api
        pathType: Prefix
        backend:
          service:
            name: order-api
            port:
              number: 80
```

```bash
kubectl apply -f web-ingress.yaml
kubectl get ingress web
# 预期：HOSTS 为 app.example.com，ADDRESS 由已安装的 Controller 回填
```

ingressClassName 必须和已装 Controller 类别一致；写错规则被忽略，表现为配了 Ingress 流量却不走它。

5. 沿链路逐段验证：外部 → Ingress → Service → Pod：

```bash
kubectl run tmp --rm -it --image=busybox:1.36 --restart=Never -- nslookup order-api.default.svc.cluster.local
# 预期：解析出 order-api 的 ClusterIP；解析失败先查集群内 DNS 组件
```

直连 Service 不通，就回到 Endpoints、selector、就绪状态这一层查。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| get endpoints 清单为空 | selector 标签没匹配到任何 Pod | get pods --show-labels 对照标签，改对 selector 后再看 Endpoints |
| Service 存在但访问被拒 | targetPort 与容器监听端口不一致 | 进容器或看 Pod 定义核对监听端口，改 Service 的 targetPort |
| 直连 Service 通，走 Ingress 不通 | Ingress 规则或 Controller 没生效 | get ingress 看 ADDRESS，核对 ingressClassName 与 Controller 日志 |
| Ingress 规则完全不被处理 | ingressClassName 写错或 Controller 未安装 | 查集群已装 Controller 的类别名；没有 Controller 规则不会自己转发 |
| DNS 解析不到 Service 名 | 集群内 DNS 组件异常或命名空间写错 | 用完整名 服务名.命名空间.svc.cluster.local 再解析，查 kube-system DNS Pod |
| Pod Running 却不在 Endpoints | 就绪检查没通过，Pod 未就绪 | get pods -o wide 看 READY，describe 看就绪探针结果 |
| 同一集群内 Pod 互访被拦 | 命名空间配了 NetworkPolicy | get networkpolicy -n 命名空间，核对放行规则 |

## 四、五个坑

1. **以为 Service 会自动找到容器**
   现象：Service 在，流量却无处可去，Endpoints 为空。
   原因：Service 靠 selector 标签圈定 Pod，标签写错或 Pod 没打标签就圈不到后端。
   怎么避免：配完先 get endpoints 核对后端地址，selector 与 Pod 标签逐字对齐。

2. **把 Ingress 规则当成已经装好的网关**
   现象：只 apply 规则，外部流量根本进不来。
   原因：Ingress 对象只是配置，必须有对应 Controller 在集群里监听转发。
   怎么避免：先确认已装 Ingress Controller 及其类别名，再写规则。

3. **port、targetPort、containerPort 串不起来**
   现象：Service 存在、端口开着，后端连接却被拒绝。
   原因：三个端口各管一段，targetPort 没对齐容器实际监听端口。
   怎么避免：核对容器监听端口，让 Service targetPort 与之一致。

4. **后端没就绪就被当作可用**
   现象：流量打到没就绪的 Pod，请求失败。
   原因：Endpoints 只收录通过就绪检查的 Pod，READY 为 0/1 的不在清单里。
   怎么避免：读 READY 列与就绪探针事件；依赖检查交给 readiness，不写进 liveness。

5. **忘了 NetworkPolicy 这道闸门**
   现象：同一集群两个服务互相访问不了，却一直查 Service。
   原因：命名空间配了拒绝策略，默认全通的前提被改变。
   怎么避免：互访问题排查到最后一步查 NetworkPolicy 放行规则。

## 五、检查清单

```text
[ ] 能说出 ClusterIP、NodePort、LoadBalancer、Headless 各自的可达范围与用途
[ ] 会写完整 Service YAML，分清 port、targetPort 与容器监听端口
[ ] 会用 get endpoints 核对后端清单，知道为空表示 selector 没匹配到就绪 Pod
[ ] 能复现 selector 写错导致 Endpoints 为空，改回标签后看到地址出现
[ ] 会写 Ingress 规则，按 host 和 path 分流到不同 Service，核对 ingressClassName
[ ] 知道 Ingress 规则本身不干活，转发要靠已安装的 Ingress Controller
[ ] 能按外部 → Ingress → Service → Pod 的链路逐段验证不通点
[ ] 排查互访问题时会查 NetworkPolicy
[ ] 理解 Headless 不分配虚拟 IP、DNS 直返后端 Pod 地址的寻址方式
[ ] 在练习目录保留 Service 与 Ingress 的 YAML 副本
```
