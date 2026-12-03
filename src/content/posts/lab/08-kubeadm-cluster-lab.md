---
title: 用 kind 与 k3d 搭本地实验集群：比 kubeadm 快在哪
description: kind 节点与端口映射配置、k3d 与 kind 取舍、kubectl 上下文切换、镜像预加载，什么时候必须回到 kubeadm，以及资源占用与清理。
date: 2023-03-19
tags: [Kubernetes,实验,工具]
---

### 起因：为了验证一个 Deployment 的滚动更新，在虚拟机上装 kubeadm 从头起集群，半小时还没到 Ready

本地学习和实验 Kubernetes，最贵的成本不是命令，是搭集群：装 containerd、配内核模块、拉镜像、等 CNI 就绪，一套 kubeadm 下来常常半小时起步，而实验本身可能只花五分钟。如果只是调试调度、Deployment、Service、配置映射这类上层行为，用 kind 或 k3d 在容器里起一套多节点集群，几分钟就能就绪；这篇讲清两者的配置与取舍、上下文切换、镜像预加载，以及什么时候必须回到 kubeadm。

### kind：节点与端口映射配置

kind 在 Docker 容器里跑“节点”，每个容器内是一套 kubelet 与控制面。集群通过 `kind-config.yaml` 定义节点角色、端口映射与网络。最小配置指定一个控制面和若干 worker：

```yaml
# kind-config.yaml
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
nodes:
  - role: control-plane
  - role: worker
  - role: worker
```

需要对外暴露端口时，在控制面节点加 `extraPortMappings`，把容器端口映射到宿主机；镜像、网络插件都可以在配置里预加载或安装。

```bash
kind create cluster --name dev --config kind-config.yaml
kind get clusters
kubectl cluster-info --context kind-dev
kind delete cluster --name dev
```

kind 的版本对应 Kubernetes 版本，不同 kind 版本支持的 K8s 版本范围以 kind 官方文档为准。

### k3d 与 kind 的取舍

k3d 基于 k3s（轻量发行版）在容器里跑集群，启动更快、资源占用更低；kind 更贴近标准 Kubernetes 组件。两者都解决“本地快速起多节点”的问题，取舍如下：

| 维度 | kind | k3d |
| --- | --- | --- |
| 底层 | 标准 K8s 组件跑在容器节点 | k3s 轻量发行版 |
| 资源占用 | 相对高 | 更低，启动快 |
| 贴近生产 | 组件与上游一致 | 带 k3s 自身组件与默认配置 |
| 适合实验 | 多节点、标准行为验证 | 快速原型、单机轻量场景 |

日常调试 Deployment、Service、Ingress 规则，两者都够用；要复现 k3s 特有的组件行为选 k3d，要贴近标准上游组件选 kind。

### 上下文切换与镜像预加载

多个本地集群并存时，`kubectl` 靠上下文区分。创建集群后 kind/k3d 会自动把 kubeconfig 合并进默认配置，用 `kubectl config use-context` 切换；实验结束删除集群，对应上下文也应清理。

```bash
kubectl config get-contexts
kubectl config use-context kind-dev
kubectl config delete-context kind-old
```

镜像拉取慢是本地集群常见瓶颈：节点在容器内，要单独拉镜像。可以先把镜像 load 进节点容器，避免每次 `create` 都从仓库拉：

```bash
kind load docker-image myapp:local --name dev
# k3d 对应：k3d image import myapp:local -c dev
```

预加载后 Pod 直接使用本地镜像，实验迭代不再卡在镜像下载；注意镜像标签要与 Deployment 里引用的一致。

### 什么时候必须回到 kubeadm

容器内集群是“够用”的实验环境，但有些实验必须在真实节点上做：

| 实验需求 | kind/k3d | kubeadm 虚拟机 |
| --- | --- | --- |
| Deployment、Service、调度逻辑 | 足够 | 不必上 kubeadm |
| 真实 kubelet 参数、cgroup 驱动实验 | 受限 | 需要 |
| CNI 插件源码调试、网络策略验证 | 部分受限 | 需要 |
| 证书轮换、etcd 备份恢复、组件升级演练 | 与生产路径不同 | 需要 |

涉及系统级组件、证书、存储驱动、真实网络插件行为时，kind/k3d 的容器化环境会掩盖问题，应回到 kubeadm 虚拟机或物理节点按生产路径搭建。

### 资源占用与清理

本地集群每个节点都是一个容器，多节点加 CNI 会占内存；实验结束及时删除，避免后台残留容器占资源。

```bash
kind delete cluster --name dev      # 删除整个集群容器
docker ps                           # 确认节点容器已清理
k3d cluster delete dev              # k3d 清理方式
```

清理时顺带删除 kubeconfig 中失效的上下文；磁盘上的镜像可按需保留复用。资源上限、节点端口与镜像缓存策略以对应工具版本文档为准。

### 本章要点

- kind 用 `kind-config.yaml` 定义控制面与 worker 节点，`extraPortMappings` 做端口映射，创建后上下文名为 `kind-<集群名>`
- k3d 基于 k3s 更轻更快，kind 更贴近标准上游组件；上层行为调试两者都够用
- 多集群靠 `kubectl config use-context` 切换，`kind load`/`k3d image import` 预加载镜像避免反复拉取
- 涉及 kubelet/cgroup、CNI 源码、证书与 etcd 备份升级、真实节点排障时，必须回到 kubeadm 环境
- 实验完删除集群容器并清理上下文，避免残留占内存；版本支持范围以官方文档为准
