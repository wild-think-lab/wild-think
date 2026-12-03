---
title: Consul 服务发现实验：注册、健康检查与 DNS 接口
description: 三节点上注册两个示例服务，验证角色分工、三种健康检查、DNS 接口应答以及杀掉实例后的摘除行为。
date: 2026-01-09
tags: [实验,服务网格,DNS]
---

### 目标：三节点、两个服务，杀掉一个实例看是否被摘除

这个实验搭一个三节点 Consul 集群，注册两个示例服务各带一个以上实例，配置不同类型的健康检查，然后通过 DNS 接口和 catalog 查询观察实例列表；最后杀掉其中一个实例，验证健康检查失败后该实例被摘除、DNS 与查询不再返回它，恢复后重新注册回来。通过判据是：故障实例在检查阈值内从健康列表消失，其余实例照常应答；注册信息在重启后能自动恢复。服务发现的选型定位与其他注册中心对比另文整理，这里只做 Consul 注册、检查与解析的实验记录。命令与配置字段以所用 Consul 版本官方文档为准。

### agent 角色：server 与 client 的分工

Consul agent 分两种角色。`server` 节点保存集群状态、参与一致性选举，数量一般为奇数（三或五）以保证容错；`client` 节点跑在应用所在机器上，负责本地服务注册、健康检查上报，并把请求转发到 server。实验用三台机器各起一个 server，或先在单机用 `-dev` 体验后再拆成多节点；`consul members` 查看集群成员与状态。生产里每个业务节点都应跑 client agent，服务向本地 agent 注册，而不是直连 server。

```bash
# 开发模式单节点（仅实验用，数据不落盘）
consul agent -dev -client=0.0.0.0

# 查看集群成员与角色
consul members
consul operator raft list-peers
```

### 服务定义 JSON 与三种健康检查

服务通过配置文件注册，写清服务名、地址、端口和健康检查。健康检查有三种常见类型：HTTP 检查定时请求一个健康路径，根据状态码判定；script 检查定时执行命令看退出码，新版本 Consul 出于安全考虑对脚本检查有限制，是否可用以版本文档为准；TTL 检查由服务自己定时上报心跳，超过 TTL 未上报即判失败。实验给两个服务分别配 HTTP 与 TTL，另留一个 script 示例对照。

```json
{
  "service": {
    "name": "order-api",
    "address": "127.0.0.1",
    "port": 8080,
    "checks": [
      {
        "http": "http://127.0.0.1:8080/health",
        "interval": "10s",
        "timeout": "3s",
        "deregister_critical_service_after": "30s"
      }
    ]
  }
}
```

```json
{
  "service": {
    "name": "cart-svc",
    "address": "127.0.0.1",
    "port": 8081,
    "check": {
      "ttl": "15s"
    }
  }
}
```

TTL 检查需要应用周期性调用 Consul 接口刷新心跳，心跳停了检查转 critical；`deregister_critical_service_after` 控制实例长期不健康后自动注销，避免列表里堆积死实例。

### DNS 接口：8600 端口与 catalog 查询

Consul 内置 DNS 接口，默认监听 8600 端口。用 `dig` 查询服务名即可解析到健康实例，域名形式为 `服务名.service.consul`；返回结果只包含通过健康检查的实例。除了 DNS，还可以用 HTTP API 或 `consul catalog services`、`consul service list` 查看注册的服务与实例明细。

```bash
# 通过 DNS 解析健康实例（端口 8600）
dig @127.0.0.1 -p 8600 order-api.service.consul

# 列出已注册服务与某服务的实例
consul catalog services
consul service list
consul members -detailed
```

DNS 返回多 A 记录时，客户端通常按轮询或自身策略挑选；Consul 不负责把请求负载均衡到实例之外的重试逻辑，客户端要自己处理连接失败换实例。

### 摘除演练：杀掉实例前后的应答差异

先记录两个服务各有几个健康实例、DNS 返回几条地址。然后杀掉其中一个实例进程，等待对应检查间隔与阈值：HTTP 检查连续失败到临界，TTL 心跳超时，实例转为 critical。此时再查 DNS，critical 实例不出现在应答里；`consul catalog services` 对应实例的健康状态标记为失败。把实例重新拉起并恢复心跳后，检查转 pass，实例重新出现在解析结果中。演练时观察摘除时间是否符合配置的 interval、timeout 与注销延迟，避免检查太敏感导致抖动实例被频繁摘除。

### 与 K8s Service 的定位差异

Consul 是应用层注册中心：实例自己注册、上报健康状态，客户端通过 DNS 或查询接口拿到实例列表再选择连接，支持跨虚拟机、跨容器、多注册中心场景。K8s Service 由平台在集群内维护端点列表，kube-proxy 负责转发，应用通常不感知实例地址。两者可以共存：K8s 内部用 Service，跨集群或裸金属环境用 Consul 做服务发现。实验里看到的 DNS 轮询多实例，在 K8s 里一般由 Service 与代理层完成，应用拿到的是稳定的虚拟服务地址。

| 检查类型 | 判定方式 | 注意事项 |
| --- | --- | --- |
| HTTP | 定时请求健康路径，按状态码判定 | 路径要真实反映依赖状态，避免只返回 200 的假健康 |
| script | 定时执行命令看退出码 | 新版本有安全限制，可用与否以版本文档为准 |
| TTL | 服务主动上报心跳，超时判失败 | 应用崩溃时不会上报，必须配合注销延迟清理死实例 |

### 本章要点

- server 存集群状态并参与选举，client 跑在业务节点代理注册与检查上报，生产不要让应用直连 server
- 服务定义写清名称、地址、端口；HTTP、script、TTL 三种检查分别适合被动探测、命令判定和主动心跳
- DNS 接口走 8600 端口，`服务名.service.consul` 只返回健康实例；catalog 查询能看实例明细与健康状态
- 杀实例后按 interval/timeout/注销延迟观察摘除，恢复心跳后实例重新回到解析结果
- Consul 是应用层注册中心，跨环境适用；K8s Service 是平台层端点与转发，两者可按环境分层使用
