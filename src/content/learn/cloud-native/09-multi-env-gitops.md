---
title: 第 9 章 · 多环境与多集群：Argo CD 怎么管
module: 进阶篇
summary: 对比三种环境隔离方式，掌握批量下发、基线加差异层、漂移检测与同步风险和项目权限。
minutes: 50
---

## 一、先弄懂它是什么

把多环境部署想成一套装修图纸分发给多套房子：图纸（Git 仓库）是唯一事实来源，每套房子（集群或命名空间）按自己那套施工图施工，监理（Argo CD）定期比对现场和图纸，不一致就标出来。改房子必须先改图纸，现场手改的部分迟早被监理发现并纠正，这样所有环境的状态都能追溯到一次提交。

一句话定义：GitOps 把集群期望状态写进版本库，由控制器把仓库内容同步到集群；Argo CD 用 Application 描述一个部署单元，用 ApplicationSet 按模板批量生成多个 Application。边界：GitOps 管的是集群内声明式资源，不替代镜像构建流水线；有状态数据、手工创建的外部资源不在它的自动管辖范围内。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| GitOps | 以 Git 仓库为期望状态来源，控制器负责把集群对齐到仓库内容 |
| Application | Argo CD 中对应一个部署单元的对象，指向仓库路径、目标集群与命名空间 |
| ApplicationSet | 按模板加生成器批量产出多个 Application，避免逐份复制粘贴 |
| generator | ApplicationSet 的生成器，按列表、目录、集群等规则展开成多份参数 |
| 基线 | 各环境共用的通用配置，放在基础目录里被各环境引用 |
| overlay | 环境差异化层，在基线之上覆盖副本数、镜像 tag、域名等环境特有值 |
| 漂移 | 集群实际状态偏离 Git 期望状态，可能来自手改或控制器未同步 |
| OutOfSync | Argo CD 检测到集群与仓库不一致时的状态标识 |
| selfHeal | 自动同步策略之一，检测到漂移就把集群改回 Git 中的状态 |
| prune | 自动同步时删除 Git 中已不存在、但集群里仍残留的资源 |
| Project | Argo CD 的项目隔离单元，限制可拉仓库、可部署目标与集群级资源 |

## 二、动手：把多环境部署收进 Git 统一管理

**Step 1｜先选环境隔离方式**

为什么：隔离强度决定误操作的爆炸半径，三种方式成本与稳妥程度不同，要按团队规模和环境重要性选。

```bash
kubectl get namespaces
# 预期：看到 dev、prod 等命名空间；同集群多命名空间是最轻的隔离方式
kubectl config get-contexts
# 预期：列出可访问的集群上下文；生产与预发各自独立集群是最稳的隔离方式
```

三种方式：命名空间隔离，同集群分 namespace，成本低，适合小团队与开发测试环境；独立集群隔离，生产与预发各跑一套，故障与权限互不串，适合生产环境；目录分层隔离，在仓库里按 `overlays/dev`、`overlays/prod` 分目录管理差异，配合前两种使用。测试和生产挤在同一集群时，至少要用 Project 把可部署目标限死，避免一次误操作影响生产。

偏差排查：同一集群里给生产命名空间配了过宽的权限，先回到 Project 收窄 destinations，而不是靠人记住别点错。

**Step 2｜组织基线加 overlay，写第一个 Application**

为什么：共用配置放基线，环境差异放 overlay，改通用项只动一处，改环境值只动对应目录，避免三份 YAML 互相复制后漂移。

```text
apps/app/
  base/            # 基线：Deployment、Service 通用定义
  overlays/
    dev/           # 开发环境：副本 1、测试镜像 tag
    prod/          # 生产环境：副本 3、正式镜像 tag
```

```yaml
# app-prod-application.yaml
# argoproj.io 是 Argo CD 的 API 组，不是网址
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata: { name: app-prod, namespace: argocd }
spec:
  project: app
  source:
    repoURL: https://git.example.com/org/deploy
    path: apps/app/overlays/prod
    targetRevision: main
  destination:
    server: https://192.0.2.20:6443
    namespace: app-prod
  syncPolicy:
    automated: { prune: false, selfHeal: false }
    syncOptions: [CreateNamespace=true]
```

```bash
kubectl apply -f app-prod-application.yaml
kubectl get application -n argocd
# 预期：列出 app-prod，SYNC STATUS 为 Synced 或 OutOfSync，HEALTH 为 Healthy 或异常
```

偏差排查：Application 一直 Missing 或报仓库不可达，先核对 repoURL、targetRevision 与仓库凭据；路径写错时 describe 的 Conditions 段会写 path 不存在。

**Step 3｜用 ApplicationSet 加生成器批量下发**

为什么：每个环境复制一份 Application，改一处要改多份，迟早漏改；ApplicationSet 用一份模板按生成器参数展开，新增环境只加一条元素。

```yaml
# app-appset.yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata: { name: app, namespace: argocd }
spec:
  generators:
  - list:
      elements:
      - { env: dev, server: https://kubernetes.default.svc, ns: app-dev }
      - { env: prod, server: https://192.0.2.20:6443, ns: app-prod }
  template:
    metadata: { name: 'app-{{env}}' }
    spec:
      project: app
      source:
        repoURL: https://git.example.com/org/deploy
        path: 'apps/app/overlays/{{env}}'
        targetRevision: main
      destination: { server: '{{server}}', namespace: '{{ns}}' }
```

```bash
kubectl get applicationset -n argocd
# 预期：看到 app 模板；再 get applications 应出现 app-dev、app-prod 两份生成结果
```

偏差排查：生成出的 Application 缺参数，核对 generator 元素里的键名与模板占位符是否一致；多集群场景下控制器要先把目标集群凭据登记进来，否则 destination 连不上。

**Step 4｜读同步状态，识别漂移并手动对齐**

为什么：OutOfSync 是控制器发现"现场和图纸不一致"的信号，先分清是仓库新提交还没同步，还是集群被手改，再决定对齐方向。

```bash
kubectl get application app-prod -n argocd
# 预期：SYNC STATUS 显示 Synced 或 OutOfSync；OutOfSync 表示期望与实际有差异
kubectl describe application app-prod -n argocd
# 预期：Conditions 与 Resources 段列出哪些资源偏离了 Git 中的定义
```

漂移来源：仓库有新提交尚未同步；有人在集群里直接改了资源；控制器没连上指标或同步失败。关键环境先手动同步：确认仓库变更经过评审后再执行同步，不要看到 OutOfSync 就立刻自动对齐。

偏差排查：同步后仍 OutOfSync，核对是否有资源由其他控制器管理、或存在字段被集群侧默认值改写；这类差异要先判断以哪一侧为准。

**Step 5｜评估自动同步风险，配项目级权限**

为什么：automated、selfHeal、prune 三个开关各有删除或覆盖风险，生产环境要按评审流程取舍；Project 把"能部署到哪、能拉哪个仓库"限死，避免一个账号通配全集群。

```yaml
# app-project.yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata: { name: app, namespace: argocd }
spec:
  sourceRepos: ['https://git.example.com/org/deploy']
  destinations:
  - { namespace: 'app-*', server: '*' }
  clusterResourceWhitelist: []
```

```bash
kubectl apply -f app-project.yaml
kubectl describe appproject app -n argocd
# 预期：sourceRepos、destinations、集群资源白名单与模板一致
```

风险边界：automated 会把仓库变更直接同步，生产应配合仓库分支保护与 PR 评审；selfHeal 会把人工紧急修复改回 Git 状态，排障期间可能需要临时关闭；prune 会删掉 Git 里没登记的残留资源，手工建的 PVC、ConfigMap 可能被误删。Project 层用 sourceRepos 限定仓库、destinations 限定命名空间与集群、clusterResourceWhitelist 收紧集群级资源，不要用通配放开全部目标。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Application 一直 OutOfSync | 仓库新提交未同步，或集群被手改 | describe Application 的 Conditions 与偏离资源清单 |
| 控制器报仓库不可达 | repoURL 写错、凭据缺失或分支名不对 | 核对仓库地址、targetRevision 与仓库拉取凭据 |
| ApplicationSet 只生成了部分环境 | generator 元素缺键，或目标集群未登记 | 核对 list 元素键名与模板占位符；查集群连接凭据 |
| 同步后某资源又变回旧值 | selfHeal 把手工改动对齐回 Git | 确认该资源期望以仓库为准；排障期临时关闭 selfHeal |
| prune 后手工建的资源消失 | 残留资源未登记进 Git 被一并删除 | 查 prune 日志与资源归属；外部持久资源先移出自动管辖 |
| 某账号能部署到任意命名空间 | Project 未收窄 destinations 与 sourceRepos | describe AppProject，核对目标命名空间与仓库白名单 |
| 生产环境被未评审变更直接部署 | automated 未配合分支保护与审批 | 查仓库分支保护规则；评估生产改手动同步或加审批闸门 |

## 四、五个坑

1. **三份 Application 逐份复制粘贴**：dev、test、prod 各写一份 YAML，改路径、改上限时容易只改两处。错了会怎样：环境间配置悄悄分叉，出问题时说清第三份为什么不同要翻半天。用 ApplicationSet 模板加生成器，新增环境只加一条参数元素。
2. **把基线和环境差异混在一份 YAML**：通用定义和生产专属值写在同一处，改副本数会牵动开发环境。错了会怎样：基线一改全环境跟着变，环境特有值无处安放。基线放共用目录，差异用 overlay 覆盖，变更时知道动的是哪一层。
3. **生产直接开 automated 加 selfHeal 加 prune**：三个开关叠在一起，未评审提交会自动上线，人工抢修被自动改回，残留资源被删除。错了会怎样：一次误提交或一次紧急手改直接变成生产事故。生产先手动同步或加审批，selfHeal 与 prune 按资源类型逐项评估，打开前确认 Git 已登记所有在用资源。
4. **以为 GitOps 会自动管好有状态数据**：GitOps 同步的是声明式工作负载，数据库里的业务数据、手工绑定的外部卷不在版本库描述范围内。错了会怎样：prune 或重新同步时误判外部资源，数据面没有得到同等保护。有状态资源单独做备份与归属标注，不放进自动删除范围。
5. **Project 用通配放开全部目标**：destinations 写 `*`、sourceRepos 写全部仓库，等于没有边界。错了会怎样：任一部署账号都能把内容推到生产命名空间，GitOps 的隔离承诺落空。按应用划分 Project，限定仓库前缀、命名空间前缀与允许的集群，定期审计谁能部署到哪。

## 五、检查清单

```text
[ ] 能说清命名空间、独立集群、目录分层三种隔离方式的成本与适用场景
[ ] 会按基线加 overlay 组织仓库目录，区分共用配置与环境差异
[ ] 会写 Application 指向仓库路径、目标集群与命名空间
[ ] 会用 ApplicationSet 加 list 生成器批量生成多份 Application
[ ] 能读懂 Synced 与 OutOfSync，分清未同步的仓库变更和集群手改漂移
[ ] 知道 automated、selfHeal、prune 各自覆盖或删除的风险，生产按评审流程取舍
[ ] 会用 AppProject 限定可拉仓库、可部署命名空间与集群级资源
[ ] 练习目录里保留基线目录、overlay 目录与一份 ApplicationSet 模板副本
```
