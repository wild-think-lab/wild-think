---
title: 从 Pod 到集群：Kubernetes 的六个核心对象
description: 六个核心对象各解决什么，对象间引用关系，命令行与清单读法，从改 Deployment 到流量切换的完整链路演示。
date: 2021-11-09
tags: [Kubernetes,容器,云原生]
featured: true
---

### 起因：想跑一个服务，先搞清楚 K8s 里每个对象各管什么

刚接触 K8s 容易被对象名词绕住：Pod、Deployment、Service、ConfigMap、Secret、Namespace，定义背得下来，却讲不清谁管谁、改动哪个影响流量。这篇按"跑起一个服务"的顺序走一遍六个核心对象：各解决什么、怎么引用，用 kubectl get 与 -o yaml 读清单，最后串一条改 Deployment 到流量切换的链路；Ingress 另文展开，本篇先理清基础对象关系。

### Pod：最小调度单元

Pod 是集群里调度的最小单位，封装一个或紧密协作的容器、存储卷与网络配置。通常一个 Pod 跑一个主容器，旁挂辅助容器做日志采集或代理。Pod 是临时的：重建后 IP 会变，因此不能把访问地址固定到某个 Pod IP。Pod 描述里写镜像、端口、环境变量、资源限制与探针，是工作负载的实际载体。

```bash
# 查看当前命名空间 Pod 与状态
kubectl get pods
# 输出某 Pod 的完整清单，读镜像、端口与挂载
kubectl get pod <pod> -o yaml
```

读 yaml 时先看 `spec.containers`：镜像名与标签、容器端口、启动命令；再看 `volumes` 与挂载关系；最后看状态与事件。理解 Pod 是理解上层对象的基础，Deployment 管理的正是一组 Pod。

Pod 内多容器要分清职责：主容器跑业务，边车负责日志、代理或同步，共享 Pod 内的网络与存储。Pod 标签是上层对象关联的纽带，Service 与 Deployment 都靠标签识别成员。排障时先看 Pod 处于等待、运行还是崩溃，再读事件区定位镜像拉取、调度或探针问题。

### Deployment：副本与滚动更新

Deployment 声明期望的副本数量与 Pod 模板，负责保证实际 Pod 数量贴合期望，并在模板变更时做滚动更新。它通过 ReplicaSet 间接管理 Pod，扩缩容、版本发布、回滚都在这一层操作。改 Deployment 的镜像或模板，不会直接动现有 Pod，而是按策略逐步起新副本、下旧副本。

```bash
# 查看 Deployment 副本与状态
kubectl get deploy
# 查看滚动更新历史
kubectl rollout history deployment/<name>
```

Deployment 解决的是"副本数量与版本一致性"问题：单 Pod 挂了由它补新副本，发布时按策略替换。排查服务实例问题时，先确认 Deployment 期望副本与实际运行是否一致，再看单个 Pod。

扩缩容直接改 Deployment 副本数，滚动发布改模板镜像或配置，回滚基于历史版本。Deployment 不直接存 Pod 清单，而是维护 ReplicaSet；回滚与版本历史在这一层查询。模板改动后观察新副本就绪情况，未就绪的实例不会被当成可用后端。

### Service：稳定访问入口与负载均衡

Pod IP 会变，Service 给一组 Pod 提供固定访问入口与负载均衡。它通过标签选择器匹配后端 Pod，集群内其他对象用 Service 名访问，请求被分发到匹配的后端实例。Service 不保存业务数据，只做网络转发与发现，后端 Pod 增减时选择器自动更新。

```bash
# 查看 Service 与端口映射
kubectl get svc
# 读清单确认选择器与后端端口
kubectl get svc <name> -o yaml
```

读 Service 清单重点看 `selector` 匹配哪些 Pod 标签、`ports` 映射的端口与协议。访问不通时，先核对 Service 选择器是否选中了目标 Pod，再看后端容器端口是否一致。Service 是集群内稳定入口，对外暴露再叠加 Ingress 或负载均衡。

### ConfigMap 与 Secret：配置与敏感信息

配置与镜像分离，是容器化部署的基本做法。普通配置放在 ConfigMap，以键值或文件形式挂进 Pod；口令、密钥、证书等敏感信息放在 Secret，用法与 ConfigMap 类似但做了编码保护。两者都被 Pod 引用挂载成环境变量或文件，镜像本身不含环境相关配置，便于同一镜像在不同环境复用。

```bash
# 查看配置与密钥对象
kubectl get configmap
kubectl get secret
# 读 ConfigMap 键值
kubectl get cm <name> -o yaml
```

变更配置后，已挂载的 Pod 不会自动热更新全部内容，需按配置加载方式重启或触发重载。Secret 只是编码而非加密，敏感场景要结合加密存储与访问权限控制，不能把 Secret 当成严格保密的唯一手段。

### Namespace：资源隔离与分组

Namespace 把集群资源划分为逻辑分组，不同命名空间下同名对象互不冲突，资源配额与权限按命名空间隔离。日常按环境、团队或业务划分命名空间，`kubectl` 默认操作当前命名空间，跨空间操作要显式指定。它是逻辑隔离，不是安全边界；真正的网络与权限隔离还要靠网络策略与 RBAC。

```bash
# 列出命名空间
kubectl get ns
# 查看指定命名空间内的资源
kubectl get pods -n <namespace>
```

理解命名空间后，排查问题先确认对象在哪个空间，避免在默认空间找另一个空间的服务。资源对象的归属、配额与权限都挂在命名空间维度上。

| 对象 | 解决的问题 | 引用与关联 |
| --- | --- | --- |
| Pod | 承载容器实例与临时网络 | Deployment 管理，Service 按标签选择 |
| Deployment | 副本数量与版本一致 | 控制 ReplicaSet 进而管理 Pod |
| Service | 固定入口与负载均衡 | 选择器匹配后端 Pod 标签 |
| ConfigMap/Secret | 普通配置与敏感信息挂载 | 被 Pod 引用为环境变量或文件 |
| Namespace | 逻辑分组与配额隔离 | 所有对象归属其中 |

### 从改 Deployment 到流量切换的完整链路

把对象串起来看一次发布：修改 Deployment 模板里的镜像版本，Deployment 按滚动策略创建新 ReplicaSet 与新 Pod；新 Pod 启动后读挂载的 ConfigMap 与 Secret，就绪探针通过后，被 Service 的标签选择器纳入后端；Service 把集群内请求负载均衡到新老 Pod，逐步完成流量切换。整条链路上，Deployment 管副本与版本，Service 管入口与分发，ConfigMap/Secret 供配置，Namespace 做分组隔离。

```bash
# 观察发布过程中 Pod 与副本变化
kubectl get pods -w
# 确认滚动更新状态
kubectl rollout status deployment/<name>
```

反过来排障也沿这条链：访问不通先看 Service 选择器与后端 Pod，再看 Deployment 副本是否齐全，最后进 Pod 看配置与探针。六个对象各管一段，引用关系清楚后，改哪一层、影响哪段流量就不再模糊。

实操建议先在测试命名空间跑通一条最小服务：写 Deployment 起两个副本，建 Service 暴露端口，挂一份 ConfigMap 供读取，再用命令行观察对象关系变化。对照清单理解引用：Service 选中哪些 Pod、配置挂载到哪个路径、副本由谁维持。跑通这条最小链路后，再理解 Ingress、StatefulSet 等上层与扩展对象会顺很多。

### 本章要点

- Pod 是最小调度单元，封装容器与存储网络，IP 临时易变，是工作负载的实际载体。
- Deployment 保证副本数量与版本一致，管理扩缩容、滚动更新与回滚，通过 ReplicaSet 控制 Pod。
- Service 用标签选择器给 Pod 组提供固定入口与负载均衡，后端实例变化时自动更新转发目标。
- ConfigMap 放普通配置，Secret 放敏感信息，挂载进 Pod 实现配置与镜像分离，变更常需重载或重启生效。
- Namespace 做逻辑分组、配额与权限隔离，属逻辑边界，网络安全隔离另需策略与 RBAC。
- 发布链路由改 Deployment 起，经新 Pod 就绪、纳入 Service 后端完成流量切换；排障沿 Service→Deployment→Pod 反向追溯。
