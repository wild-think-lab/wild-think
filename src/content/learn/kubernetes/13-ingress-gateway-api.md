---
title: 第 13 章 · Ingress 与 Gateway API 实战（手把手）
module: 熟练篇
summary: 从"Service 只能内网访问，怎么让外部进来"讲起，装 ingress-nginx、配多域名与路径、上 TLS、调超时与大文件，再对比 Gateway API 的三层模型与 404/502 排查顺序。
minutes: 110
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| 集群 | 已有 kubeadm 或 kind 集群 | 第 11 章的成果 |
| kubectl | 能 `get nodes` 且 Ready | `kubectl get nodes` |
| 镜像 | 能拉到 `ingress-nginx` | 拉不动先配代理或私有仓库 |
| 域名 | 本地 hosts 可改 | 用 `demo.local`、`api.demo.local` |
| 端口 | 节点 80/443 空闲 | 别被宿主 nginx 占用 |

```bash
kubectl get nodes
# 预期：至少 1 个节点 Ready
kubectl create namespace demo 2>/dev/null || true
```

**节点上没有 80 端口**：`kind` 集群需在创建时加 `extraPortMappings`；kubeadm 集群直接看节点 `ss -lntp | grep :80` 是否被占用。

## 一、先弄懂：三层访问模型

```
外部用户
   │  DNS: demo.local → 节点 IP
   ▼
Ingress Controller（一个跑在集群里的 nginx Pod，用 NodePort/LoadBalancer 暴露）
   │  按 Host + Path 路由
   ▼
Service（ClusterIP，给一组 Pod 做负载均衡）
   │
   ▼
Pod
```

三层的分工：

| 层 | 解决什么 | 出问题看谁 |
| --- | --- | --- |
| Ingress | 域名/路径路由、TLS 终止 | `kubectl describe ingress`、controller 日志 |
| Service | Pod 发现与四层负载 | `kubectl get endpoints` |
| Pod | 真正处理请求 | `kubectl logs`、`kubectl exec curl` |

**Ingress 只是一个 YAML 规则，自己不干活**——必须有 Controller 在跑。这是新手最常见的误解：写了 Ingress 没装 Controller，访问当然 404。

### Ingress 与 Gateway API 的关系

Ingress 是 2015 年的老 API，注解（annotation）塞满了各家实现自己的私货。Gateway API 是新一代：

```
GatewayClass（谁提供实现）→ Gateway（监听什么端口/域名）→ HTTPRoute（怎么转发）
```

| 对比 | Ingress | Gateway API |
| --- | --- | --- |
| 角色分离 | 无，一个对象搞定 | 基础设施方管 Gateway，业务方管 Route |
| 协议 | HTTP/HTTPS | HTTP、TCP、gRPC、TLS |
| 扩展 | 靠 annotation | 靠 CRD 字段，规范化 |
| 现状 | 仍广泛使用 | 新项目推荐，生态在迁移 |

**本章顺序**：先把 Ingress 走通（90% 场景够用），再看 Gateway API 的结构差异。

## 二、动手 A：装 ingress-nginx 并跑通第一个域名

### 第 1 步：装 controller

```bash
kubectl apply -f https://raw.githubusercontent.com/kubernetes/ingress-nginx/controller-v1.11.2/deploy/static/provider/baremetal/deploy.yaml
# 预期：namespace/ingress-nginx created、deployment、service 等一堆 created
```

```bash
kubectl -n ingress-nginx get pods
# 预期：ingress-nginx-controller-xxxx 1/1 Running
```

**Pod 卡在 `ImagePullBackOff`**：镜像 `registry.k8s.io/ingress-nginx/controller` 拉不到。处置：给节点配镜像加速，或把镜像先 `docker pull` + `kind load`/推到私有仓库后改 yaml 里的 image。

### 第 2 步：看它用什么方式暴露

```bash
kubectl -n ingress-nginx get svc
# 预期：ingress-nginx-controller 类型 NodePort（baremetal 版）或 LoadBalancer（云上 pending）
```

```bash
kubectl -n ingress-nginx get svc ingress-nginx-controller -o jsonpath='{.spec.ports[*].nodePort}'
# 预期：类似 30080 30443
```

记住这两个端口：**80 映射到 30080，443 映射到 30443**（具体值以你的输出为准）。

### 第 3 步：部署一个后端应用

```bash
kubectl -n demo create deployment web --image=nginx:1.27-alpine
kubectl -n demo expose deployment web --port=80 --target-port=80
kubectl -n demo get endpoints web
# 预期：ENDPOINTS 里有 Pod IP:80，不是 <none>
```

**`<none>`**：selector 和 Pod 标签对不上，或 Pod 没 Ready。

### 第 4 步：写 Ingress

```bash
cat > demo-ingress.yaml <<'EOF'
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: demo
  namespace: demo
spec:
  ingressClassName: nginx
  rules:
    - host: demo.local
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: web
                port:
                  number: 80
EOF

kubectl apply -f demo-ingress.yaml
# 预期：ingress.networking.k8s.io/demo created

kubectl -n demo get ingress
# 预期：ADDRESS 列有节点 IP（可能要等十几秒）
```

### 第 5 步：本机验证

```bash
# Linux/macOS
echo "$(kubectl get node -o jsonpath='{.items[0].status.addresses[0].address}') demo.local" | sudo tee -a /etc/hosts
# Windows 改 C:\Windows\System32\drivers\etc\hosts

curl -sS -H "Host: demo.local" http://<节点IP>:30080/ | head -5
# 预期：<h1>Welcome to nginx!</h1>
```

**404 而不是 welcome 页**：Host 头不匹配（规则写 `demo.local`，你请求了 IP）；**503**：endpoints 是空的。

## 三、动手 B：多域名、多路径、TLS

### 第 1 步：再加一个后端

```bash
kubectl -n demo create deployment api --image=hashicorp/http-echo:1.0 -- -text="api ok"
kubectl -n demo expose deployment api --port=5678 --target-port=5678
kubectl -n demo get endpoints api
# 预期：有 IP:5678
```

### 第 2 步：一个 Ingress 管两个域名

```bash
cat > multi-ingress.yaml <<'EOF'
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: multi
  namespace: demo
spec:
  ingressClassName: nginx
  rules:
    - host: demo.local
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service: {name: web, port: {number: 80}}
          - path: /api
            pathType: Prefix
            backend:
              service: {name: api, port: {number: 5678}}
    - host: api.demo.local
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service: {name: api, port: {number: 5678}}
EOF

kubectl apply -f multi-ingress.yaml
# 预期：ingress.networking.k8s.io/multi created
```

```bash
curl -sS -H "Host: demo.local" http://<节点IP>:30080/api
# 预期：api ok

curl -sS -H "Host: api.demo.local" http://<节点IP>:30080/
# 预期：api ok
```

**`/api` 转发后路径是否带前缀**：`pathType: Prefix` 会原样转发 `/api`，后端若没这个路由就 404，需要用 rewrite 注解。

### 第 3 步：自签证书上 HTTPS

```bash
openssl req -x509 -nodes -days 365 -newkey rsa:2048 \
  -keyout demo.key -out demo.crt \
  -subj "/CN=demo.local" \
  -addext "subjectAltName=DNS:demo.local,DNS:api.demo.local"
# 预期：生成 demo.key / demo.crt
```

```bash
kubectl -n demo create secret tls demo-tls --cert=demo.crt --key=demo.key
# 预期：secret/demo-tls created
```

```bash
cat > tls-ingress.yaml <<'EOF'
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: demo-tls
  namespace: demo
spec:
  ingressClassName: nginx
  tls:
    - hosts: [demo.local]
      secretName: demo-tls
  rules:
    - host: demo.local
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service: {name: web, port: {number: 80}}
EOF

kubectl apply -f tls-ingress.yaml
```

```bash
curl -skS --resolve demo.local:30443:<节点IP> https://demo.local:30443/ | head -3
# 预期：welcome 页（-k 跳过自签校验）

curl -sSI --resolve demo.local:30443:<节点IP> https://demo.local:30443/ | grep -i strict
# 预期：strict-transport-security 存在
```

### 第 4 步：用注解调参（真实运维最常用的四个）

```bash
cat > tuned-ingress.yaml <<'EOF'
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: tuned
  namespace: demo
  annotations:
    nginx.ingress.kubernetes.io/proxy-body-size: "50m"
    nginx.ingress.kubernetes.io/proxy-connect-timeout: "10"
    nginx.ingress.kubernetes.io/proxy-read-timeout: "120"
    nginx.ingress.kubernetes.io/ssl-redirect: "true"
spec:
  ingressClassName: nginx
  tls:
    - hosts: [demo.local]
      secretName: demo-tls
  rules:
    - host: demo.local
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service: {name: web, port: {number: 80}}
EOF

kubectl apply -f tuned-ingress.yaml
```

| 注解 | 默认 | 什么时候改 |
| --- | --- | --- |
| `proxy-body-size` | 1m | 上传接口报 413 |
| `proxy-read-timeout` | 60s | 导出/流式接口报 504 |
| `ssl-redirect` | true | 想允许 http 调试时设 false |
| `proxy-buffer-size` | 4k–8k | 大响应头报 502 |

**`413 Request Entity Too Large`** 就是 `proxy-body-size` 太小；**`504 Gateway Time-out`** 先看后端是否真慢，再看 `proxy-read-timeout`。

## 四、动手 C：Gateway API 结构对照

### 第 1 步：装 CRD 与 controller

```bash
kubectl apply -f https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.1.0/standard-install.yaml
# 预期：customresourcedefinition ... created

kubectl get crd | grep gateway
# 预期：gatewayclasses、gateways、httproutes
```

**只装 CRD 没有 controller 不生效**，要用 nginx-gateway-fabric 或 envoy-gateway 才能真正转发。本节只做结构认知，不强制装数据面。

### 第 2 步：三段式 YAML

```bash
cat > gateway-demo.yaml <<'EOF'
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: demo-gw
  namespace: demo
spec:
  gatewayClassName: nginx
  listeners:
    - name: http
      protocol: HTTP
      port: 80
      hostname: demo.local
---
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: demo-route
  namespace: demo
spec:
  parentRefs:
    - name: demo-gw
  hostnames: [demo.local]
  rules:
    - matches:
        - path: {type: PathPrefix, value: /}
      backendRefs:
        - name: web
          port: 80
EOF

kubectl apply -f gateway-demo.yaml
# 预期：gateway 与 httproute created（若无 controller，状态会是 NotAccepted，属正常）
```

**结构差异记住一句**：Ingress 一个对象写完全部；Gateway API 里 **Gateway 归基础设施方**（端口/证书/域名），**HTTPRoute 归业务方**（路径/后端），职责分开。

### 第 3 步：404/502 的排查顺序

```bash
# 1. Ingress 规则命中了吗
kubectl -n demo describe ingress demo | sed -n '/Rules:/,/Events:/p'

# 2. Controller 收到请求了吗
kubectl -n ingress-nginx logs deploy/ingress-nginx-controller --tail=50 | grep -i "demo.local"

# 3. Service 有后端吗
kubectl -n demo get endpoints web

# 4. 后端 Pod 自己能响应吗
kubectl -n demo run tmp --rm -it --image=curlimages/curl --restart=Never -- \
  curl -sS http://web.demo.svc.cluster.local/
```

四步走完，问题一定定位在某一层：

| 现象 | 指向 | 处置 |
| --- | --- | --- |
| 404 + controller 日志无记录 | Ingress 规则/Host 不匹配 | 对齐 `host` 与请求头 |
| 404 + 日志有 `[demo]` 无匹配 location | path 写错或 pathType 不符 | 改 `Prefix`/`Exact` |
| 503 + endpoints 为空 | Service selector 不匹配 | 对齐标签 |
| 502 | 后端端口错 / 上游提前断连 | 核对 `targetPort`、看后端日志 |
| 504 | 后端处理超时 | 查后端耗时，调 `proxy-read-timeout` |
| 413 | 请求体超限 | 调 `proxy-body-size` |
| 证书告警 | Secret 与 hosts 不匹配 | 重签证书，SAN 含域名 |

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `ingressClassName` 无效 | 没装 controller 或类名不对 | `kubectl get ingressclass` |
| ADDRESS 一直空 | controller 未就绪 | `kubectl -n ingress-nginx get pods` |
| 改 yaml 不生效 | 有多个 Ingress 抢同一 host | `get ingress -A` 全看 |
| 上传大文件 413 | `proxy-body-size` 默认 1m | 加注解 |
| 重定向死循环 | `ssl-redirect` + 后端也重定向 | 只在一层做跳转 |
| 跨域失败 | 没配 CORS 注解 | `enable-cors` 系列注解 |
| Gateway 状态 NotAccepted | 没装数据面 controller | 看 `kubectl describe gateway` |
| HTTPS 握手失败 | Secret 缺 key 或域名不含 SAN | `openssl x509 -text` 检查 |

## 六、五个坑

1. **只写 Ingress 不装 Controller**
   现象：apply 成功，访问一直 404/超时。
   原因：Ingress 只是规则，没有执行者。
   怎么避免：先 `kubectl get pods -n ingress-nginx` 确认 controller Running。

2. **`/api` 前缀没 rewrite**
   现象：后端报 404，日志里路径带 `/api`。
   原因：`Prefix` 原样转发。
   怎么避免：加 `nginx.ingress.kubernetes.io/rewrite-target: /$2` 并用正则捕获组。

3. **多个 Ingress 抢同一 host 同一路径**
   现象：行为时好时坏。
   原因：规则冲突，controller 随机选。
   怎么避免：`kubectl get ingress -A` 全局检查，host 加前缀区分。

4. **证书域名不全**
   现象：浏览器/curl 报证书不匹配。
   原因：SAN 只写了主域名。
   怎么避免：签发时 `-addext "subjectAltName=DNS:a,DNS:b"`。

5. **用 NodePort 暴露给公网**
   现象：安全扫描告警，30000+ 端口全开。
   原因：图省事。
   怎么避免：前面加 LB/云 SLB，或只对内网开放 NodePort。

## 七、本章要点与练习

**要点**

- Ingress = 规则，Controller 才是执行者；
- 三层模型：Ingress（路由/TLS）→ Service（发现）→ Pod（处理）；
- `proxy-body-size`、`proxy-read-timeout`、`ssl-redirect`、`proxy-buffer-size` 是最常用的四个注解；
- 404/502 排查按规则 → controller 日志 → endpoints → Pod 自测 四步走；
- Gateway API 把基础设施与业务职责拆成 Gateway 和 HTTPRoute。

**练习**

1. 用两个 host 指向同一个 Service，验证 Host 路由生效。
2. 上传 20MB 文件复现 413，加 `proxy-body-size: 50m` 后成功。
3. 故意把 Service 的 selector 改错，观察 503 并恢复。
4. 用 `rewrite-target` 把 `/api/xxx` 重写成 `/xxx`，在后端镜像里验证。
5. 用 `kubectl describe gateway` 查看 NotAccepted 的 condition，解释原因。
