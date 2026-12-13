---
title: 服务网格：Istio 的用处与代价（手把手）
module: 进阶篇
summary: 从"每个服务各写一套重试、超时、mTLS，语言不同实现不同"讲起，先讲清网格把治理下沉到边车（或节点代理）后能得到什么、要付什么，再动手在本地集群装一个最小网格，验证加密、流量切分、超时重试与可观测四件事，并算出它到底贵在哪。
minutes: 160
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：Istio 用 `istioctl` 直接装（k3s 可用）；不装 Istio 也能做第 A、B 节的部分（用 nginx 模拟流量切分）。**资源紧张就别装**：Istio 起一套约需 2GB 内存。

| 系统 | istioctl | 备注 |
| --- | --- | --- |
| Rocky 9 / Alma 9 | `curl -L https://istio.io/downloadIstio \| sh -` | 装到 `~/istio-1.x/bin` |
| Rocky 8 / Alma 8 | 同上 | 同上 |
| CentOS 7 | 同上（二进制，无系统依赖） | 可用 |
| Ubuntu / Debian | 同上 | 同上 |
| 资源 | ≥ 4 核 8G 更稳 | 2 核 4G 会紧张 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 单节点集群 | k3s 或 kind |
| 4GB 空闲内存 | 控制面 + 两个边车 |
| 示例应用 | httpbin + 一个客户端 |

```bash
kubectl get nodes
free -h | head -2
mkdir -p ~/cn-lab/mesh && cd ~/cn-lab/mesh
# 预期：节点 Ready，内存 ≥ 4G 更佳
```

### 装法与发行版差异（kubectl / helm / kind / kustomize）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 kubectl | 官方二进制 | 官方二进制或 `dnf install -y kubectl` | `apt install -y kubectl` 或二进制 | 同 Ubuntu |
| 装 helm | `curl -fsSL https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3 \| bash` | 同左 | 同左 | 同左 |
| 装 kind | `curl -Lo kind https://kind.sigs.k8s.io/dl/v0.23.0/kind-linux-amd64 && chmod +x kind && sudo mv kind /usr/local/bin/` | 同左 | 同左 | 同左 |
| 装 kustomize | `go install sigs.k8s.io/kustomize/kustomize/v5@latest` 或下载二进制 | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 glibc 是 2.17，新版 `kind` / `istioctl` 需要 glibc ≥2.28，会报 `GLIBC_2.28 not found`；做云原生实验优先用 Rocky 9 或 Ubuntu 22.04。不想装集群就用 `kind create cluster`，一条命令起一个本地集群。

## 一、先弄懂：网格把什么下沉了

### 治理能力从应用搬到基础设施

| 能力 | 不用网格 | 用网格 |
| --- | --- | --- |
| 重试/超时 | 每个服务自己写 | 统一策略 |
| mTLS | 自己管证书 | 自动签发轮换 |
| 灰度/权重 | 改代码或 Ingress | 路由规则 |
| 指标 | 各自埋点 | 边车统一采集 |
| 追踪 | 各自传 header | 自动透传 |

### 边车模式 vs 节点代理

| 模式 | 代表 | 资源 | 隔离 |
| --- | --- | --- | --- |
| Sidecar | Istio 默认 | 每 Pod 一个代理 | 强 |
| Ambient（节点级 ztunnel） | Istio 1.22+ | 每节点一个 | 中 |
| eBPF | Cilium Mesh | 内核态 | 依赖内核 |

### 代价清单

| 代价 | 具体 |
| --- | --- |
| 资源 | 控制面 + 每 Pod 代理内存/CPU |
| 延迟 | 每次请求多两跳（约 1–3ms） |
| 复杂度 | CRD 多、排障要懂两层 |
| 升级 | 控制面与数据面版本要对齐 |

### 判断"要不要上"

| 情况 | 建议 |
| --- | --- |
| 服务 < 10 个、语言统一 | 先别上，用库/Ingress 够 |
| 多语言、要统一 mTLS | 值得 |
| 合规要求全链路加密 | 值得 |
| 团队没人懂 Envoy | 别上 |

## 二、动手 A：装一个最小网格

### 第 1 步：装 istioctl 与控制面

```bash
cd ~/cn-lab/mesh
curl -L https://istio.io/downloadIstio | sh - 2>/dev/null || echo "无网时可跳过，用第 B 节的 nginx 方案"
ISTIO_DIR=$(ls -d istio-* 2>/dev/null | head -1)
export PATH="$PWD/$ISTIO_DIR/bin:$PATH"
istioctl version --remote=false 2>/dev/null || echo "istioctl 未就绪"
# 预期：打印客户端版本（如 1.23.x）
```

```bash
istioctl install --set profile=minimal -y 2>&1 | tail -3
kubectl -n istio-system get pods
# 预期：istiod Running（minimal 不装 ingressgateway）
```

### 第 2 步：给命名空间开注入

```bash
kubectl create namespace mesh-demo --dry-run=client -o yaml | kubectl apply -f -
kubectl label namespace mesh-demo istio-injection=enabled --overwrite
kubectl -n mesh-demo create deployment httpbin --image=kennethreitz/httpbin --replicas=1
kubectl -n mesh-demo expose deploy httpbin --port=80
kubectl -n mesh-demo create deployment sleep --image=curlimages/curl --replicas=1 -- sleep 3600
kubectl -n mesh-demo rollout status deploy/httpbin --timeout=180s
kubectl -n mesh-demo get pods
# 预期：每个 Pod 显示 2/2（应用 + istio-proxy）
```

### 第 3 步：验证 mTLS 真的在加密

```bash
kubectl -n mesh-demo exec deploy/sleep -- curl -s -o /dev/null -w '%{http_code}\n' http://httpbin
istioctl -n mesh-demo authn tls-check $(kubectl -n mesh-demo get pod -l app=sleep -o jsonpath='{.items[0].metadata.name}') 2>/dev/null | head -6
# 预期：200；tls-check 显示 httpbin 为 STRICT/mTLS
```

| 观察 | 含义 |
| --- | --- |
| Pod 2/2 | 边车已注入 |
| `tls-check` STRICT | 强制双向 TLS |
| 直连 Pod IP 被抓 | 未注入的客户端会被拒（取决于模式） |

## 三、动手 B：四件真实治理事

### 第 1 步：权重切分（灰度）

```bash
kubectl -n mesh-demo create deployment httpbin-v2 --image=kennethreitz/httpbin --replicas=1
kubectl -n mesh-demo label deploy httpbin-v2 app=httpbin-v2 version=v2 --overwrite 2>/dev/null || true
kubectl -n mesh-demo patch deploy httpbin-v2 --type=merge -p '{"spec":{"template":{"metadata":{"labels":{"app":"httpbin-v2","version":"v2"}}}}}'
kubectl -n mesh-demo get pods -l app=httpbin-v2
# 预期：v2 的 Pod 存在（先不起流量）
```

```bash
cat > vs.yaml <<'YAML'
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata: {name: httpbin, namespace: mesh-demo}
spec:
  hosts: [httpbin]
  http:
    - route:
        - destination: {host: httpbin, subset: v1}
          weight: 80
        - destination: {host: httpbin, subset: v2}
          weight: 20
---
apiVersion: networking.istio.io/v1beta1
kind: DestinationRule
metadata: {name: httpbin, namespace: mesh-demo}
spec:
  host: httpbin
  subsets:
    - {name: v1, labels: {app: httpbin}}
    - {name: v2, labels: {app: httpbin-v2}}
YAML
kubectl apply -f vs.yaml
for i in $(seq 1 20); do kubectl -n mesh-demo exec deploy/sleep -- curl -s http://httpbin/headers | grep -o '"Host": "[^"]*"' ; done | sort | uniq -c
# 预期：约 8:2 的请求分布（看实际来源可加 header 区分）
```

### 第 2 步：超时与重试（不改一行业务代码）

```bash
cat > timeout.yaml <<'YAML'
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata: {name: httpbin-timeout, namespace: mesh-demo}
spec:
  hosts: [httpbin]
  http:
    - timeout: 1s
      retries:
        attempts: 3
        perTryTimeout: 300ms
        retryOn: 5xx,reset,connect-failure
      route:
        - destination: {host: httpbin, subset: v1}
YAML
kubectl apply -f timeout.yaml
kubectl -n mesh-demo exec deploy/sleep -- curl -s -o /dev/null -w 'status=%{http_code} time=%{time_total}\n' http://httpbin/delay/2
# 预期：约 1 秒后返回 504（超时生效），而不是等 2 秒
```

| 配置 | 效果 |
| --- | --- |
| `timeout: 1s` | 整体超时 |
| `perTryTimeout` | 单次尝试超时 |
| `attempts: 3` | 最多重试 3 次 |
| `retryOn` | 只对指定错误重试 |

### 第 3 步：故障注入（演练降级）

```bash
cat > fault.yaml <<'YAML'
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata: {name: httpbin-fault, namespace: mesh-demo}
spec:
  hosts: [httpbin]
  http:
    - fault:
        abort:
          percentage: {value: 50}
          httpStatus: 500
      route:
        - destination: {host: httpbin, subset: v1}
YAML
kubectl apply -f fault.yaml
ok=0; bad=0
for i in $(seq 1 20); do
  c=$(kubectl -n mesh-demo exec deploy/sleep -- curl -s -o /dev/null -w '%{http_code}' http://httpbin/get)
  [ "$c" = "200" ] && ok=$((ok+1)) || bad=$((bad+1))
done
echo "200=$ok 非200=$bad"
# 预期：约一半请求返回 500（演练熔断/降级）
kubectl delete -f fault.yaml
```

### 第 4 步：看网格给的遥测

```bash
kubectl -n mesh-demo exec deploy/sleep -- curl -s http://httpbin/status/200 -o /dev/null
kubectl -n istio-system get pods | grep -E 'prometheus|kiali' || echo "minimal 未装 prometheus/kiali"
istioctl dashboard kiali 2>/dev/null | head -2 || echo "kiali 未安装：istioctl install --set addonComponents.kiali.enabled=true"
# 预期：有 addon 则输出访问地址；没有则提示
```

## 四、动手 C：算清代价与不装的替代

### 第 1 步：量一次延迟与资源

```bash
kubectl -n mesh-demo top pods 2>/dev/null || echo "metrics-server 未就绪"
# 预期：istio-proxy 每个约 20–80Mi 内存
```

| 指标 | 典型值 |
| --- | --- |
| 单次请求额外延迟 | 1–3ms（同节点更低） |
| 每 Pod 代理内存 | 30–100Mi |
| 控制面内存 | 200–500Mi |
| 运维复杂度 | 中高 |

### 第 2 步：不装网格的替代组合

| 需求 | 轻量替代 |
| --- | --- |
| 重试/超时 | 应用库（gRPC/HTTP client）或 Ingress 注解 |
| mTLS | 云厂商 LB 到后端 TLS + 服务间内网 |
| 灰度 | Ingress 权重（见第 4 章） |
| 可观测 | OpenTelemetry SDK + Prometheus |
| 限流 | 网关层 |

```bash
echo "结论：网格是'统一治理'的解法，不是'更快更强'的解法；先有痛点再上。"
# 预期：打印结论
```

### 第 3 步：上了网格之后的运维清单

| 项 | 做法 |
| --- | --- |
| 版本 | 控制面/数据面同版本 |
| 升级 | 先 canary 控制面，再滚动重启工作负载 |
| 注入 | 按 namespace 白名单，不要全局 |
| 资源 | 给 proxy 设 requests/limits |
| 排障 | 先看 `istioctl proxy-status`，再看 Envoy 日志 |

```bash
istioctl proxy-status 2>/dev/null | head -5 || echo "未安装 Istio 时跳过"
# 预期：列出每个代理的同步状态（SYNCED 才算正常）
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Pod 一直 1/2 | 边车没起来 | `describe` 的 istio-proxy |
| 注入没生效 | namespace 没 label | `kubectl get ns --show-labels` |
| 503 UF | 上游连接被重置/超时 | Envoy 日志 `UF` |
| 503 NR | 没有可用路由 | VirtualService/DestinationRule 是否匹配 |
| 全站变慢 | 代理资源不足 | `top pods` 看 proxy |
| 灰度不生效 | subset label 不匹配 | `get pods --show-labels` |

## 六、五个坑

1. **全局开启注入**
   现象：系统组件也被注入，升级/排障全乱。
   怎么避免：按 namespace 白名单。

2. **忘记给 proxy 设资源**
   现象：节点资源被代理吃掉。
   怎么避免：requests/limits 必设。

3. **VirtualService 与 Service 同名冲突**
   现象：规则不生效或互相覆盖。
   怎么避免：一个 host 只留一条主路由。

4. **以为网格能解决应用 bug**
   现象：重试把幂等性问题放大。
   怎么避免：非幂等接口别配重试。

5. **CentOS 7 上硬上高版本 Istio**
   现象：镜像/内核不兼容。
   怎么避免：选与 k8s 版本匹配的 Istio。

## 七、本章要点与练习

**要点**

- 网格把重试、mTLS、路由、遥测从应用下沉到基础设施；
- 代价是资源、延迟与复杂度，先有痛点再上；
- 注入按 namespace 白名单，proxy 必须设资源；
- 权重切分、超时重试、故障注入是三个最实用的能力；
- 排障先看 `proxy-status`，再看 Envoy 日志。

**练习**

1. 把 `weight` 改成 50/50，用循环请求统计实际比例。
2. 把 `timeout` 改成 `3s`，验证 `/delay/2` 能成功。
3. 用 `fault.delay` 注入 500ms 延迟，观察客户端耗时。
4. 给 `istio-proxy` 加 `resources.limits`，说明为什么必须设。
5. 用三句话向同事解释"为什么我们暂时不上网格"。
