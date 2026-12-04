---
title: Istio 的 ServiceEntry：把集群外的服务纳进网格
description: 讲清外部服务登记位置与解析模式选择，给数据库和第三方接口示例，配 TLS 起源规则并验证代理条目。
date: 2022-07-29
tags: [服务网格,云原生,Kubernetes]
---

### 起因：网格内调用外部服务，流量绕 Sidecar 出去后不好治理

集群应用要连外部数据库、第三方支付和短信接口，这些服务不在 Kubernetes 里，默认不在服务注册表中，Sidecar 缺乏治理手段，也难观测出口流量。ServiceEntry 用来把集群外服务显式纳进网格，让代理认识目的地并套用治理规则。本篇讲位置与解析模式怎么选，给外部 DB 与第三方 API 示例，配 TLS 起源设置，以及用 istioctl 验证条目是否生效。

### location 与 resolution 怎么选

`location` 区分服务在网格内还是网格外：`MESH_EXTERNAL` 表示集群外的外部服务，`MESH_INTERNAL` 表示原本应在网格内、但通过条目显式登记的内部服务。绝大多数对接外部依赖的场景用 `MESH_EXTERNAL`。`resolution` 决定地址如何解析：`DNS` 由代理按域名解析，`STATIC` 直接写死 IP 列表，`NONE` 不做解析、交给上游自行处理。

| 组合 | 适用场景 | 地址写法 |
| --- | --- | --- |
| EXTERNAL + DNS | 域名不变、后端可解析的外部 API | 域名，端口 |
| EXTERNAL + STATIC | 固定 IP 的外部数据库或内网服务 | 静态 IP 列表 |
| EXTERNAL + NONE | 无需代理解析的特殊出口 | 交由上游处理 |
| INTERNAL | 显式登记的网格内部服务 | 集群内地址 |

选 DNS 还是 STATIC 看后端地址稳定性：域名由外部负责解析、IP 可能变化时用 DNS；地址固定且已知一批 IP 时用 STATIC，避免依赖外部 DNS 可用性。resolution 选错会出现连不上或解析不到后端的问题，配置前确认外部服务给的是域名还是 IP。条目里的主机名、端口和协议要与应用实际调用一致，否则流量匹配不上规则。

### 外部数据库与第三方 API 示例

下面登记一个外部数据库服务，用静态 IP；再登记一个第三方 API，用域名解析。ServiceEntry 的 hosts、addresses、ports 和 resolution 对应填写，端口协议标明数据库或 HTTP 类型。

```yaml
apiVersion: networking.istio.io/v1alpha3
kind: ServiceEntry
metadata:
  name: external-db
spec:
  hosts:
  - db.example.internal
  location: MESH_EXTERNAL
  resolution: STATIC
  addresses:
  - 10.0.0.11
  ports:
  - number: 3306
    name: mysql
    protocol: TCP
---
apiVersion: networking.istio.io/v1alpha3
kind: ServiceEntry
metadata:
  name: third-party-api
spec:
  hosts:
  - api.pay-example.com
  location: MESH_EXTERNAL
  resolution: DNS
  ports:
  - number: 443
    name: https
    protocol: HTTPS
```

TCP 类外部服务按协议和端口登记，HTTP/HTTPS 服务标注对应协议。多个后端 IP 可以在 addresses 下列出，DNS 模式下由代理解析域名得到地址。条目创建后网格内发往该主机名的流量才会被 Sidecar 纳入治理。应用连接配置里的主机名要和条目 hosts 完全一致，包括端口，否则匹配不到。

### DestinationRule 配 TLS 起源

外部 HTTPS 服务通常由客户端发起 TLS，网格里用 DestinationRule 的 `TLSSettings` 配置起源 TLS（originate），让 Sidecar 以正确的 TLS 策略连接外部。可以设置 TLS 模式、SNI 和是否校验证书；需要双向认证时配置客户端证书。策略按 ServiceEntry 的主机名关联生效。

```yaml
apiVersion: networking.istio.io/v1alpha3
kind: DestinationRule
metadata:
  name: api-pay-tls
spec:
  host: api.pay-example.com
  trafficPolicy:
    tls:
      mode: SIMPLE
      sni: api.pay-example.com
```

`SIMPLE` 表示出站启用 TLS，跳过对端证书校验的场景按安全要求选择；生产环境应按外部服务要求配置证书校验。SNI 填写外部域名，避免某些网关按 SNI 路由失败。DestinationRule 只对匹配 host 的流量生效，host 写法要与 ServiceEntry 和调用主机名一致。TLS 配置不当会表现为握手失败或证书告警，排查时先看规则是否匹配到该目的地。

### 验证条目是否进入代理

配置下发后，用 istioctl 查看代理的集群列表，确认目标主机和端口已出现在 Sidecar 配置里。能看到条目说明 ServiceEntry 已被代理加载；看不到则检查条目是否创建、主机名是否匹配、命名空间是否正确。

```bash
# 查看某代理已加载的外部服务条目（示例）
istioctl proxy-config cluster <pod-name> --namespace <ns> | grep pay-example
```

进一步可看端点列表，确认 DNS 模式解析出后端地址，STATIC 模式列出配置的 IP。连通性排查按顺序：条目是否存在、端点是否就绪、TLS 握手是否成功、应用调用的主机名端口是否匹配。从网格内发起一次测试请求，结合代理日志看流量是否路由到预期外部服务。确认条目生效后，再补超时、重试等出口策略，逐步完善治理。

端点不健康时区分是条目配置问题还是外部服务本身不可达：代理列表里有目的地但无就绪端点，多为解析或地址问题；有端点但连接失败，查网络策略、安全组和 TLS 握手。多个外部后端时，在端点视图里核对负载分配是否符合预期。代理配置刷新有延迟，刚改完规则等待下发后再验证，避免误判为配置未生效。

### 常见问题与核对

常见问题包括：主机名大小写或端口不一致导致匹配失败；resolution 与地址类型不符，DNS 模式填了静态 IP；TLS 模式配置错误造成握手失败；TCP 服务被标成 HTTP 协议导致治理行为异常。核对清单：location 选对外部还是内部，resolution 与域名或 IP 对应，协议端口与外部服务一致，DestinationRule 的 host 匹配。

外部服务变更时同步更新条目：IP 轮换改 STATIC 列表，域名迁移调整 hosts。出口流量的超时、重试和熔断可在 DestinationRule 里按需配置，但只对纳入网格的目的地生效。登记外部服务前评估是否应当走统一出口代理，把第三方依赖集中管控。配置变更后重新用 proxy-config 核对，确认代理加载的是最新条目。命名空间层面注意条目作用范围，跨命名空间调用外部服务时确认条目对目标代理可见，必要时在对应范围登记。把已登记的外部依赖整理成清单，记录主机名、解析方式、后端来源和负责人，新增对接前先查是否已有条目可复用。条目变更纳入版本管理，配合变更记录回溯外部服务接入历史。

### 本章要点

- MESH_EXTERNAL 用于集群外服务，resolution 按域名用 DNS、按固定 IP 用 STATIC、特殊情况用 NONE
- ServiceEntry 的 hosts、addresses、ports 和协议要与应用实际调用一致
- 外部 HTTPS 用 DestinationRule 配起源 TLS，注意模式、SNI 和证书校验要求
- 用 istioctl proxy-config cluster 验证条目和端点是否进入 Sidecar
- 排查从条目存在、端点就绪、TLS 握手到主机名匹配逐层推进
- 外部服务变更同步更新条目，出口策略按需配置并定期核对最新加载状态
