---
title: 第 3 章 · Service 与 Ingress：流量怎么进来的（手把手）
module: 入门篇
summary: 先讲清 Service 的四种类型与 Endpoints 机制，再动手做 ClusterIP 内网访问、NodePort 外网访问、Ingress 域名路由，最后按链路排障。
minutes: 70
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

## 一、先弄懂：Pod IP 为什么不能直接用

Pod 会重建，IP 每次都可能变。所以需要一层**稳定入口**：Service。

Service 干两件事：

1. **给一组 Pod 一个固定虚拟 IP（ClusterIP）和一个 DNS 名字**；
2. **把流量按规则分发到后端 Pod**（由 kube-proxy 在节点上写 iptables/IPVS 规则）。

Service 靠 **selector 匹配 Pod 标签**，匹配结果存在 **Endpoints / EndpointSlice** 里 —— **这是排障的关键**：Service 不通，第一件事就是看 Endpoints 是不是空的。

| 类型 | 谁能访问 | 用途 |
| --- | --- | --- |
| ClusterIP | 集群内 | 服务间调用（默认） |
| NodePort | 集群外（节点IP:30000-32767） | 测试、临时暴露 |
| LoadBalancer | 集群外（云负载均衡） | 生产公网入口 |
| ExternalName | 集群内 | 把外部域名映射成集群内名字 |

## 二、动手 A：ClusterIP 内网访问

### 第 1 步：先有后端

```bash
kubectl create deploy web --image=nginx:1.27-alpine --replicas=2
kubectl get pod -l app=web
# 预期：2 个 Running
```

### 第 2 步：建 Service

```bash
kubectl expose deploy web --name=web-svc --port=80 --target-port=80
kubectl get svc web-svc
# 预期：TYPE ClusterIP，PORT 80/TCP，CLUSTER-IP 10.x.x.x
kubectl get endpoints web-svc
# 预期：ENDPOINTS 显示两个 Pod IP:80
```

**Endpoints 为空 = selector 没匹配上**，先 `kubectl get pod --show-labels` 对比标签。

### 第 3 步：集群内验证

```bash
kubectl run curl --rm -it --image=curlimages/curl --restart=Never -- \
  curl -sS -o /dev/null -w '%{http_code}\n' http://web-svc/
# 预期：200
kubectl run dns --rm -it --image=busybox:1.36 --restart=Never -- \
  nslookup web-svc
# 预期：解析到 ClusterIP（同命名空间短名可用）
```

**跨命名空间必须用全名**：`web-svc.default.svc.cluster.local`。

## 三、动手 B：NodePort 对外暴露

```bash
kubectl expose deploy web --name=web-np --type=NodePort --port=80 --target-port=80
kubectl get svc web-np
# 预期：TYPE NodePort，PORT 80:3xxxx/TCP
kubectl get nodes -o wide
# 拿到节点 IP（kind 用 docker 网络 IP 或 127.0.0.1 端口映射）
curl -sS -o /dev/null -w '%{http_code}\n' http://<节点IP>:<NodePort>/
# 预期：200
```

kind 集群要用端口映射才能从宿主访问，创建时加 `--config` 指定 `extraPortMappings`；否则用 `kubectl port-forward` 验证：

```bash
kubectl port-forward svc/web-svc 8080:80 &
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/
# 预期：200
```

**NodePort 的三个限制**：端口范围固定、每服务占一个端口、没有七层能力（不能按域名/路径分）。所以生产入口用 Ingress。

## 四、动手 C：Ingress 按域名/路径路由

### 第 1 步：装 Ingress Controller（kind 用 ingress-nginx）

```bash
kubectl apply -f https://raw.githubusercontent.com/kubernetes/ingress-nginx/main/deploy/static/provider/kind/deploy.yaml
kubectl -n ingress-nginx wait --for=condition=ready pod \
  -l app.kubernetes.io/component=controller --timeout=180s
# 预期：pod/ingress-nginx-controller-xxx condition met
```

### 第 2 步：写 Ingress

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: web-ing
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
                name: web-svc
                port:
                  number: 80
```

```bash
kubectl apply -f ing.yaml
kubectl get ingress web-ing
# 预期：ADDRESS 有值（controller 已接管）
kubectl describe ingress web-ing
# 预期：Rules 里显示 demo.local / → web-svc:80
```

### 第 3 步：验证

```bash
# 走 controller 的 NodePort 或 port-forward
kubectl -n ingress-nginx port-forward svc/ingress-nginx-controller 8081:80 &
curl -sS -o /dev/null -w '%{http_code}\n' -H 'Host: demo.local' http://127.0.0.1:8081/
# 预期：200
curl -sS -o /dev/null -w '%{http_code}\n' -H 'Host: wrong.local' http://127.0.0.1:8081/
# 预期：404（没有匹配规则）
```

**`-H 'Host:'` 是关键**，不然默认规则会返回 404。

## 五、动手 D：按链路排障

流量从外到内是一条链，**从后往前查比乱试快**：

```bash
# 1 后端 Pod 是否 Ready
kubectl get pod -l app=web
# 2 Service 是否有 Endpoints
kubectl get endpoints web-svc
# 3 Service 端口与 targetPort 对不对
kubectl get svc web-svc -o yaml | grep -A3 ports
# 4 集群内能不能通
kubectl run t --rm -it --image=busybox:1.36 --restart=Never -- wget -qO- http://web-svc/
# 5 Ingress 规则与 class
kubectl describe ingress web-ing
# 6 controller 日志
kubectl -n ingress-nginx logs -l app.kubernetes.io/component=controller --tail=50
```

## 六、判据表

| 现象 | 最可能原因 | 一条命令定位 |
| --- | --- | --- |
| Service 无 Endpoints | selector 与 Pod 标签不匹配 | `kubectl get endpoints <svc>` |
| 集群内 curl 超时 | targetPort 写错 / 应用没监听 | `describe pod`、`exec ss -ltnp` |
| NodePort 外网不通 | 节点防火墙 / 端口未映射 | `ss -ltnp \| grep <port>` |
| Ingress 返回 404 | Host 不匹配或 pathType 错 | `describe ingress` |
| Ingress 返回 503 | 后端无可用 Endpoints | `get endpoints` |
| 只有部分请求失败 | 有 Pod 未 Ready 仍在轮询 | `get pod` 看 READY |

## 七、五个坑

1. **以为 Service 会主动探活**
   现象：Pod 挂了还被转发。
   怎么避免：readinessProbe 决定是否进 Endpoints，没有探针就是"进程在就算健康"。

2. **同命名空间短名混用**
   现象：跨命名空间调用解析失败。
   怎么避免：跨 ns 用 `svc.ns.svc.cluster.local`。

3. **Ingress 没写 ingressClassName**
   现象：创建了但 ADDRESS 空、不生效。
   怎么避免：显式指定 class，或设默认 class。

4. **NodePort 当生产入口**
   现象：端口管理混乱、无 TLS、无灰度。
   怎么避免：生产用 Ingress/Gateway + 证书。

5. **改 Service 的 selector 想"切换后端"**
   现象：生效但有短暂 502。
   怎么避免：滚动发布由 Deployment 控制，Service 只做稳定入口。

## 八、本章要点与练习

**要点**

- Service 提供稳定 IP/DNS，靠 selector 匹配 Pod，匹配结果在 Endpoints。
- 四种类型：ClusterIP、NodePort、LoadBalancer、ExternalName。
- 跨命名空间用全名 `svc.ns.svc.cluster.local`。
- Ingress 是七层入口，必须指定 ingressClassName，验证要带 Host 头。
- 排障从后端 Pod → Endpoints → Service 端口 → 入口规则。

**练习**

1. 起两个副本 + ClusterIP，用 busybox 在集群内验证短名与全名两种解析。
2. 故意把 Service 的 selector 改错，观察 Endpoints 变空与 curl 超时，再改回。
3. 配一条 Ingress，用两个 Host 分别指向两个 Service，验证按域名分流。
