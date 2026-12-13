---
title: 流量入口：Service、Ingress 与为什么外部访问不到（手把手）
module: 入门篇
summary: 从"集群里 curl 能通，外面浏览器打不开"讲起，先讲清 ClusterIP/NodePort/LoadBalancer 三者的边界与 Ingress 到底解决了什么，再动手搭一条 域名→Ingress→Service→Pod 的完整链路，并用六步法把访问不通的真实原因一条条排掉。
minutes: 140
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：k3s 自带 Traefik（Ingress 控制器），kind 需要额外装 ingress-nginx。本章两条路都给。

| 系统 | kind | k3s |
| --- | --- | --- |
| Rocky / Alma / Ubuntu / Debian | `kind create cluster` + 装 ingress-nginx | 自带 Traefik |
| CentOS 7 | 建议 k3s | 推荐 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 单节点集群 | 见第 1 章 |
| Ingress 控制器 | 见第 1 步 |
| 两个后端应用 | 下面会给 |

```bash
kubectl get nodes
kubectl get pods -A | grep -Ei 'traefik|ingress' || echo "未发现 Ingress 控制器"
mkdir -p ~/cn-lab/ingress && cd ~/cn-lab/ingress
# 预期：节点 Ready；并判断出是否已有控制器
```

### 装法与发行版差异（kubectl / helm / kind / kustomize）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 kubectl | 官方二进制 | 官方二进制或 `dnf install -y kubectl` | `apt install -y kubectl` 或二进制 | 同 Ubuntu |
| 装 helm | `curl -fsSL https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3 \| bash` | 同左 | 同左 | 同左 |
| 装 kind | `curl -Lo kind https://kind.sigs.k8s.io/dl/v0.23.0/kind-linux-amd64 && chmod +x kind && sudo mv kind /usr/local/bin/` | 同左 | 同左 | 同左 |
| 装 kustomize | `go install sigs.k8s.io/kustomize/kustomize/v5@latest` 或下载二进制 | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 glibc 是 2.17，新版 `kind` / `istioctl` 需要 glibc ≥2.28，会报 `GLIBC_2.28 not found`；做云原生实验优先用 Rocky 9 或 Ubuntu 22.04。不想装集群就用 `kind create cluster`，一条命令起一个本地集群。

## 一、先弄懂：三层入口的边界

### 三种 Service

| 类型 | 谁能访问 | 典型用途 |
| --- | --- | --- |
| ClusterIP | 集群内 | 内部服务互调（默认） |
| NodePort | 集群外，通过节点 IP:30000-32767 | 测试/无 LB 环境 |
| LoadBalancer | 集群外，通过云 LB | 云上生产 |

### Ingress 解决什么

```text
没有 Ingress：每个服务一个 NodePort，端口记不住、没有域名、没有 TLS
有 Ingress：一个入口（80/443）+ 按域名/路径分发 + 集中管证书
```

| 对比 | NodePort | Ingress |
| --- | --- | --- |
| 域名 | 不支持 | 支持 |
| 证书 | 每个服务自己搞 | 统一 |
| 端口 | 随机高位 | 80/443 |
| 路由 | 无 | 路径/域名/Header |

### 一条流量的完整路径

```text
浏览器 → 节点 IP:80 → Ingress 控制器 Pod
        → 按 Host/Path 找到 Service
        → Service 按 selector 找到 Pod IP（Endpoints）
        → 容器端口
```

**四层断点**：Ingress 规则、Service 选择器、Endpoints 是否为空、容器是否真的在监听。

## 二、动手 A：搭一条完整入口链路

### 第 1 步：准备 Ingress 控制器

```bash
# k3s：自带 Traefik，直接看
kubectl get svc -n kube-system traefik 2>/dev/null && echo "k3s Traefik 就绪"
# kind / 其他：
# kubectl apply -f https://raw.githubusercontent.com/kubernetes/ingress-nginx/main/deploy/static/provider/kind/deploy.yaml
# kubectl wait --namespace ingress-nginx --for=condition=ready pod --selector=app.kubernetes.io/component=controller --timeout=180s
kubectl get ingressclass
# 预期：出现 traefik 或 nginx 的 IngressClass
```

### 第 2 步：部署两个后端

```bash
kubectl create deployment app-a --image=nginx:1.27-alpine --replicas=2
kubectl create deployment app-b --image=httpd:2.4-alpine --replicas=2
kubectl expose deploy app-a --port=80 --name=svc-a
kubectl expose deploy app-b --port=80 --name=svc-b
kubectl get svc svc-a svc-b
kubectl get ep svc-a svc-b
# 预期：两个 Service 都有 ClusterIP，Endpoints 各 2 个地址
```

### 第 3 步：写 Ingress（按路径分发）

```bash
cat > ing.yaml <<'YAML'
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: demo
  annotations:
    nginx.ingress.kubernetes.io/rewrite-target: /
spec:
  ingressClassName: nginx        # k3s 改成 traefik
  rules:
    - host: demo.local
      http:
        paths:
          - path: /a
            pathType: Prefix
            backend:
              service: {name: svc-a, port: {number: 80}}
          - path: /b
            pathType: Prefix
            backend:
              service: {name: svc-b, port: {number: 80}}
YAML
kubectl apply -f ing.yaml
kubectl get ingress demo
# 预期：ADDRESS 可能为空（本地集群常见），规则已创建
```

### 第 4 步：真的访问一次

```bash
# 方式一：端口转发控制器（通用）
kubectl port-forward -n ingress-nginx svc/ingress-nginx-controller 8080:80 > pf1.log 2>&1 &
# k3s：kubectl port-forward -n kube-system svc/traefik 8080:80 > pf1.log 2>&1 &
sleep 3
curl -s -H 'Host: demo.local' http://127.0.0.1:8080/a | head -3
curl -s -H 'Host: demo.local' http://127.0.0.1:8080/b | head -3
# 预期：/a 返回 nginx 欢迎页片段，/b 返回 It works!
```

| 组件 | 你刚验证了什么 |
| --- | --- |
| Ingress | Host + Path 匹配生效 |
| Service | selector 找到 Pod |
| Endpoints | 有真实地址 |
| 容器 | 真在监听 80 |

### 第 5 步：NodePort 对照（不走 Ingress）

```bash
kubectl expose deploy app-a --port=80 --type=NodePort --name=svc-a-np
NP=$(kubectl get svc svc-a-np -o jsonpath='{.spec.ports[0].nodePort}')
echo "NodePort=$NP"
curl -s http://127.0.0.1:$NP | head -3
# 预期：直接通过节点端口访问到 nginx（无域名、无路径）
```

## 三、动手 B：六步法排查"外部访问不到"

### 第 1 步：按从外到内逐层验证

```bash
cat > diag.sh <<'SH'
#!/usr/bin/env bash
set -u
echo "== 1. Ingress 规则 =="
kubectl get ingress -o wide
echo "== 2. IngressClass 是否存在 =="
kubectl get ingressclass
echo "== 3. Service 与 Endpoints =="
kubectl get svc,ep
echo "== 4. Pod 是否 Ready =="
kubectl get pods -o wide
echo "== 5. 容器内是否能自访问 =="
for p in $(kubectl get pods -l app=app-a -o name | head -1); do
  kubectl exec $p -- wget -qO- http://127.0.0.1:80 2>/dev/null | head -2 || echo "容器内自访问失败"
done
echo "== 6. 控制器日志最后 10 行 =="
kubectl logs -n ingress-nginx -l app.kubernetes.io/component=controller --tail=10 2>/dev/null || \
kubectl logs -n kube-system -l app.kubernetes.io/name=traefik --tail=10 2>/dev/null
SH
chmod +x diag.sh && ./diag.sh
# 预期：六段输出，能定位断在哪一层
```

### 第 2 步：故意制造四种故障

```bash
# 故障 1：Service selector 写错
kubectl patch svc svc-a -p '{"spec":{"selector":{"app":"not-exist"}}}'
kubectl get ep svc-a
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: demo.local' http://127.0.0.1:8080/a
kubectl patch svc svc-a -p '{"spec":{"selector":{"app":"app-a"}}}'
# 预期：Endpoints 变空 → 503/404

# 故障 2：Pod 未 Ready（readiness 失败）
kubectl patch deploy app-a --type=json -p='[{"op":"add","path":"/spec/template/spec/containers/0/readinessProbe","value":{"httpGet":{"path":"/nope","port":80},"periodSeconds":3}}]'
sleep 20
kubectl get ep svc-a
# 预期：Endpoints 里地址消失 → 入口返回 503
```

```bash
# 故障 3：Ingress 的 host 不匹配
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: wrong.local' http://127.0.0.1:8080/a
# 预期：404（控制器找不到匹配规则）

# 故障 4：端口写错
kubectl patch ingress demo --type=json -p='[{"op":"replace","path":"/spec/rules/0/http/paths/0/backend/service/port/number","value":8080}]'
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: demo.local' http://127.0.0.1:8080/a
kubectl patch ingress demo --type=json -p='[{"op":"replace","path":"/spec/rules/0/http/paths/0/backend/service/port/number","value":80}]'
# 预期：502/503（后端端口不通）
```

| 返回码 | 断点 |
| --- | --- |
| 404 | Ingress 规则/Host 不匹配 |
| 503 | Endpoints 为空（selector 或 readiness） |
| 502 | 后端端口不通/进程没起 |
| 000 | 连不上控制器 |
| 200 但内容不对 | 路径重写或选错后端 |

## 四、动手 C：TLS 与灰度（选做）

### 第 1 步：自签证书挂上 HTTPS

```bash
openssl req -x509 -nodes -newkey rsa:2048 -days 365 \
  -keyout tls.key -out tls.crt -subj "/CN=demo.local" 2>/dev/null
kubectl create secret tls demo-tls --cert=tls.crt --key=tls.key
cat > ing-tls.yaml <<'YAML'
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata: {name: demo-tls}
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
              service: {name: svc-a, port: {number: 80}}
YAML
kubectl apply -f ing-tls.yaml
kubectl get secret demo-tls
# 预期：secret 创建成功（类型 kubernetes.io/tls）
```

```bash
# 走 https 访问（跳过证书校验，因为是自签）
curl -sk -H 'Host: demo.local' https://127.0.0.1:8443/ | head -3 || echo "先 port-forward 8443:443"
# 预期：返回 nginx 页面
```

### 第 2 步：按权重灰度

```bash
cat > canary.yaml <<'YAML'
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: demo-canary
  annotations:
    nginx.ingress.kubernetes.io/canary: "true"
    nginx.ingress.kubernetes.io/canary-weight: "20"
spec:
  ingressClassName: nginx
  rules:
    - host: demo.local
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service: {name: svc-b, port: {number: 80}}
YAML
kubectl apply -f canary.yaml
kubectl get ingress
# 预期：两条 Ingress 共存（Traefik 用 IngressRoute 的 weighted 服务，语义等价）
```

### 第 3 步：入口层面的策略清单

| 策略 | 手段 |
| --- | --- |
| 限流 | `nginx.ingress.kubernetes.io/limit-rps` |
| 超时 | `proxy-read-timeout` |
| 大文件上传 | `proxy-body-size` |
| 强制 HTTPS | `force-ssl-redirect` |
| IP 白名单 | `whitelist-source-range` |
| 会话保持 | `affinity: cookie` |

```bash
echo "原则：入口只做路由与通用策略，业务鉴权放服务内或网关。"
# 预期：打印原则
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 404 | Host/Path 不匹配 | `kubectl get ingress -o yaml` |
| 503 | Endpoints 为空 | `kubectl get ep` |
| 502 | 后端端口/进程不对 | 容器内 `wget 127.0.0.1` |
| 连接被拒 | 控制器没起/端口转发没成 | `get pods -n ingress-nginx` |
| 只有部分节点能访问 | NodePort 防火墙 | `firewall-cmd --list-ports` |
| HTTPS 报证书错 | 用了自签 | 浏览器导入或换正式证书 |

## 六、五个坑

1. **忘记 `ingressClassName`**
   现象：Ingress 创建成功但完全没生效。
   怎么避免：显式指定或设默认 class。

2. **selector 与 Pod label 不一致**
   现象：Service 有 IP 但 Endpoints 空。
   怎么避免：用 `kubectl get ep` 验证，而不是只看 Service。

3. **`pathType` 用错**
   现象：`/a` 匹配到了 `/abc`。
   怎么避免：需要精确匹配用 `Exact`。

4. **CentOS 7 防火墙挡住 NodePort**
   现象：本机 curl 通，外面不通。
   怎么避免：`firewall-cmd --add-port=30000-32767/tcp`。

5. **把 TLS 证书放进镜像**
   现象：换证书要重新构建。
   怎么避免：用 Secret + 挂载。

## 七、本章要点与练习

**要点**

- ClusterIP/NodePort/LoadBalancer 是三种边界，不是三种实现；
- Ingress 提供域名、路径、TLS 的统一入口；
- 排查顺序：Ingress 规则 → class → Service → Endpoints → Pod → 容器监听；
- 404/503/502 分别对应不同断点；
- 入口只管路由与通用策略，业务鉴权别放这。

**练习**

1. 把 `/a` 的 `pathType` 改成 `Exact`，访问 `/a/` 观察结果。
2. 给 `svc-a` 加 `sessionAffinity: ClientIP`，验证同一 IP 落到同一 Pod。
3. 用 `kubectl describe ingress demo` 找出 Events 里的报错。
4. 在 k3s 上用 Traefik 的 `IngressRoute` 重写路径分发。
5. 写出"外部访问不到"的六步排查清单并背下来。
