---
title: 多集群网络：Submariner 与跨集群 Service 发现
description: 跨集群 Pod/Service 互通的需求边界、Submariner broker/gateway/IPsec 架构、Globalnet 与 CIDR 冲突、lighthouse 跨集群 DNS、延迟故障域与替代方案。
date: 2025-07-01
tags: [Kubernetes,网络,云原生]
---

### 起因：两个集群本来自治，临时要跨集群调库存服务

团队按业务拆了两个 K8s 集群，各自有独立入口和部署流程，平时互不相通。后来订单服务在 A 集群，库存服务在 B 集群，一期方案是 A 调 B 的公网入口；延迟不稳，证书和鉴权还要单独维护。跨集群网络不是多集群管理的标配，先想清楚需求边界，再选互通方案。

### 需求边界：什么时候真需要跨集群互通

- 业务拆分后确实有服务间调用，且不能通过统一入口收敛。
- 容灾切换时需要备集群能接管流量，或跨集群读取状态。
- 数据或状态必须在集群间同步（配合消息队列、复制等手段，不只是网络通）。

如果跨集群调用只是少数几个后台任务，走公网 API 网关或专线互联往往更简单；为"以后可能要用"提前铺一张全覆盖的跨集群大网，复杂度和故障面都会上升。反例也要认清：两个集群只是互做冷备、平时没有服务间调用，就没必要打通 Pod 网络，备份和复制通道独立维护即可。判断需求时把调用方向、频率、延迟容忍度列出来，能收敛到边界入口的，不进集群内网。

### Submariner 架构：broker、gateway 与加密

Submariner 在集群间打通 Pod 网络和 Service 发现，核心组件：

| 组件 | 职责 | 部署位置 |
| --- | --- | --- |
| broker | 保存集群互联信息 | 通常部署在专用集群或其中一个集群 |
| gateway | 每个集群的网关节点，负责集群间隧道建立与流量转发 | 可启用高可用，避免单网关成为互联单点 |
| route-agent | 在节点上维护路由规则，同步远端 Pod/Service 网段 | 运行于各集群节点 |
| lighthouse | 提供跨集群 Service 的 DNS 发现 | 配合本地 CoreDNS 完成跨集群解析 |

集群间隧道默认走 IPsec 加密；较新版本支持 WireGuard，具体支持情况与配置以 Submariner 官方文档为准。接入用 `subctl join` 把集群注册到 broker，`subctl diagnose` 检查连通性，`subctl show all` 查看互联状态。

```bash
# 以 subctl 官方文档为准，先部署 broker，再把成员集群加入
subctl deploy-broker --kubeconfig broker.kubeconfig
subctl join broker-info.subm --clusterid cluster-a --kubeconfig a.kubeconfig
subctl show all
subctl diagnose all
```

网关节点在多集群部署中可以启用高可用，避免单网关成为互联单点；组件版本要与 Kubernetes 版本兼容，跨大版本部署前先核对兼容矩阵。

### Globalnet 与 CIDR 冲突

多个集群的 Pod 网段、Service 网段如果重叠，直接互通会出现路由冲突：回程路由不知道该走本地还是远端集群，表现为部分 Pod 通、部分不通，或间歇性丢包。Globalnet 为远端集群的资源分配全局唯一 IP，屏蔽内网 CIDR 差异；网段不冲突的环境可以不开 Globalnet，减少一层地址转换。

规划阶段先盘点各集群的 Pod CIDR、Service CIDR 和节点网段，尽量在新建集群时错开；已经重叠的老集群，用 Globalnet 兜底。Globalnet 的全局 IP 段要提前规划，避免和现有内网地址再冲突。跨集群访问经过隧道与 NAT 时，源 IP 会变化，依赖真实源地址的访问控制、日志审计和限流策略要重新评估。

### 跨集群 DNS：lighthouse 服务发现

开通 lighthouse 后，一个集群可以通过 DNS 名发现另一个集群的 Service，域名格式为 `<service>.<namespace>.clusterset.local`（具体后缀以部署配置为准）。调用方配置对应的 DNS 解析，不需要写死远端集群的 IP 或 ClusterIP。

Service 发现只解决"找到服务"，不保证负载均衡与故障切换质量；跨集群调用的超时、重试、熔断策略仍按服务间调用规范配置。本地 CoreDNS 需要把跨集群域名转发到 lighthouse 服务，解析链路要纳入 DNS 排障范围；远端 Service 删除或迁移后，DNS 缓存可能短暂指向旧地址，TTL 和缓存策略按场景调整。

### 延迟、故障域与替代方案

跨集群流量要经过 gateway 隧道，物理距离和隧道跳数决定延迟；把强一致、低延迟的调用留在同集群，跨集群只放可容忍延迟的异步或后台流量。故障域上，一个集群网络异常不应当导致另一个集群内服务互相失联；跨集群链路故障时，调用方要有降级或切回本地入口的预案。

| 方案 | 互通粒度与发现方式 | 适用场景 |
| --- | --- | --- |
| Submariner | Pod/Service 网络层互通，lighthouse DNS 发现 | 集群间需要直接网络互访 |
| 服务网格多集群 | 工作负载间 mTLS 流量，网格内服务发现 | 已用网格，需要统一流量治理与证书 |
| API 网关 | 统一入口暴露服务，域名/路由发现 | 调用点少，收敛在边界访问 |
| 专线/VPC 对等 | 网络层打通，内网 DNS/IP 发现 | 跨机房或云 VPC 互联，与 K8s 网络解耦 |

选型顺序建议：先看调用能否收敛到网关；已经在用服务网格，多集群 east-west 网关通常比另装一套 Submariner 更顺；只有确实需要集群内网直接互访，才上 Submariner 这类网络互联方案。专线或 VPC 对等适合跨机房、跨云的底层连通，上层服务发现仍要另配。

### 本章要点

- 跨集群互通先划需求边界，少数调用走网关或专线，不为潜在需求铺全覆盖大网；冷备集群不必打通内网。
- Submariner 由 broker、gateway、route-agent、lighthouse 组成，隧道加密方式与版本兼容以官方文档为准，网关可做高可用。
- CIDR 重叠用 Globalnet 分配全局 IP，规划阶段优先把各集群网段错开，并评估 NAT 后源 IP 变化对策略的影响。
- lighthouse 提供 `clusterset.local` 风格的跨集群服务发现，DNS 转发与缓存要纳入排障，调用治理仍需单独配置。
- 跨集群流量受延迟与故障域约束，方案在 Submariner、服务网格多集群、API 网关、专线之间按现有技术栈选。
