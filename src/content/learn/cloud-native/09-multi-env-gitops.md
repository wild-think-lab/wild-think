---
title: 第 9 章 · 多环境与多集群：Argo CD 怎么管
module: 进阶篇
summary: 对比三种环境隔离方式，掌握批量下发、基线加差异层、漂移检测与同步风险和项目权限。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「cloud-native」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

把多环境交付想成分批次备货：同一套基线配置，按开发、测试、生产套上不同参数，再分别推到对应集群；谁改了什么、哪套环境在跑哪个版本，都从仓库与控制器状态查到。本章讲 Argo CD 管多环境多集群的方案选择、差异层组织、批量下发与同步风险，CI 到 GitOps 的三段职责与渐进发布另有章节。

一句话定义：本章讲单实例多集群与多实例两方案、`kustomize` overlays 做环境差异、ApplicationSet 的目录/集群/矩阵 generator、`syncPolicy` 与 `selfHeal`/`prune` 的风险、环境间 promote 的 tag 策略与漂移告警。边界：不重复 CI 流水线职责与金丝雀蓝绿发布细节。

### 多环境管理要解决什么

环境差异集中在副本数、资源限额、域名、副本因子、配置参数与镜像版本；基线不变，差异按环境叠加。管理目标：一套模板维护多套配置，版本可追溯，环境间 promotion 有顺序，漂移能被发现。手工给每个环境复制一份清单会导致基线改动要改多处，容易漏改；用基线加差异层后，公共变更只改基线，环境参数留在各自 overlay。

### 单实例多集群 vs 多实例

单实例方案：一个 Argo CD 实例纳管多个集群，通过集群凭证下发配置，集中视图与权限管理；适合集群规模中等、团队集中。多实例方案：每个环境或集群一套 Argo CD，各自独立同步，隔离性强，但视图与配置分散、升级要逐套做。选择看安全隔离要求与运维成本：跨集群统一管控选单实例，强隔离或合规要求环境互不可见选多实例。多集群纳管前先打通控制器到各集群 API 的访问凭证。

### kustomize overlays 基线加差异层

`base` 放公共清单与默认参数，`overlays/<env>` 放该环境补丁：改副本数、镜像标签、配置值与域名。overlay 用 `patches` 或 `components` 覆盖基线字段，不复制整份清单。新增环境就是加一个 overlay 目录引用同一 base；基线修正自动带到所有环境。差异层只放环境特有项，公共配置不下沉到 overlay，避免两套事实来源。

### ApplicationSet 批量生成

ApplicationSet 按 generator 批量生成 Argo CD Application，避免逐环境手写应用。目录 generator 扫仓库目录为每个环境生成应用；集群 generator 按纳管集群列表生成；矩阵 generator 组合环境与集群维度。模板里用生成参数填目标集群、路径与镜像版本。批量下发后逐个核对应用状态，generator 规则改动会影响一批应用，先在小范围验证。

### syncPolicy 与 selfHeal/prune 风险

`syncPolicy` 控制自动同步行为：`automated.selfHeal` 发现线上漂移自动纠回，`prune` 清理不再被仓库声明的资源。两者便利但有风险：selfHeal 可能冲掉紧急手工修复，prune 会删掉仓库里已移除但线上仍需保留的资源。生产环境可先关自动同步保留人工确认，或开启 selfHeal 但关闭 prune；删除类变更单独走评审。启用前看清应用包含哪些资源，避免误删数据库或有状态对象。

### promote tag 策略与漂移告警

环境间 promotion 按版本顺序：开发验证通过的镜像 tag 或 digest 提升到测试，再到生产。tag 与 digest 记录在仓库配置里，环境当前版本可追溯；避免测试与生产指向同一可变 `latest`。漂移指线上被手工改动与仓库不一致，Argo CD 检测 OutOfSync 并告警；告警按环境分级，生产漂移立即通知，离线环境汇总处理。定期复核同步历史，确认纠回动作没有覆盖未登记的必要变更。

## 二、动手：把多环境部署收进 Git 统一管理

1. 组织 base 与 overlay 目录：

公共清单进 base，环境参数进 overlays，互不复制整份清单。

```text
# 仓库结构
# base/            Deployment、Service、ConfigMap 公共清单
# overlays/dev/    副本 1、开发域名与配置补丁
# overlays/test/   副本 2、测试参数
# overlays/prod/  副本 3、生产域名与限额补丁
```

```bash
kustomize build overlays/prod
# 预期：渲染出生产合并后的清单；核对基线被正确带入
```

2. 配 ApplicationSet 按目录生成应用：

目录 generator 为每个 overlay 生成一个 Application。

```yaml
# applicationset.yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata: { name: env-apps }
spec:
  generators:
  - directories:
      path: overlays/*
  template:
    metadata: { name: '{{ path.basename }}-app' }
    spec:
      source:
        repoURL: https://repo.example.com/gitops
        path: '{{ path }}'
      destination:
        server: https://cluster-api
        namespace: app
```

```bash
kubectl apply -f applicationset.yaml
kubectl get applications -n argocd
# 预期：dev/test/prod 应用逐个生成并开始同步
```

3. 核对同步策略与删除保护：

按环境决定 selfHeal 与 prune 开关，生产先保守。

```yaml
# Application syncPolicy 片段
syncPolicy:
  automated:
    selfHeal: true
    prune: false
```

```bash
kubectl get application prod-app -n argocd -o jsonpath='{.spec.syncPolicy}'
# 预期：生产开启 selfHeal、关闭 prune；删除资源走单独评审
```

prune 开启前清点应用资源，确认不会误删有状态对象与外部依赖。

4. 管理版本 promote：

镜像 digest 写进对应 overlay 配置，环境按顺序提升版本。

```text
# promote 顺序
# dev 验证通过 -> digest 写入 test overlay -> 测试通过 -> 写入 prod overlay
# 仓库提交记录可追溯每个环境当前版本
```

```bash
argocd app history prod-app
# 预期：同步历史列出配置版本与镜像变更，可指回上一版本
```

5. 接漂移告警并复核：

OutOfSync 状态按环境分级通知，定期回看纠回记录。

```bash
argocd app list
# 预期：Synced 为正常；OutOfSync 列出漂移应用，核对是误改还是未提交变更
```

漂移先区分预期变更与误改；紧急修复补提交回仓库后再让同步承认。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 基线改动要逐环境改多处 | 差异层复制了整份清单 | 检查 base 与 overlay 划分，公共项收进 base |
| 单实例看不到某集群应用 | 集群凭证未纳管或 API 不通 | 核对集群注册与控制器到集群 API 的连通性 |
| ApplicationSet 批量生成错一批 | generator 规则或模板参数错 | 先小目录验证模板，核对 path/集群参数替换 |
| 手工修复被自动冲掉 | selfHeal 开启且未先评审 | 看同步策略，紧急修复先补提交再纠回 |
| 仓库移除的资源被 prune 误删 | prune 开启且清单未保护 | 清点应用资源，生产关闭 prune 或加保留注解 |
| 环境版本对不上追溯不清 | 用可变 latest tag 无 digest 记录 | 核对 overlay 镜像 digest，promote 按版本留痕 |
| 漂移告警一直不出现 | 控制器未检测 OutOfSync 或告警未接 | 查应用同步状态与告警通道配置 |

## 四、五个坑

1. **每个环境复制一份完整清单**
   现象：基线改一处要改多份，漏改导致环境不一致。
   原因：没有基线加差异层，环境配置各自成副本。
   怎么避免：公共项进 base，overlay 只放环境补丁。

2. **生产直接开 prune 自动删除**
   现象：仓库移除条目后，线上有状态或外部依赖被一并清理。
   原因：prune 不加区分地回收未声明资源。
   怎么避免：生产先关 prune，删除变更单独评审，必要资源加保留注解。

3. **ApplicationSet 规则未验证就全量铺开**
   现象：生成参数错误影响一批环境应用。
   原因：generator 模板直接对全部目录生效。
   怎么避免：先在单目录验证模板，确认参数替换后再批量。

4. **环境间用 latest 可变标签**
   现象：说不清某环境跑的是哪份构建，回滚找不到版本。
   原因：镜像 tag 可变，未登记 digest。
   怎么避免：配置写 digest，promote 顺序与提交记录可追溯。

5. **漂移只纠回不核查原因**
   现象：误改被覆盖，真正的问题反复出现。
   原因：selfHeal 自动处理，缺少漂移原因复核。
   怎么避免：漂移先判预期变更还是误改，紧急修复补提交后再同步。

## 五、检查清单

```text
[ ] 公共配置在 base，环境差异在 overlay，无整份清单复制
[ ] 单实例多集群或多实例方案按隔离要求与运维成本选定
[ ] 多集群纳管前打通控制器到各集群 API 的凭证与网络
[ ] ApplicationSet generator 规则先小范围验证再批量生成
[ ] 应用按环境列出，dev/test/prod 同步状态逐个核对
[ ] syncPolicy 的 selfHeal、prune 按环境风险分级开关
[ ] 生产 prune 保守，删除资源走单独评审与保留保护
[ ] 镜像 digest 写进 overlay，promote 顺序与提交记录可追溯
[ ] OutOfSync 漂移按环境分级告警，紧急修复先补提交
[ ] 定期复核同步历史，确认纠回未覆盖必要变更
```
