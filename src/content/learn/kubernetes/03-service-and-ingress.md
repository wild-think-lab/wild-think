---
title: 第 3 章 · Service、Ingress 与集群内外的流量
module: 入门篇
summary: 分清服务四种类型，理解选择器与后端地址清单的对应，看懂入口按域名路径路由的链路。
minutes: 35
---

## 一、先弄懂它是什么

把集群网络想成一家公司的总机和前台：Service 是总机号码，对外不变，拨进来由总机转给当前在岗的员工；员工（Pod）会轮岗、工号变来变去，总机号码不动。Ingress 是前台接待，按来访登记的公司名（域名）和办事栏目（路径），把人领到对应的部门。

一句话定义：Service 给一组 Pod 一个稳定的虚拟地址并做四层负载均衡；Ingress 在七层按域名和路径把外部流量转到 Service。边界：Ingress 本身只是一份路由规则，真正监听和转发要靠已经装好的 Ingress Controller；Service 不做七层内容识别。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| Service | 为一组 Pod 提供稳定虚拟 IP、DNS 名和负载均衡的对象 |
| ClusterIP | 默认类型，虚拟地址只在集群内部可达，服务之间互调用它 |
| NodePort | 在每个节点上开放一个高位端口，集群外部可经节点端口访问 |
| LoadBalancer | 对接云厂商负载均衡器，给 Service 一个外部可达地址 |
| ExternalName | 把集群内名称 CNAME 到集群外的已有域名，不做代理转发 |
| selector | 按标签挑出属于本 Service 的 Pod；挑错就没有后端可转发 |
| Endpoints | Service 背后实际可转发的 Pod 地址清单，由 selector 匹配就绪 Pod 生成 |
| Ingress | 七层路由规则对象，按 host 与 path 把请求分到不同 Service |
| IngressClass | 标记规则交给哪个 Controller 处理的类别名，必须与已装控制器匹配 |
| Ingress Controller | 真正监听入口、读取规则并转发流量的程序，规则本身不干活 |

## 二、动手：从 Service 到 Ingress 走通一条链路

**Step 1｜确认后端 Pod 与标签已就绪**

为什么：Service 靠标签找后端；先确认 Pod 在跑、标签是什么，再配 Service。

```bash
kubectl get pods -o wide --show-labels
# 预期：列出 Pod 与标签；记下 order-api 一组 Pod 的 app 标签值，下一步 selector 要用
# 看不到后端 Pod 先回到第 2 章把 Deployment 跑起来；标签对不上时 Service 永远没有后端
```

**Step 2｜apply 一个 ClusterIP Service，核对 Endpoints**

为什么：Service 的核心是 selector 与 Endpoints 的对应；后端就绪时 Endpoints 才有地址。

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
# 预期：service/order-api created
kubectl get svc order-api
# 预期：看到 CLUSTER-IP 与端口 80
kubectl get endpoints order-api
# 预期：ENDPOINTS 列出形如 192.0.2.10:8080 的后端地址；列为空说明没匹配到就绪 Pod
# port 是 Service 对外端口，targetPort 是容器实际监听端口；容器监听 8080，这里就必须写 8080
```

**Step 3｜故意写错 selector，看 Endpoints 变空再修回来**

为什么：selector 写错是最常见的"Service 不通"根因；先亲眼看到清单为空的样子，排障时才认得出来。下面这份把标签改成不存在的 `order-front`，可直接 apply 观察现象：

```yaml
apiVersion: v1
kind: Service
metadata:
  name: order-api-bad
  namespace: default
spec:
  type: ClusterIP
  selector:
    app: order-front
  ports:
  - port: 80
    targetPort: 8080
```

```bash
kubectl apply -f order-api-bad.yaml
kubectl get endpoints order-api-bad
# 预期：ENDPOINTS 列为空；selector 圈定的 Pod 不存在，Service 没有后端可转发
kubectl describe svc order-api-bad | tail -5
# 预期：摘要提示没有匹配到后端；把 selector 改回 app: order-api 后 Endpoints 出现地址
kubectl delete svc order-api-bad
# 预期：坏对象删除；修好后先确认 Endpoints 有地址再测访问，别只看 Service 存在就认为能通
```

**Step 4｜apply Ingress 规则，按域名和路径分流**

为什么：外部访问通常经 Ingress 进来；规则里要写明域名、路径和对应的后端 Service。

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
      - path: /
        pathType: Prefix
        backend:
          service:
            name: web-front
            port:
              number: 80
```

```bash
kubectl apply -f web-ingress.yaml
# 预期：ingress.networking.k8s.io/web created
kubectl get ingress web
# 预期：看到 HOSTS 为 app.example.com，ADDRESS 由已安装的 Controller 回填
# ingressClassName 必须和已装 Controller 类别一致；写错规则会被忽略，表现为配了 Ingress 流量却不走它
```

**Step 5｜沿链路逐段验证：外部 → Ingress → Service → Pod**

为什么：不通时按链路从外往内逐段排除，先定位断在哪一层，而不是整体重试。

```bash
kubectl run tmp --rm -it --image=busybox:1.36 --restart=Never -- nslookup order-api.default.svc.cluster.local
# 预期：解析出 order-api 的 ClusterIP；解析失败先查集群内 DNS 组件
kubectl run tmp --rm -it --image=registry.example.com/tools:debug --restart=Never -- curl -sv http://order-api.default:80/healthz
# 预期：直连 Service 有响应；直连通、走 Ingress 不通，问题在 Controller 或规则
```

完整链路：外部请求先到 Ingress Controller，按 host/path 选到 Service，再由节点上的 kube-proxy（网络代理）转发到 Endpoints 里的某个就绪 Pod。直连 Service 也不通，就回到 Endpoints、selector、就绪状态这一层查。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `get endpoints` 清单为空 | selector 标签没匹配到任何 Pod | `get pods --show-labels` 对照标签；改对 selector 后再看 Endpoints |
| Service 存在但访问被拒 | targetPort 与容器监听端口不一致 | 进容器或看 Pod 定义核对监听端口；改 Service 的 targetPort |
| 直连 Service 通，走 Ingress 不通 | Ingress 规则或 Controller 没生效 | `get ingress` 看 ADDRESS；核对 ingressClassName 与 Controller 日志 |
| Ingress 规则完全不被处理 | ingressClassName 写错或 Controller 未安装 | 查集群已装 Controller 的类别名；没有 Controller 时规则不会自己转发 |
| DNS 解析不到 Service 名 | 集群内 DNS 组件异常或命名空间写错 | 用完整名 `服务名.命名空间.svc.cluster.local` 再解析；查 kube-system 里的 DNS Pod |
| Pod Running 却不在 Endpoints | 就绪检查没通过，Pod 未就绪 | `get pods -o wide` 看 READY；describe 看就绪探针结果 |
| 同一集群内 Pod 互访被拦 | 命名空间配了 NetworkPolicy | `kubectl get networkpolicy -n 命名空间`，核对放行规则 |

## 四、五个坑

1. **以为 Service 会自动找到容器**：Service 不靠端口号猜后端，而是靠 selector 标签圈定 Pod；标签写错或 Pod 没打标签，Endpoints 就是空的，流量无处可去。
2. **把 Ingress 规则当成已经装好的网关**：Ingress 对象只是一份配置，必须有对应的 Ingress Controller 在集群里监听转发。自建集群只 apply 规则、不装 Controller，外部流量根本进不来。
3. **`port`、`targetPort`、`containerPort` 串不起来**：三个端口各管一段，Service 转发目标是容器实际监听端口；写错 targetPort 时 Service 存在、端口也开着，后端连接却被拒绝。
4. **后端没就绪就被当作可用**：Endpoints 只收录通过就绪检查的 Pod；READY 为 0/1 的 Pod 不在清单里。反过来，别把依赖检查写进存活探针，依赖抖动会引发不必要的重启。
5. **忘了 NetworkPolicy 这道闸门**：默认集群内全通，但某命名空间一旦配了拒绝策略，就会出现"同一集群里两个服务互相访问不了"。排查互访问题时，最后一步要查 NetworkPolicy，而不是只盯 Service。

## 五、检查清单

```text
[ ] 能说出 ClusterIP、NodePort、LoadBalancer、ExternalName 四种类型各自的可达范围
[ ] 会写一个完整 Service YAML，分清 port、targetPort 与容器监听端口
[ ] 会用 get endpoints 核对后端清单，知道清单为空表示 selector 没匹配到就绪 Pod
[ ] 能复现 selector 写错导致 Endpoints 为空的现象，并改回标签后看到地址出现
[ ] 会写 Ingress 规则，按 host 和 path 分流到不同 Service，核对 ingressClassName
[ ] 知道 Ingress 规则本身不干活，转发要靠已安装的 Ingress Controller
[ ] 能按外部 → Ingress → Service → Pod 的链路逐段验证不通点
[ ] 排查互访问题时会查 NetworkPolicy，并在练习目录保留 Service 与 Ingress 的 YAML 副本
```
