---
title: GitOps 的漂移检测：集群被手改之后怎么发现与收敛
description: 漂移来源、argocd app diff 与 kubectl diff 的比对口径、OutOfSync 告警、selfHeal 与手动审批取舍、IgnoreDifferences 正确用法。
date: 2024-07-07
tags: [Kubernetes,CI/CD,部署]
---

### 起因：凌晨 kubectl scale 救了场，第二天没人回收

一次线上抖动，值班同事临时 `kubectl scale` 把副本从 3 调到 6，压过了高峰；第二天没人记得回收，副本一直停在 6。几周后做资源盘点才发现，集群里不少配置和 Git 仓库对不上：有的是手动 edit 改了限流参数，有的是 Webhook 注入了 sidecar。GitOps 不等于集群从此不会被手改，关键是漂移要能被发现、被归因、被收敛。

### 漂移从哪来：四类常见来源

| 漂移类型 | 典型来源 | 是否算人为改动 |
| --- | --- | --- |
| 手工编辑 | kubectl edit、kubectl scale、运维脚本直接 apply | 是，需要归因与回收 |
| 弹性伸缩 | HPA 按负载调整副本数 | 否，属于控制器预期行为 |
| 准入注入 | Mutating Webhook 注入 sidecar、环境变量、DNS 配置 | 部分，注入结果需声明或忽略 |
| 集群侧自愈 | 控制器重建 Pod、节点驱逐调度 | 否，属于正常调度 |

排查漂移先区分"控制器自己改的"和"人改的"：HPA、Deployment 控制器的副本变化有事件记录；`kubectl edit` 的改动在资源 annotations 与审计日志里留痕。注意边界：HPA 自动调副本不算漂移，但 `kubectl edit hpa` 改指标或副本上限，就是人为改动；定时运维脚本、手工 apply 的临时清单，同样要纳入归因范围。

### 比对手段：diff 与 OutOfSync 状态

ArgoCD 在每次同步周期把 Git 期望状态和集群实际状态对比，不一致就标记 OutOfSync；命令行可以直接看差异内容：

```bash
argocd app get api-prod
argocd app diff api-prod
# 不依赖 ArgoCD 时，用 kubectl diff 对比清单与集群现状
kubectl diff -f deploy/
```

`argocd app diff` 输出的是 live 与 desired 的字段级差异，适合判断改了什么；`kubectl diff` 在脱离 GitOps 工具链时做本地预演。同步周期、超时等参数以 ArgoCD 配置为准，不要凭印象写死。状态为 Unknown 先查仓库凭据和集群连通性，不要把连通问题当成配置漂移；Degraded 则是资源健康度问题，和配置漂移是两类信号。

### 告警：OutOfSync 要进告警链路

仅靠定时看面板发现漂移太晚。把 Application 的 OutOfSync、Degraded 状态接进告警，区分严重程度：参数类漂移先通知责任人确认；副本或副本数被手动抬高要尽快核实；长期处于 OutOfSync 又无人认领的应用，列入漂移治理清单。

告警不要只报"不一致"，要带上应用名、差异字段和最近一次同步时间，否则责任人还要自己进系统翻一遍。告警分组按应用或团队路由，避免一条漂移带出十几个重复通知；长期不处理的告警要定期清理，防止告警疲劳。

### 自动同步还是手动审批：按环境取舍

```yaml
syncPolicy:
  automated:
    prune: true
    selfHeal: true
```

- `selfHeal: true`：集群被手改后自动纠回 Git 状态，适合 dev/staging 这类环境，也适合漂移来源明确、误改代价低的应用。
- 生产环境更常见的做法是关闭自动自愈，保留手动审批：发现漂移后先确认改动原因，再决定是回收还是把变更补进 Git。

自动自愈的前提是 Git 仓库本身受保护、变更都经过评审；否则错误清单会被自动同步反复推到生产。`prune: true` 会删除 Git 里没有的资源，开启前先观察一段时间，避免误删。生产环境若保留自动同步，至少要配同步通知和回滚预案。

### 漂移治理流程：谁改的、为什么、怎么回收

发现一条漂移，按三步处理：

1. 归因：查审计日志、操作记录与提交历史，确认是谁、在什么场景下改的；临时救场的改动往往有对应的事故背景。归因前提是集群开了审计日志或云厂商操作记录，没留痕的漂移只能靠资源现状反推。
2. 定性：判断改动是应该回收（手改遗留）、应该沉淀回 Git（临时方案变成了实际配置），还是需要通过正式变更补登记。
3. 收敛：回收的改回 Git 状态；该沉淀的走 PR 更新清单；确属集群侧预期行为的，配置忽略规则，避免反复误报。

治理要落到责任人与周期：每月或每季度跑一次漂移清单，长期 OutOfSync 的应用逐个销号；回收与沉淀的结果要回填到 Git，形成闭环记录。

### IgnoreDifferences：该忽略什么，不该忽略什么

注入类差异如果每次同步都报，但属于准入 Webhook 的预期行为，可以在 Application 上配置忽略：

```yaml
spec:
  ignoreDifferences:
  - group: apps
    kind: Deployment
    jsonPointers:
    - /spec/template/spec/containers/0/env
```

规则要写具体到字段和容器，不要整段忽略某个资源类型。常见被注入的字段包括 sidecar 容器、initContainer、环境变量和 DNS 配置；配置前先确认该字段确实只由 Webhook 管理，应用自己也会改的字段不能进忽略清单。忽略范围过宽，真正的参数漂移会被一并藏掉，事后很难发现。

### 本章要点

- 漂移分人工改动、弹性伸缩、Webhook 注入、调度自愈四类，先归因再决定是否回收。
- `argocd app diff` 和 `kubectl diff` 是字段级比对的主要手段，OutOfSync 要接入告警并带上应用与差异信息。
- selfHeal 自动纠回适合低风险环境，生产通常先手动审批，确认原因再收敛。
- 漂移治理走归因、定性、收敛三步，临时方案要么回收要么补进 Git，结果回填 Git 闭环。
- IgnoreDifferences 只覆盖预期注入字段，粒度到 jsonPointer；整段忽略会掩盖真实漂移。
