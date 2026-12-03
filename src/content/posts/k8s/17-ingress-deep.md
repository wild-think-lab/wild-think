---
title: Ingress 规模化：上千域名、证书与配置分发
description: 当 Ingress 规则从几十条涨到上千条，单 controller 的 reload 成本、证书管理与配置一致性都会成为瓶颈。看 controller 分片、cert-manager 证书自动化、GitOps 配置分发、金丝雀注解的能力边界，以及迁向 Gateway API 的时机。
date: 2024-09-24
tags: [Kubernetes,部署,Nginx]
---

### 起因：几百条路由规则塞进一个 controller，改一条就全量 reload

早期一个集群跑一两个 Ingress controller，规则写在 Ingress 对象里，改一条发布一条，一切正常。规模上来后，几十个团队、上千个域名挤进同一套 Ingress：任何一条规则变更都会触发 controller 重新生成并 reload 整套配置，规则越多 reload 越慢、抖动窗口越长；证书过期、重复签发、配置散落各处手工改，问题接连出现。Ingress 在小规模下是"声明几条路由"，到规模化阶段要回答的是**隔离、证书自动化与配置一致性**这组工程问题。

### Ingress 数量爆炸后的 reload 成本

ingress-nginx 这类控制器监听集群内所有匹配的 Ingress 对象，规则变化后合并生成一份 Nginx 配置再加载。对象数量少的时候 reload 无感；对象上千之后，配置体积变大、生成与校验耗时增加，频繁变更时 reload 互相叠加，可能出现短暂的配置不一致或延迟。

```bash
# 先看集群里 Ingress 对象规模与 controller 状态
kubectl get ingress -A | wc -l
kubectl get pods -n ingress-nginx
kubectl logs -n ingress-nginx deploy/ingress-nginx-controller --tail=100 | grep -i reload
```

排查时关注 reload 频率、单次耗时与 controller 资源占用。如果配置变更不频繁，reload 成本可以接受；如果规则随发布高频变动，就需要考虑分片与隔离，而不是继续往单 controller 堆规则。

### 按 namespace 与团队拆分，controller 分片

单 controller 承担所有团队的规则，风险集中：一个团队的配置错误可能影响全局，变更也互相干扰。规模化的做法是按团队、环境或业务域拆分 controller，用 IngressClass 与 `--ingress-class` 把不同 Ingress 对象绑定到不同控制器：

```yaml
apiVersion: networking.k8s.io/v1
kind: IngressClass
metadata:
  name: web-team
spec:
  controller: k8s.io/ingress-nginx
```

控制器启动参数通过 `--ingress-class`（或等价的 class 选择配置，具体以所用 controller 版本文档为准）只认领对应 class 的 Ingress。

| 拆分维度 | 做法 | 收益与代价 |
| --- | --- | --- |
| 按团队 | 每团队独立 controller 与 IngressClass | 配置隔离、故障互不影响，副本与资源开销增加 |
| 按环境 | 生产、测试各一套 controller | 变更互不干扰，跨环境规则需同步维护 |
| 按业务域 | 核心交易与一般业务分开 | 核心链路资源优先，集群数量变多 |
| 按流量规模 | 大流量域名单独控制器 | 大流量抖动不挤压小服务，调度更复杂 |

分片越多，运维成本越高；拆分粒度要和团队规模、故障影响面匹配，不是拆得越细越好。

### 证书自动化：cert-manager 与 issuer、速率限制

域名上千后，手工申请、续期证书不可行，需要证书自动化。常见方案是 cert-manager：通过 `Issuer`（命名空间级）或 `ClusterIssuer`（集群级）对接 ACME 服务签发证书，Ingress 上注解开启自动签发，证书到期前自动续期。

```yaml
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: letsencrypt-prod
spec:
  acme:
    server: https://acme-v02.api.letsencrypt.org/directory
    email: ops@example.com
    solvers:
    - http01:
        ingress:
          class: nginx
```

要注意证书签发有 CA 侧速率限制（例如同一注册域名下每周证书数、重复证书数都有上限，具体数值以对应 CA 官方策略为准）。批量上域名或通配符证书时提前规划，避免撞上限导致签发排队；同时监控证书剩余有效期与签发失败事件，过期前留出重试窗口。

### 配置分发：GitOps 让规则可追溯

规模化后最大的隐患是配置漂移：线上 Ingress 被 `kubectl edit` 直接改过，仓库里的版本对不上，下次发布又被覆盖回去。把所有 Ingress、IngressClass、证书与 controller 配置纳入 Git 管理，由 GitOps 工具按集群同步，线上状态以仓库为准。

```text
仓库目录（示例）
clusters/prod/ingress/web-team/ingresses/*.yaml
clusters/prod/ingress/web-team/issuer.yaml
```

每条路由变更走 PR 评审，diff 可见；controller 副本数、ConfigMap、HPA 等同样入库。排障时先看仓库最近变更，再对照集群实际对象，避免在"谁改过线上"上反复猜。

### 灰度与金丝雀：annotations 的能力边界

ingress-nginx 支持通过注解做金丝雀分流：在与主 Ingress 同 host/path 的额外 Ingress 上打 `canary` 注解，按权重或头部把一部分流量引到新版本。这套机制在小范围灰度时好用，但要清楚它的边界：分流能力依赖 controller 私有注解，换控制器可能失效；权重、header 匹配等行为随版本变化；复杂的流量编排（按用户分组、多版本逐步放量、跨服务灰度）单靠 Ingress 注解会越来越难维护。

```yaml
metadata:
  annotations:
    nginx.ingress.kubernetes.io/canary: "true"
    nginx.ingress.kubernetes.io/canary-weight: "10"
```

超出注解能力的灰度需求，应评估专用灰度组件或服务层流量管理，而不是在 Ingress 上堆叠注解。

### 什么时候该迁向 Gateway API

Ingress 的注解本质是各 controller 私有约定，能力扩展靠注解堆积；Gateway API 把路由匹配、流量拆分、跨命名空间引用等能力标准化。迁移时机大致是：新团队新集群、需要标准化多控制器能力、Ingress 注解已经难以表达流量规则时，可优先评估 Gateway API；存量成熟的 ingress-nginx 体系继续运行没有问题，不必为迁而迁。迁移前先确认所用 controller 对 Gateway API 的支持程度与现有注解能力的对应关系。

### 本章要点

- Ingress 规模上千后，单 controller 的配置生成与 reload 成本会成为瓶颈，先观测 reload 频率与耗时再决定是否拆分。
- 用 IngressClass 与 `--ingress-class` 按团队、环境或业务域分片 controller，隔离故障与变更，但要控制分片数量带来的运维成本。
- 证书交给 cert-manager 自动签发与续期，注意 CA 侧速率限制，监控有效期与签发失败。
- 全部路由与控制器配置入库走 GitOps，杜绝线上手工改动造成配置漂移。
- 金丝雀注解适合小范围灰度，复杂流量编排超出其边界，私有注解换控制器可能失效。
- Gateway API 适合新集群与标准化诉求，存量 ingress-nginx 可平稳保留，迁移前先核对控制器支持度。
