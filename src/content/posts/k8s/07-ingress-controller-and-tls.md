---
title: Ingress 控制器与 TLS：把"域名 → 服务"这一层做扎实
description: 讲控制器选择与类绑定、主机路径与匹配类型、证书 Secret 挂载、转发到服务链路验证和不通分层排查。
date: 2022-12-08
tags: [Kubernetes,TLS,Nginx,排障]
---

### 起因：Ingress 写好了，域名访问却一直不通

域名解析、规则、Service 端点都配了，访问仍不通或证书报错，问题常出在控制器是否接管、host 与路径是否匹配、TLS Secret 是否挂对、后端是否有就绪端点。本篇聚焦基础层，把域名到服务这条链路做扎实：控制器选择、类绑定、host/path/pathType 语义、证书挂载与链路逐层验证。上千域名规模化与自动签发另篇展开。

### 控制器选择与 IngressClass

集群里 Ingress 只是规则描述，真正监听入口、转发流量的是 Ingress 控制器。常见实现有 ingress-nginx 和 Traefik，前者规则贴近 Nginx 配置，后者对云原生集成更友好。控制器部署在集群入口，负载均衡把流量送到控制器实例。多个控制器并存时，用 IngressClass 区分哪个控制器接管哪条 Ingress，Ingress 上通过 `ingressClassName` 指向对应类。

```yaml
# Ingress 绑定控制器类（示例）
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: web
spec:
  ingressClassName: nginx
  rules:
    - host: example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: web-svc
                port:
                  number: 80
```

控制器没装好或类名对不上，规则写了也不会被接管。确认控制器 Pod 就绪、Service 正常，并核对 Ingress 上的类名与集群里已注册的 IngressClass 一致。一个集群跑多套控制器时，靠类名分流，避免两套都抢同一批规则。控制器自身的副本数和负载均衡地址属于入口层部署，后续扩容高可用另篇讨论。

选择控制器时主要看团队熟悉度和已有配置：ingress-nginx 基于成熟的 Nginx 规则体系，注解丰富，迁移和排障资料多；Traefik 配置声明式、和容器标签集成方便。两者都能完成基础域名转发，不必为了基础场景强行选型。控制器本身也是集群内一个普通工作负载，其 Pod 健康、日志和事件同样用 kubectl 常规手段查看；入口对外地址由上游负载均衡或节点端口提供，先把控制器这个组件跑起来再谈规则。

### host、path 与 pathType 语义

一条 rule 由 host 和 http 路径组成。host 匹配请求的 Host 头；不写 host 则匹配所有域名。path 是 host 下的路径前缀或精确匹配，`pathType` 决定匹配方式：`Prefix` 按路径前缀匹配，`Exact` 只匹配完整路径，`ImplementationSpecific` 由控制器解释。多条路径按长度和优先级排序，最具体的先命中。

| 元素 | 匹配对象 | 常见注意点 |
| --- | --- | --- |
| host | 请求 Host 头 | 域名与证书、DNS 要一致 |
| path Prefix | 路径前缀 | 注意尾部斜杠与子路径 |
| path Exact | 完整路径 | 不匹配子路径 |
| 多路径 | 更具体者优先 | 规则顺序与长度 |

路径匹配容易踩斜杠和前缀的坑：`/app` 与 `/app/` 行为在不同控制器上可能有差异，后端服务的路由也要对应。host 大小写和端口一般由入口归一化，证书签发的域名要和 host 一致。排障时先确认请求 Host 头和路径落到了哪条 rule，而不是先怀疑后端。定义规则时把通配域名和精确域名分开，避免宽泛前缀抢掉其他服务的路径。

### TLS Secret 挂载与证书链

HTTPS 通过 Ingress 的 `tls` 段挂载包含证书和私钥的 Secret，控制器用它在入口终结 TLS。Secret 里 `tls.crt` 放证书链、`tls.key` 放私钥，键名固定。可以为每个 host 指定证书，也可配一个默认证书兜底未匹配域名。证书链要完整：叶子证书加上中间证书，缺中间证书时部分客户端报不受信任。

```yaml
# TLS 挂载（示例）
spec:
  tls:
    - hosts:
        - example.com
      secretName: example-com-tls
  rules:
    - host: example.com
```

核对 Secret 是否存在、键名是否正确、证书是否过期、域名是否覆盖。入口终结 TLS 后，到集群内部的流量是否再加密取决于后端配置，基础层先保证入口握手成功。证书链顺序错或只挂叶子证书，浏览器和部分命令行客户端表现不同，要按完整链校验。默认证书只作兜底，正式域名应挂对应证书。Secret 更新后控制器通常自动重载，必要时核对实际加载的证书指纹。

排证书问题时先用命令行看握手返回的证书链和有效期，能区分是证书缺失、域名不匹配还是链不完整。多域名共用一张证书时，核对证书的主题备用名称是否覆盖所有 host，避免其中一个域名报不受信任。Secret 名称写错或命名空间不对，控制器取不到证书会回落到默认证书或握手失败。证书到期前预留更换时间，更新后重新验证握手和浏览器提示，确认新链已被控制器加载。

### 转发到 Service 的链路验证

匹配到 rule 后，控制器把流量转给 backend Service，Service 再按 selector 落到就绪端点。验证逐层推进：先看 Service 是否有 endpoints，再从控制器或集群内 curl 带 Host 头访问，最后从外部域名访问。任一层不通都能定位到具体环节。

```bash
# 查看 Service 端点（示例）
kubectl get endpoints web-svc
# 集群内带 Host 头验证转发（示例）
curl -H "Host: example.com" http://<控制器地址>/
# 核对 Ingress 事件与后端地址（示例）
kubectl describe ingress web
```

Service 没有端点通常是后端 Pod 没就绪或 selector 标签不匹配；有端点却不通，再查后端端口、容器监听地址和健康检查。`curl -H Host` 模拟入口转发，能在不依赖 DNS 的情况下验证规则和 Service。Ingress 事件和控制器日志能看到路由是否生成、后端是否选中。外部访问还要过 DNS 和上游负载均衡，这些不在集群内部，但链路排查时要一起纳入。

### 常见不通的分层排查

按从外到内的顺序排：DNS 是否解析到入口、上游 LB 是否转发到控制器、控制器是否收到请求、rule 是否匹配 host 和 path、Service 是否有就绪端点、后端 Pod 是否响应。证书问题单独看：握手失败、域名不匹配、链不完整、Secret 缺失。每一层用对应命令确认，不要跳层猜。

```text
# 分层排查顺序（示例）
# 1. DNS 解析到哪个入口地址
# 2. 上游 LB 后端是否为控制器实例
# 3. 控制器日志收到请求与命中的 rule
# 4. Service endpoints 与 Pod 就绪状态
# 5. 后端容器端口与日志响应
```

502 多为后端无端点或连不上后端，503 多为服务不可用或被限流，504 多为后端处理超时，三者指向不同环节，不要混为一谈。改完规则后回述链路，确认请求确实走到预期后端。排查记录保留每一层的现象和结论，便于后续同类问题复用。基础层稳定后，再谈多域名、自动签发和高级路由等扩展能力。

### 本章要点

- Ingress 是规则，控制器才是入口转发组件，多控制器靠 IngressClass 和 `ingressClassName` 分流
- host 匹配 Host 头，pathType 区分前缀、精确与控制器解释，多路径取更具体匹配
- TLS 段挂证书链与私钥 Secret，链要完整覆盖域名，默认证书仅兜底未匹配域名
- 转发链路按 endpoints、集群内 curl 带 Host、外部域名三层验证逐层定位
- 不通按 DNS、LB、控制器、rule、Service、后端分层排查，证书问题单独核对链与域名
- 502/503/504 分别指向后端连不上、不可用、处理超时，基础层稳后再扩展规模化能力
