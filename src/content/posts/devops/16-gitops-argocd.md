---
title: GitOps 的漂移检测：集群被手改之后怎么发现与收敛
description: ArgoCD：应用声明，同步策略与自愈，App of Apps 组织，diff 判读，以及集群漂移的发现与收敛。
date: 2024-07-07
tags: [Kubernetes,CI/CD,部署]
---

### 起因：集群里被手工改了配置，Git 里却还是旧版本

有人应急直接在集群改了副本数或配置，Git 没同步，时间一长实际状态和声明脱节，下次部署覆盖手工改动，出问题说不清谁改的。GitOps 让集群对齐 Git 声明，ArgoCD 持续比对同步。本篇不展开 Helm 模板和发布流程，聚焦 ArgoCD：Application 怎么声明，sync 策略与 self-heal 怎么配，App of Apps 怎么组织，app diff 怎么判读，以及漂移怎么发现、该不该自动收敛。

### Application：声明要同步什么

ArgoCD 用 Application 资源描述一个应用：源是哪个 Git 仓库路径、目标集群和命名空间、同步周期。Application 本身可以放在集群里，也可以用 Git 管理，体现声明式一致。

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: order-service
  namespace: argocd
spec:
  source:
    repoURL: https://git.example.com/platform.git
    path: overlays/prod
    targetRevision: main
  destination:
    server: https://kubernetes.default.svc
    namespace: order
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
```

源路径可以是纯 YAML、Helm 或 Kustomize 目录；目标 server 指向哪个集群，namespace 决定部署位置。每个应用对应一组可部署资源，命名清晰便于按团队或环境拆分。Application 的目标版本（targetRevision）跟踪分支或标签，变更通过合并进 Git 触发，而不是直接推集群。

### sync 策略与 self-heal：自动还是人工审批

同步策略决定发现差异后怎么处理。`automated` 开启自动同步，`prune` 清理仓库里已删除的资源，`selfHeal` 在集群被手改后自动回对齐 Git。自动收敛省事，但生产上要权衡：关键应用允许人工审批，避免错误声明被自动推到集群。

```yaml
syncPolicy:
  automated:
    prune: true       # 仓库删除的资源，集群侧一并清理
    selfHeal: true   # 检测到漂移自动恢复到 Git 声明
    allowEmpty: false
  syncOptions:
    - CreateNamespace=true
```

selfHeal 适合配置稳定、声明可信的应用；变更频繁或需要人工把关的环境，关闭自动同步，保留 OutOfSync 告警后手工执行。prune 有删除风险，开启前确认仓库里的资源清单完整，避免把仍在用的资源清掉。同步选项控制命名空间创建、钩子执行等行为。策略按环境分级：测试环境自动收敛，生产环境审批后同步。

### App of Apps：用一个应用管理一组应用

应用数量多了，逐个维护 Application 繁琐。App of Apps 模式用一个根 Application 指向存放各 Application 清单的目录，由它同步出所有子应用，新增业务只需在目录里加清单，根应用自动纳管。

```text
gitops/
  root/          # 根 Application 指向此目录
    app-order.yaml
    app-payment.yaml
    app-portal.yaml
```

根应用只管理 Application 定义，子应用各自同步自己的工作负载。层级清晰后，按团队、环境、命名空间划分目录。注意层级依赖：根应用没起来，子应用不会被纳管；子应用故障不影响其他组。新增应用先在仓库加清单，观察根应用是否正确生成子 Application，再配置子应用的同步策略。App of Apps 让批量纳管和权限分级更自然，但也要避免一层套一层过深。

### app diff：差异怎么判读

`argocd app diff` 对比 Git 声明与集群实际状态，输出哪些字段不一致。判读时先分清差异来源：是预期内的待发布变更，还是集群被手改的漂移；差异字段是副本数、镜像标签，还是标签、注解这类辅助信息。

```bash
# 查看应用当前状态与同步结果
argocd app get order-service

# 对比 Git 声明与集群实际差异
argocd app diff order-service
```

diff 输出按资源分组，标明字段在两侧的值。镜像标签差异对应待发布版本；副本数或配置被改且 Git 未记录，属于漂移。辅助字段（如自动注入的标签、边车）可能由控制器补充，这类预期差异可用 IgnoreDifferences 忽略，避免误报。确认是漂移后，决定回 Git 补记录还是回滚集群；不要在集群侧直接长期保留脱离声明的改动。

### 漂移发现与收敛取舍

漂移来源主要有三种：应急手工改集群、控制器或操作员写入了 Git 未声明的字段、部署工具绕过 Git 直接 apply。ArgoCD 定期比对把这些标为 OutOfSync，配合告警通知负责人。

| 漂移情形 | 处理方式 | 收敛策略 |
| --- | --- | --- |
| 应急手工改副本/配置 | 先确认改动是否合理 | 合理则回写 Git，不合理则回滚集群 |
| 控制器自动补充字段 | 属预期副作用 | 配置 IgnoreDifferences 忽略 |
| 绕过 Git 直接发布 | 流程违规 | 回收直连权限，变更走仓库 |
| 仓库声明错误 | 待发布差异 | 评审后正常同步 |

收敛不是一律自动回滚：手工改动可能是临时应急，先评估是否应沉淀进 Git。长期脱离声明的集群状态是隐患，下次同步会被覆盖。建立流程约束：所有变更进 Git，集群直连权限收敛；漂移告警有人认领，定期回顾 OutOfSync 应用。IgnoreDifferences 只用于明确预期的自动字段，不能拿来掩盖未声明的手工改动。

### 常见误配与落地边界

GitOps 落地常见问题是把 ArgoCD 当普通部署工具，忽略声明一致和流程约束。下面几类误配要避开。

常见误配要避开：生产全开 selfHeal 会让错误声明自动覆盖集群，应分级审批、关键应用人工同步；prune 误开会清掉未纳入清单的资源，开启前先核对清单完整度；直连集群权限不收会让漂移持续发生，变更走 Git 并限制手工 apply；忽略差异配得过宽会掩盖真实漂移，IgnoreDifferences 仅限预期字段；应用清单散乱会让纳管困难、权限不清，用 App of Apps 按环境和团队分目录组织。

ArgoCD 解决的是"持续对齐声明"，不替代发布评审、配置基线和密钥管理；敏感配置用专门的密钥管理，不进普通仓库。落地时先梳理哪些应用纳入 GitOps，逐步迁移，每批确认 diff 可解释、同步可回滚。


Application 声明里要写清仓库地址、路径、目标集群和目标命名空间，sync 策略决定自动还是手动同步；self-heal 开启后集群被手改会被自动回写，生产环境要分级审批，关键应用保留人工确认。app diff 同时展示声明与集群实况的差异，控制器自动补的默认字段属预期副作用，可用 IgnoreDifferences 限定忽略范围。App of Apps 用一个根应用纳管各子应用，按环境和团队分目录，权限边界更清楚；漂移告警要区分应急手工改动、自动补充字段和违规直连发布，分别走回写、忽略和回收流程。

### 本章要点

- Application 声明源仓库路径、目标集群命名空间和版本，变更通过 Git 合并触发而非直推集群。
- 自动同步、prune、selfHeal 按环境分级，生产关键应用保留人工审批，prune 开启前核对清单完整。
- App of Apps 用根应用纳管子应用清单，按环境团队分目录，注意层级依赖与新增纳管流程。
- app diff 先区分待发布变更与手工漂移，预期自动注入字段用 IgnoreDifferences 忽略。
- 漂移先评估合理性再回写 Git 或回滚集群，收敛绕过 Git 的发布，回收直连权限。
- GitOps 不替代评审、基线与密钥管理，先纳管可信应用，逐步迁移并保证 diff 可解释、可回滚。