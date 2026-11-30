---
title: 注册中心与 API 网关：服务怎么被找到、请求怎么被拦住
module: 进阶篇
summary: 注册中心解决"地址会变"，网关解决"入口要统一"，先讲清服务发现三种模型与网关的五层职责，再动手起 Nacos 与 APISIX。
minutes: 60
---

## 一、先弄懂它是什么

**这是两个不同问题的两套答案，经常被混为一谈。**

```
注册中心：服务实例在哪？（解决"地址会变、实例会扩缩容"）
API 网关：外部请求怎么进来？（解决"统一入口、鉴权、限流、路由"）
```

**没有注册中心时**：配置文件里写死 `10.0.0.12:8080`，实例扩容到 3 个、换机器、滚动发布，配置就得跟着改，改漏一个就 502。

**没有网关时**：每个服务自己写鉴权、自己写限流、自己配证书，改一次规则要改 20 个服务。

### 服务发现的三种模型

| 模型 | 怎么知道地址 | 代表 | 代价 |
| --- | --- | --- | --- |
| 客户端发现 | 客户端向注册中心查列表，自己选一个 | Nacos、Eureka、Consul | 客户端要集成 SDK、要处理缓存与重试 |
| 服务端发现 | 请求先到负载均衡/网关，由它转发 | K8s Service、Nginx upstream、网关 | 多一跳，但客户端无感 |
| DNS 发现 | 把实例注册成 DNS 记录 | Consul DNS、Headless Service | 受 DNS 缓存 TTL 影响，摘除不够快 |

**判据**：

```
Java/Spring 生态、要配置中心与命名空间 → Nacos
只要"服务注册与健康检查"、要 KV 与多数据中心 → Consul
已经在 K8s 里 → 直接 Service + headless，不必再叠一层
```

### 注册中心在做什么（四件事）

```
① 注册：实例启动上报 ip:port、元数据（版本、权重、机房）
② 心跳：定期续约，超时未续则摘除（临时实例）
③ 推送/订阅：变更主动通知订阅者，避免客户端轮询
④ 保护：阈值保护（健康实例比例过低时不再摘除，防止"全摘光"）
```

**这就是"上线后 502 一分钟"的常见成因**：实例刚启动、还没通过健康检查就被摘除，或心跳超时设得太短。

### 网关的五层职责（按处理顺序）

```
① 接入：TLS 终止、HTTP/2、连接复用
② 路由：按 host / path / header 选后端（含灰度权重）
③ 治理：鉴权（JWT/OIDC）、限流（令牌桶/漏桶）、熔断、黑白名单
④ 变换：重写路径、加删请求头、请求/响应体裁剪
⑤ 观测：访问日志、上游耗时、trace id 透传
```

**关键判断**：**网关不是"性能优化手段"，是"治理入口"**。它让"限流规则、鉴权规则"只有一处可改、可审计。

### 网关与 Ingress、与 Service Mesh 的边界

| 组件 | 管什么 | 不管什么 |
| --- | --- | --- |
| Ingress / Gateway API | K8s 集群的 HTTP 入口路由 | 业务鉴权、复杂流控 |
| API 网关（APISIX/Kong） | 南北向流量的治理 | 服务间的东西向调用 |
| Service Mesh | 服务间调用的重试、超时、mTLS | 对外入口 |

**一句话**：南北向（外部→内部）用网关，东西向（服务→服务）用 mesh，两者不互相替代。

### APISIX 的核心概念（实验用它）

```
Route     路由：匹配 uri/host/method，绑定 upstream 与插件
Upstream  上游：后端节点列表 + 负载均衡算法 + 健康检查
Plugin    插件：限流、鉴权、改写、缓存、可观测，挂在 route 上
Consumer  调用方身份：给 key-auth/jwt 授权用
Service   一组 route 的公共上游（可选）
```

**为什么选 APISIX 做实验**：声明式（可写进 Git）、插件热加载、原生支持 etcd 做配置存储，和"配置即代码"的思路一致。

## 二、动手：Nacos 与 APISIX

### Nacos 单机（standalone + 内嵌 derby，够实验）

```bash
docker run -d --name nacos -p 8848:8848 -p 9848:9848 \
  -e MODE=standalone \
  -e NACOS_AUTH_ENABLE=true \
  -e NACOS_AUTH_TOKEN=SecretKey012345678901234567890123456789012345678901234567890123456789 \
  -e NACOS_AUTH_IDENTITY_KEY=serverIdentity \
  -e NACOS_AUTH_IDENTITY_VALUE=security \
  nacos/nacos-server:v2.3.2
```

打开 `http://服务器IP:8848/nacos`，默认 `nacos/nacos`。

验证服务注册与发现：

```bash
# 注册一个实例（临时实例，靠心跳续约）
curl -X POST 'http://127.0.0.1:8848/nacos/v1/ns/instance' \
  -d 'serviceName=demo-api&ip=10.0.0.21&port=8080&ephemeral=true'

# 查询该服务的实例列表
curl 'http://127.0.0.1:8848/nacos/v1/ns/instance/list?serviceName=demo-api'
```

**观察点**：停掉心跳（不再续约）约 15 秒后，`hosts` 列表变空——这就是"摘除"。把心跳间隔调短到 3 秒，再观察频繁抖动带来的"实例反复上下线"。

### APISIX（etcd + apisix，声明式路由）

```bash
# etcd
docker run -d --name etcd -p 2379:2379 \
  -e ETCD_USE_RAMDISK=true \
  quay.io/coreos/etcd:v3.5.11 /usr/local/bin/etcd \
  --advertise-client-urls=http://0.0.0.0:2379 \
  --listen-client-urls=http://0.0.0.0:2379

# apisix
docker run -d --name apisix --network host \
  -e APISIX_ETCD_HOST=127.0.0.1:2379 \
  apache/apisix:3.9.1-debian
```

建一条路由（带限流与 key 鉴权）：

```bash
curl -X PUT 'http://127.0.0.1:9188/apisix/admin/routes/demo' \
 -H 'X-API-KEY: edd1c9f034335f136f87ad84b625c8f1' \
 -H 'Content-Type: application/json' -d '{
   "uri": "/api/*",
   "plugins": {
     "limit-count": {"count": 100, "time_window": 60, "rejected_code": 429,
                     "key_type": "var", "key": "remote_addr"},
     "proxy-rewrite": {"regex_uri": ["^/api/(.*)", "/$1"]}
   },
   "upstream": {
     "type": "roundrobin",
     "nodes": {"10.0.0.21:8080": 1, "10.0.0.22:8080": 1},
     "checks": {"active": {"http_path": "/healthz", "healthy": {"interval": 5}}}
   }
 }'
```

验证：

```bash
for i in $(seq 1 120); do curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:9080/api/ping; done | sort | uniq -c
```

**预期**：前 100 次 200，之后出现 429——**限流真的生效了，而不是"配了以为生效"**。再用 `curl -I` 看响应头里是否带了 `X-RateLimit-*`。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 实例列表为空但服务在跑 | 心跳未续约 / 命名空间或分组不一致 | 注册参数与 `beat` 日志 |
| 新实例上线被立刻摘除 | 健康检查未通过 | 实例的 `/health` 与网关 checks 配置 |
| 网关 429 大面积出现 | 限流 key 选得太粗（如按 IP 且都在 NAT 后） | `key_type` 与真实来源 IP |
| 灰度不生效 | 权重写在错误层级 | upstream nodes 权重或 weight 插件 |
| 502 但后端正常 | 健康检查路径写错 / 端口写错 | `checks.active.http_path` |
| 配置改了不生效 | 写到了本地文件而非 etcd / 未 reload | 配置源与 `apisix reload` |

## 四、五个坑

1. **注册中心当配置中心用**：配置改动不该靠"重启实例"生效。
2. **心跳间隔太短**：网络抖一下就全量摘除，反而制造故障。
3. **网关只做转发不做治理**：等于多了一跳、什么都没得到。
4. **限流只按 IP**：公司出口一个 IP，一个人打满所有人被限。
5. **不做上游健康检查**：后端挂了网关还在往里打，错误率被放大。

## 五、检查清单

```
[ ] 服务注册带明确的 namespace/group/version，避免同名冲突
[ ] 心跳间隔 ≥ 3 次健康检查周期，且配阈值保护
[ ] 网关路由声明式管理（进 Git），改配置有 review
[ ] 限流按"用户/租户/接口"分维度，不只按 IP
[ ] 上游健康检查有独立路径，且不依赖业务鉴权
[ ] 网关透传 trace id，日志能与后端串起来
```
