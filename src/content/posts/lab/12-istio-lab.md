---
title: 实验报告：用 kubeadm 搭一个能用的 Istio 实验环境
description: 安装 Istio、命名空间注入标签、配置体检，Bookinfo 网关访问，边车状态核对、Kiali 拓扑与清理。
date: 2024-07-19
tags: [实验,服务网格,Kubernetes]
---

### 起因：要在本地集群跑通服务网格，先搭一个能验证的实验环境

学习服务网格时直接上生产风险高，也缺可回退的实验环境。本实验在 kubeadm 集群装 Istio demo profile，注入 sidecar，部署 Bookinfo，经网关访问并确认边车生效，用 Kiali 看拓扑，最后卸载。目标是打通安装、注入、访问、观测、清理链路；网格价值代价在课程文章讨论，mTLS 模式另见专文，本文不展开。

### 安装 Istio：demo profile 与组件状态

先准备好可用的 Kubernetes 集群与 CNI，Pod 网络不通时 Istio 后续全部受阻。下载 Istio 发行版并把 `istioctl` 加入 PATH，用 `istioctl x precheck` 做环境预检，再用 demo profile 安装。demo profile 包含 istiod 与 ingressgateway，适合实验；default 偏向生产基础，minimal 只留 istiod。安装后看 `istio-system` 命名空间 Pod 状态，并用 `istioctl analyze` 做配置体检，列出异常的资源与命名空间问题。

```bash
curl -L https://istio.io/downloadIstio | sh -
cd istio-*
export PATH=$PWD/bin:$PATH
istioctl x precheck
istioctl install --set profile=demo -y
kubectl get pods -n istio-system
istioctl analyze
```

预期 `istiod` 与 `istio-ingressgateway` 都 Running；analyze 无 Error 级别告警。资源上 istiod 约需 1–2GB 内存，每个注入 sidecar 的 Pod 额外占用约百兆内存，实验机内存不足会导致控制面反复重启。安装前确认 kubeconfig 指向目标集群、istioctl 版本与 Kubernetes 版本兼容，避免控制面启动后与 API 版本对不上。

### 命名空间注入标签

sidecar 不是自动给所有 Pod 加的：目标命名空间要打 `istio-injection=enabled` 标签，之后创建的 Pod 才会注入 istio-proxy。已经存在的 Pod 不会被回溯注入，打标签后需要重建 Deployment 触发重新拉起。先创建实验命名空间并打标签，再部署业务，顺序不能反。

```bash
kubectl create ns bookinfo
kubectl label ns bookinfo istio-injection=enabled
kubectl get ns bookinfo --show-labels
```

### 部署 Bookinfo 与网关访问

Bookinfo 是 Istio 官方示例，包含 productpage、reviews、ratings、details 多个服务，适合观察服务间调用。用官方清单部署到 bookinfo 命名空间，等待 Pod 全部就绪；再配置或确认 ingressgateway 路由，通过网关地址访问 productpage。访问入口通常经 `kubectl get svc -n istio-system istio-ingressgateway` 取地址，用 Host 或端口映射访问；多次刷新页面，reviews 版本交替出现，说明多服务链路已连通。

```bash
kubectl -n bookinfo apply -f samples/bookinfo/platform/kube/bookinfo.yaml
kubectl -n bookinfo get pods
kubectl -n bookinfo apply -f samples/bookinfo/networking/bookinfo-gateway.yaml
kubectl -n bookinfo get gateway virtualservice
```

| 实验步骤 | 命令/对象 | 验证标准 |
| --- | --- | --- |
| 控制面安装 | `kubectl get pods -n istio-system` | istiod 与 ingressgateway Running |
| 注入准备 | 命名空间 istio-injection 标签 | 标签存在，新 Pod 带 sidecar |
| 业务部署 | Bookinfo 清单与网关 | 各服务 Pod 就绪，页面可访问 |
| 边车生效 | `istioctl proxy-status` | 每个 Pod 代理已连接 istiod |
| 拓扑观测 | Kiali 仪表盘 | 看到服务间调用与流量 |

### 验证 sidecar 是否注入

部署完成后核对每个业务 Pod 是否包含 istio-proxy 容器：`kubectl get pods` 看 READY 列是否为 2/2，`istioctl proxy-status` 列出各边车代理与 istiod 的同步状态，缺代理或状态未同步时回到命名空间标签与 Pod 创建时间排查。若 Pod 是在打注入标签之前创建的，删掉重建即可；代理启动慢导致就绪探针失败时，调整探针宽限期再观察。

```bash
kubectl -n bookinfo get pods
istioctl proxy-status
kubectl -n bookinfo get pod -o jsonpath='{.items[*].spec.containers[*].name}'
```

proxy-status 中 `SYNCED` 表示代理已拿到配置；列空或缺少对应 Pod，说明注入未发生或边车没起来，不要直接继续配路由规则。

### Kiali 看调用拓扑

产生一些访问流量后，用 `istioctl dashboard kiali` 打开 Kiali 界面（或端口转发后浏览器访问）。在命名空间视图选择 bookinfo，能看到 productpage 调用 details、reviews、ratings 的拓扑边，边上有请求量、错误率与延迟。拓扑是确认服务链路是否走边车、调用关系是否符合预期的直观手段；先制造多次请求再看，否则边上没有流量数据。除 Kiali 外，实验也可配合 Prometheus 看指标，本实验以拓扑连通性验证为主。

```bash
# 持续产生访问流量
kubectl -n bookinfo run curl --rm -it --image=curlimages/curl -- curl -s http://productpage:9080/

istioctl dashboard kiali
```

### 实验清理

实验结束后按顺序清理：先删业务清单与命名空间，再用 `istioctl uninstall` 卸载控制面与 CRD。`istioctl x uninstall` 按提示确认删除；实验环境可用 `--purge` 清掉全部 Istio 相关资源，生产环境不要随意 purge。卸载后复查 `istio-system` 命名空间、残留 CRD 与注入标签，确认环境回到安装前状态，避免影响后续其他实验。

```bash
kubectl -n bookinfo delete -f samples/bookinfo/platform/kube/bookinfo.yaml
kubectl delete ns bookinfo
istioctl x uninstall --purge -y
kubectl get crd | grep istio
```

### 本章要点

- demo profile 装 istiod 与网关，precheck 预检、get pods 看组件、analyze 做配置体检。
- 命名空间打 istio-injection=enabled 后新建 Pod 才注入 sidecar，旧 Pod 需重建。
- Bookinfo 多服务部署后经 ingressgateway 访问，网关与 VirtualService 路由就位。
- proxy-status 与 READY 2/2 核对边车注入和配置同步，未同步先查标签与 Pod 重建。
- 先产生流量再用 Kiali 看服务调用拓扑、流量、错误率与延迟。
- 清理先删业务再 uninstall，purge 只用于实验环境，卸载后复查 CRD 与残留标签。
