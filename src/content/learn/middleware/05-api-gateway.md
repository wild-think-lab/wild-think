---
title: 注册中心与 API 网关：服务怎么被找到、请求怎么被拦住
module: 进阶篇
summary: 注册中心解决"地址会变"，网关解决"入口要统一"，先讲清服务发现三种模型与网关的五层职责，再动手起 Nacos 与 APISIX。
minutes: 60
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「middleware」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

这是两个不同问题的两套答案，经常被混为一谈。注册中心回答服务实例在哪，解决地址会变、实例会扩缩容；API 网关回答外部请求怎么进来，解决统一入口、鉴权、限流、路由。没有注册中心时，配置文件写死 IP 端口，实例扩容到三个、换机器、滚动发布，配置就得跟着改，改漏一个就 502。没有网关时，每个服务自己写鉴权、自己写限流、自己配证书，改一次规则要改二十个服务。这一章讲服务发现三种模型、注册中心四件事、网关五层职责与 Nacos、APISIX 实操。服务间调用的重试超时与 mTLS 在 Mesh 章节展开。

### 服务发现的三种模型

| 模型 | 怎么知道地址 | 代表 | 代价 |
| --- | --- | --- | --- |
| 客户端发现 | 客户端向注册中心查列表，自己选一个 | Nacos、Eureka、Consul | 客户端集成 SDK，处理缓存与重试 |
| 服务端发现 | 请求先到负载均衡或网关，由它转发 | K8s Service、Nginx upstream、网关 | 多一跳，但客户端无感 |
| DNS 发现 | 把实例注册成 DNS 记录 | Consul DNS、Headless Service | 受 DNS 缓存 TTL 影响，摘除不够快 |

选型上，Java/Spring 生态、要配置中心与命名空间用 Nacos；只要服务注册与健康检查、要 KV 与多数据中心用 Consul；已经在 K8s 里直接 Service 加 headless，不必再叠一层。

### 注册中心在做什么（四件事）

```
① 注册：实例启动上报 ip:port、元数据（版本、权重、机房）
② 心跳：定期续约，超时未续则摘除（临时实例）
③ 推送/订阅：变更主动通知订阅者，避免客户端轮询
④ 保护：阈值保护（健康实例比例过低时不再摘除，防止全摘光）
```

上线后 502 一分钟的常见成因：实例刚启动、还没通过健康检查就被摘除，或心跳超时设得太短。元数据里的版本、权重、机房用于灰度与就近路由；临时实例靠心跳续约，永久实例由注册中心持久化登记。

### 网关的五层职责（按处理顺序）

```
① 接入：TLS 终止、HTTP/2、连接复用
② 路由：按 host / path / header 选后端（含灰度权重）
③ 治理：鉴权（JWT/OIDC）、限流（令牌桶/漏桶）、熔断、黑白名单
④ 变换：重写路径、加删请求头、请求响应体裁剪
⑤ 观测：访问日志、上游耗时、trace id 透传
```

网关不是性能优化手段，是治理入口。它让限流规则、鉴权规则只有一处可改、可审计。五层职责按请求处理顺序递进，接入层先终止 TLS，路由层选定后端，治理层拦截与放行，变换层调整报文，观测层留下证据。

### 网关与 Ingress、与 Service Mesh 的边界

| 组件 | 管什么 | 不管什么 |
| --- | --- | --- |
| Ingress / Gateway API | K8s 集群的 HTTP 入口路由 | 业务鉴权、复杂流控 |
| API 网关（APISIX/Kong） | 南北向流量的治理 | 服务间的东西向调用 |
| Service Mesh | 服务间调用的重试、超时、mTLS | 对外入口 |

南北向即外部到内部用网关，东西向即服务到服务用 mesh，两者不互相替代。

### APISIX 的核心概念（实验用它）

```
Route     路由：匹配 uri/host/method，绑定 upstream 与插件
Upstream  上游：后端节点列表加负载均衡算法加健康检查
Plugin    插件：限流、鉴权、改写、缓存、可观测，挂在 route 上
Consumer  调用方身份：给 key-auth/jwt 授权用
Service   一组 route 的公共上游（可选）
```

选 APISIX 做实验，因为它声明式可写进 Git、插件热加载、原生支持 etcd 做配置存储，和配置即代码的思路一致。

### 灰度权重与健康检查口径

灰度靠权重分流：upstream nodes 上的权重或 weight 插件决定新老版本流量比例。健康检查分主动与被动，主动按独立路径定时探测，被动按连续错误判定摘除。健康检查路径要独立于业务鉴权，避免鉴权失败被误判成后端挂掉；权重写错层级会导致灰度不生效。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 注册中心 | 登记实例地址与元数据，处理健康摘除 |
| 服务发现 | 客户端或负载均衡获取可用实例列表 |
| 心跳续约 | 实例定期上报存活，超时未续被摘除 |
| 阈值保护 | 健康实例比例过低时不再摘除 |
| API 网关 | 南北向统一入口，承载治理规则 |
| 路由 | 按 host/path/header 选后端 |
| 限流 | 按维度限制单位时间请求量 |
| Upstream | 后端节点列表加均衡算法加健康检查 |
| 南北向 | 外部到内部的入口流量 |
| 东西向 | 服务之间的内部调用 |

合格服务架构与混用组件的差别在发现模型、注册续约、治理入口、限流维度、健康检查：

- 合格：注册带元数据与命名空间，心跳留足周期配阈值保护，网关承载鉴权限流观测，限流按用户租户接口维度，上游有独立健康检查。
- 不合格：注册中心当配置中心，心跳太短抖动全摘，网关只转发不治理，限流只按 IP，不做上游健康检查。

**底线：注册中心解决地址会变，网关解决入口统一；三种发现模型按生态选择；注册靠心跳续约加阈值保护；网关五层职责是治理入口；南北向走网关、东西向走 mesh；限流别只按 IP；上游健康检查要独立路径。**

## 二、动手：Nacos 与 APISIX

1. 起 Nacos 单机：

```bash
docker run -d --name nacos -p 8848:8848 -p 9848:9848 \
  -e MODE=standalone \
  -e NACOS_AUTH_ENABLE=true \
  -e NACOS_AUTH_TOKEN=SecretKey012345678901234567890123456789012345678901234567890123456789 \
  -e NACOS_AUTH_IDENTITY_KEY=serverIdentity \
  -e NACOS_AUTH_IDENTITY_VALUE=security \
  nacos/nacos-server:v2.3.2
```

2. 注册实例并查询列表：

```bash
curl -X POST 'http://127.0.0.1:8848/nacos/v1/ns/instance' \
  -d 'serviceName=demo-api&ip=10.0.0.21&port=8080&ephemeral=true'

curl 'http://127.0.0.1:8848/nacos/v1/ns/instance/list?serviceName=demo-api'
# 预期：hosts 列表返回注册实例；停掉心跳约 15 秒后列表变空即摘除
```

3. 起 etcd 与 APISIX：

```bash
docker run -d --name etcd -p 2379:2379 \
  quay.io/coreos/etcd:v3.5.11 /usr/local/bin/etcd \
  --advertise-client-urls=http://0.0.0.0:2379 \
  --listen-client-urls=http://0.0.0.0:2379

docker run -d --name apisix --network host \
  -e APISIX_ETCD_HOST=127.0.0.1:2379 \
  apache/apisix:3.9.1-debian
```

4. 建带限流与鉴权的路由：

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

5. 验证限流生效：

```bash
for i in $(seq 1 120); do curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:9080/api/ping; done | sort | uniq -c
# 预期：前 100 次 200，之后出现 429；响应头带 X-RateLimit 相关字段
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 实例列表为空但服务在跑 | 心跳未续约，或命名空间分组不一致 | 注册参数与 beat 日志 |
| 新实例上线被立刻摘除 | 健康检查未通过 | 实例 health 路径与网关 checks 配置 |
| 网关 429 大面积出现 | 限流 key 选得太粗，都在 NAT 后 | key_type 与真实来源 IP |
| 灰度不生效 | 权重写在错误层级 | upstream nodes 权重或 weight 插件 |
| 502 但后端正常 | 健康检查路径写错或端口写错 | checks.active.http_path 与节点端口 |
| 配置改了不生效 | 写到本地文件而非 etcd，未 reload | 配置源与 apisix reload 状态 |
| 客户端反复轮询注册中心 | 未订阅推送，靠定时拉取列表 | 订阅机制与变更通知是否接入 |

## 四、五个坑

1. **注册中心当配置中心用**
   现象：配置改动靠重启实例生效。
   原因：把注册与配置混在一起，变更不走配置下发。
   怎么避免：配置用专门配置中心或配置文件版本管理，注册中心只管实例登记。

2. **心跳间隔太短**
   现象：网络抖一下就全量摘除，反而制造故障。
   原因：心跳与超时周期设得过小，无抖动余量。
   怎么避免：心跳间隔留足健康检查周期倍数，配阈值保护。

3. **网关只做转发不做治理**
   现象：多了一跳，鉴权限流观测一处都没落。
   原因：网关只配路由，没挂治理插件。
   怎么避免：把鉴权、限流、观测规则收敛到网关统一管理。

4. **限流只按 IP**
   现象：公司出口一个 IP，一人打满所有人被限。
   原因：限流 key 选成 remote_addr，未区分用户或租户。
   怎么避免：按用户、租户、接口分维度选限流 key。

5. **不做上游健康检查**
   现象：后端挂了网关还往里打，错误率被放大。
   原因：upstream 未配主动被动健康检查。
   怎么避免：配独立健康检查路径，摘除异常节点再分流。

## 五、检查清单

```
[ ] 服务注册带明确 namespace、group、version，避免同名冲突
[ ] 心跳间隔留足健康检查周期倍数，且配阈值保护
[ ] 网关路由声明式管理进 Git，改配置有 review
[ ] 限流按用户、租户、接口分维度，不只按 IP
[ ] 上游健康检查有独立路径，不依赖业务鉴权
[ ] 网关透传 trace id，日志能与后端串起来
[ ] 能分清南北向走网关、东西向走 mesh 的边界
[ ] 知道临时实例靠心跳续约，永久实例由注册中心持久化
[ ] 灰度权重写在 upstream 或 weight 插件正确层级
[ ] 有练习环境，敢起 Nacos 与 APISIX 验证注册摘除与限流
```
