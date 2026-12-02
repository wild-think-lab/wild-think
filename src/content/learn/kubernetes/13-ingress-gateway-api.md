---
title: 第 13 章 · Ingress 与 Gateway API 实战
module: 熟练篇
summary: 掌握多域名路径、TLS 与注解调优，看懂网关三层模型及 404、502 排查指向。
minutes: 50
---

## 一、先弄懂它是什么

把集群入口想成写字楼的传达室：外来访客先到大门，传达室按登记的公司名（域名）和要找的部门（路径），领到对应办公室（Service）。域名有几家、路径怎么分、访客凭证要不要查，都是墙上贴的规则；真正开门接待的是传达室里坐着的人（控制器）。

一句话定义：Ingress 是七层 HTTP(S) 路由规则对象，按 host 与 path 把外部流量转到集群内 Service；Gateway API 是新一代入口标准，把"用哪类控制器、建哪个入口、配哪条路由"拆成三层对象。边界：入口只管 HTTP(S) 的转发规则，TCP/UDP 要另外暴露；服务发现是 Service 与 DNS 的事，业务鉴权和内容识别不在规则对象本身。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| Ingress | 七层路由规则，按 host、path 把请求分到不同 Service |
| IngressClass | 标记这份规则交给哪个控制器处理，必须与已装控制器类别一致 |
| host / path / pathType | 路由匹配条件；Exact 全字匹配，Prefix 按前缀匹配 |
| TLS Secret | 存放证书与私钥的 Secret，必须与 Ingress 在同一命名空间 |
| annotations | 控制器私有扩展，做重写、超时、请求体大小等调优，换控制器可能失效 |
| GatewayClass | Gateway API 的控制器类型，对应 IngressClass 的角色 |
| Gateway | Gateway API 里具体的入口实例，监听端口与 TLS 在这里声明 |
| HTTPRoute | Gateway API 的路由规则段，写 host、path、header 匹配与后端权重 |
| 404 | 请求到了入口但没匹配到规则，或后端自身返回找不到资源 |
| 502 | 规则命中了，但入口连不上后端，后端没有可用实例或端口不通 |

## 二、动手：配好多域名路由、TLS 与 Gateway API 规则

**Step 1｜确认控制器、IngressClass 与后端清单就绪**

为什么：规则写得再对，没有控制器认领、后端没有就绪 Pod，外部流量都进不来；先把前提查清楚再写规则。

```bash
kubectl get ingressclass
# 预期：列出集群里已装控制器提供的类别名，记下要写进 ingressClassName 的取值
kubectl get svc,endpoints -n default
# 预期：后端 Service 的 ENDPOINTS 列有地址；列为空说明 selector 没匹配到就绪 Pod，先回去修 Service
```

偏差排查：`get ingressclass` 为空说明入口控制器还没装；ENDPOINTS 为空时先核对 Pod 标签与就绪状态，规则层再怎么改都不会有后端。

**Step 2｜写多 host/path 的 Ingress，带 TLS 与常用注解**

为什么：一个入口服务多个站点时，规则里按 host 和 path 分流；重写、超时、请求体大小这类调优靠控制器注解落地。

```yaml
# web-ingress.yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: web
  namespace: default
  annotations:
    nginx.ingress.kubernetes.io/rewrite-target: /
    nginx.ingress.kubernetes.io/proxy-read-timeout: "30"
    nginx.ingress.kubernetes.io/proxy-body-size: "10m"
spec:
  ingressClassName: nginx
  tls:
  - hosts: [app.example.com, admin.example.com]
    secretName: app-tls
  rules:
  - host: app.example.com
    http:
      paths:
      - path: /api
        pathType: Prefix
        backend: { service: { name: order-api, port: { number: 80 } } }
      - path: /
        pathType: Prefix
        backend: { service: { name: web-front, port: { number: 80 } } }
  - host: admin.example.com
    http: { paths: [{ path: /, pathType: Prefix, backend: { service: { name: admin-svc, port: { number: 80 } } } }] }
```

```bash
kubectl create secret tls app-tls --cert=tls.crt --key=tls.key -n default
kubectl apply -f web-ingress.yaml
kubectl get ingress web
# 预期：HOSTS 列出 app.example.com、admin.example.com，ADDRESS 由控制器回填；secret 必须与规则同命名空间
```

偏差排查：HTTPS 握手失败先核对 TLS Secret 是否在同一命名空间、证书是否覆盖该域名；注解不生效先确认控制器类别，注解是各家私有扩展，换控制器后取值可能整体作废。

**Step 3｜用 Gateway API 写一条带权重的 HTTPRoute**

为什么：Gateway API 分三层：GatewayClass 选定控制器类型，Gateway 建具体入口实例并监听端口，HTTPRoute 写路由规则；按 header 或权重灰度切流时，Ingress 只能靠脆注解，Gateway API 把权重、匹配条件写成标准字段，多团队分工也更清楚。

```yaml
# gateway-main.yaml
apiVersion: gateway.networking.k8s.io/v1
kind: GatewayClass
metadata: { name: main-gateway-class }
spec: { controllerName: example.com/gateway-controller }
---
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata: { name: main-gateway, namespace: default }
spec:
  gatewayClassName: main-gateway-class
  listeners: [{ name: http, protocol: HTTP, port: 80 }]
```

```yaml
# httproute-app.yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata: { name: app, namespace: default }
spec:
  parentRefs: [{ name: main-gateway }]
  hostnames: ["app.example.com"]
  rules:
  - matches: [{ path: { type: PathPrefix, value: / } }]
    backendRefs:
    - { name: app-v1, port: 80, weight: 90 }
    - { name: app-v2, port: 80, weight: 10 }
```

```bash
kubectl apply -f gateway-main.yaml
kubectl apply -f httproute-app.yaml
kubectl get gateway main-gateway
kubectl get httproute app
# 预期：Gateway 分配到入口地址，HTTPRoute 绑定到 main-gateway，后端两个 Service 按 90 比 10 分流
```

偏差排查：Gateway API 需要集群先装对应控制器与 CRD；`parentRefs` 指向的 Gateway 不存在或命名空间不通，路由不会挂上。只要域名加路径、没有权重灰度需求，普通 Ingress 就够用，不必为新对象而新对象。

**Step 4｜区分 404 与 502，沿链路定位断在哪一段**

为什么：入口不通时两种报错指向完全不同的层级，先分清再动手，避免在控制器和后端之间来回重试。

```bash
kubectl describe ingress web
# 预期：Rules 段列出 host、path 与后端；看 Events 是否有后端找不到的提示
kubectl get endpoints order-api
# 预期：有就绪 Pod 地址；为空时入口命中规则也转发不出去
kubectl logs -n ingress-nginx deploy/ingress-nginx-controller --tail=50
# 预期：控制器日志记录每个请求命中的规则与后端；404 多为规则未命中，502 多为后端连不通
```

偏差排查：返回 404 先确认请求的 Host 与路径是否落在某条规则里，再区分是控制器没匹配还是后端自己返回 404；返回 502/503 则查 Service 端口、Endpoints 与后端 Pod 就绪状态。直连 Service 不通，问题不在入口。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 浏览器返回 404，页面找不到 | host 或 path 没匹配到任何规则，pathType 写错 | `kubectl describe ingress web` 看 Rules 段；核对请求路径与 Prefix、Exact 取值 |
| 返回 502 Bad Gateway 或 503 | 规则命中但后端无就绪 Pod，或 Service 端口写错 | `kubectl get endpoints <服务>` 看清单；核对 Service port 与容器监听端口 |
| Ingress 存在但 ADDRESS 一直为空 | 没有控制器认领，ingressClassName 写错 | `kubectl get ingressclass` 列出真实类别名；查控制器 Pod 是否在跑 |
| HTTPS 握手就失败，打不开页面 | TLS Secret 缺失、证书不覆盖域名或命名空间不对 | `kubectl describe ingress web` 看证书事件；`kubectl get secret app-tls -n default` |
| 重写、超时、大小限制不生效 | 控制器换了，私有注解不被识别 | 对照当前控制器文档核对注解前缀；注解不可移植，不能跨控制器照搬 |
| 请求体被拒，日志报 413 | 没配请求体大小限制或默认值太小 | 核对 body 大小注解与后端接收上限；放宽后重新 apply |
| 直连 Service 通，走入口不通 | 规则、控制器或命名空间路由有问题 | 先直连 Service 排除后端；再看控制器日志命中了哪条规则 |

## 四、五个坑

1. **把 Ingress 对象当成已经装好的网关**：Ingress 只是一份路由声明，真正监听 80/443 并转发的是控制器 Pod。集群里只 apply 规则、不装对应控制器，ADDRESS 永远为空，外部流量根本进不来。
2. **路径匹配类型用错导致 404**：`Exact` 要求路径逐字相等，`Prefix` 按前缀匹配；业务请求 `/api/users` 而规则写成 `Exact: /api`，控制器匹配不上直接返回 404。写接口前缀路由时一般用 `Prefix`，并核对末尾斜杠。
3. **TLS Secret 放到了别的命名空间**：证书与私钥必须和 Ingress 在同一命名空间，跨命名空间引用会静默拿不到证书，表现为 HTTPS 握手失败或浏览器告警。上线前在规则所在命名空间 `get secret` 确认存在。
4. **把私有注解当成标准配置到处搬**：重写、超时、限流、灰度这些调优大多写在 annotations 里，前缀和取值由各控制器私有定义；从一个控制器迁到另一个后注解整体失效，现象是路由行为不符合预期。可移植的标准能力才写进 Gateway API 规则。
5. **404 和 502 混在一起排障**：404 偏向规则层，Host、路径没命中；502 偏向后端层，规则命中了却连不上实例。先按报错定位层级，直连 Service 验证后端，不要一上来就反复改 Ingress YAML。

## 五、检查清单

```text
[ ] 会列出集群已装的 IngressClass，知道 ingressClassName 必须与之匹配
[ ] 会写多 host、多 path 的 Ingress 规则，分清 Prefix 与 Exact
[ ] 会创建同命名空间的 TLS Secret，并核对证书覆盖域名
[ ] 认识 rewrite、超时、body 大小三类常用注解，知道其私有性与不可移植性
[ ] 能说清 GatewayClass、Gateway、HTTPRoute 三层各自负责什么
[ ] 会写带权重的 HTTPRoute，理解权重灰度不靠副本比例
[ ] 能区分 404 偏向规则未命中、502 偏向后端不可达，并按链路逐段验证
[ ] 练习目录里保留 Ingress 与 HTTPRoute 的 YAML 副本，敢改坏一次再对照报错修回
```
