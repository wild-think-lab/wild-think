---
title: 第 19 章 · Operator：把运维知识写成控制器代码
module: 进阶篇
summary: 读懂 CRD、reconcile 循环与删除保护，判断何时才值得自研控制器。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **集群**：有一个能用的集群（本地 kind / minikube，或云上托管 K8s），`kubectl get nodes` 能看到 `Ready`
- **kubectl**：已配置好 context，`kubectl config current-context` 有输出
- **前置章节**：[第 1 章](/wild-think/learn/kubernetes/01-what-is-kubernetes/) 已用 kind 起过集群

**还没有集群？** 两种方式：

- **本机（推荐练习）**：装 Docker 后 `kind create cluster --name lab`，5 分钟起一个。
- **云上**：用云厂商托管 K8s，把 kubeconfig 放到 `~/.kube/config`。

> 本章命令在 kind 单节点集群上验证；多节点集群的差异会在小节里注明。

## 一、先弄懂它是什么

Operator 像把老师傅的运维经验写成一个一直值班的学徒：你只交代一句要三个数据库副本、每天备份，学徒就不断对照现状和要求，自动补齐副本、做备份、处理主从切换；下线时先把收尾做完再离场。Operator 是 CRD（声明一种自定义对象）加 Controller（监听这类对象，把实际状态持续收敛到期望状态）再加领域运维知识的组合。本章聚焦控制器模型、reconcile 原则、finalizer 与选型边界；普通无状态应用用 Deployment 就够，并不是什么服务都要套 Operator。

### 声明式 API 与 Operator 模型

声明式 API 让使用者在 spec 写期望状态，而不是下发命令步骤；控制器持续把实际状态拉回期望状态。Operator 在这套模型上叠加领域知识：主从切换、备份策略、故障转移顺序这些人工判断被编码进控制器逻辑。和一次性脚本的差别是，控制器长期驻留、响应事件、反复对账，而不是跑完就退出。

### CRD 与 CR 的关系

CRD 把一种新对象类型（如 WebApp）登记进集群，决定对象种类与字段类型约束；CR 是按 CRD 创建的具体实例，spec 写期望状态。openAPIV3Schema 定义字段类型与取值范围，apply CR 时校验不通过会被拦下。unknown kind 说明 CRD 还没注册成功。

### reconcile 循环与期望实际收敛

Controller 是常驻进程，监听所管对象，对比期望与实际并修正差距。Reconcile 主循环：取对象、比对、修正、返回结果，可反复触发。期望写在 CR spec，实际是集群当前对象状态，控制器抹平差距。服务不就绪时，结果回写 CR status 的 Condition 段，Ready 与否和原因可用 kubectl 查看。

### 幂等与事件驱动

循环必须幂等——先查再建，已存在则更新，重复执行结果一致。出错返回 error，由框架按退避重试，不在代码里 sleep 轮询；非幂等动作每次新建一条资源，对象越攒越多。事件驱动指控制器关心对象增删改与下层资源变化，触发一次对账；状态在两次对账间漂移，下次事件到来再收敛。

### finalizer 删除保护与 status 回写

finalizer 是挂在 CR 上的删除标记，存在期间对象不真正删除，留给控制器做外部清理。CR 删除前可能还要摘流量、备份数据、解绑云资源；没有 finalizer，对象被直接删除，外围资源和残留引用泄漏。清理完成再移除 finalizer，对象才消失；一直 Terminating 说明清理没成功，查控制器日志。

### 什么时候不该写 Operator

Operator 开发维护成本不低；只有重复发生、有顺序、要判断的运维知识才值得编码。值得写：扩缩、备份、主从切换、故障转移按顺序执行并判断条件；状态被持续守护，异常后自动回到期望；知识稀缺、反复发生，靠人工值班不可持续。不必写：无状态、部署一次后无需专属编排；Deployment/StatefulSet 加模板就能满足；团队还没摸清套路。现成 Operator 能覆盖时优先选用。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| CRD | 自定义资源定义，把新对象类型登记进 Kubernetes |
| CR | 按 CRD 创建的具体实例，spec 写期望状态 |
| Controller | 常驻进程，监听对象，对比期望与实际并修正差距 |
| Reconcile | 主循环：取对象、比对、修正、返回结果，可反复触发 |
| finalizer | 删除标记，存在期间对象不真正删除，留控制器清理 |
| Status/Condition | 回写 CR status 的就绪状态与原因，kubectl 可查 |
| kubebuilder/operator-sdk | 生成控制器骨架、CRD 与校验代码的脚手架 |

合格设计与套壳写脚本的差别在声明式模型、幂等循环、删除保护、状态可见与选型边界：

- 合格：spec 写期望，reconcile 先查再建幂等收敛，finalizer 做外部清理，status 回写原因，先判据再决定是否自研。
- 不合格：一次性脚本逻辑进 reconcile，不写 finalizer 允许删除，多控制器争抢资源，权限给到 cluster-admin，为流行而上 Operator。

**底线：CRD 登记类型 CR 写期望；reconcile 幂等、出错交框架重试；外部清理走 finalizer；状态回写 status；先列值得写与不必写的信号再选型。**

## 二、动手：读懂 CRD、reconcile 与 finalizer 的最小骨架

1. 先看清一份 CRD 定义了什么：

CRD 决定能出现哪种对象、字段有哪些类型约束；先读懂 group、scope、names 与 versions。

```yaml
# webapp-crd.yaml
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata: {name: webapps.example.com}
spec:
  group: example.com
  scope: Namespaced
  names: {kind: WebApp, plural: webapps, singular: webapp}
  versions:
  - name: v1
    served: true
    storage: true
    schema:
      openAPIV3Schema:
        type: object
        properties:
          spec:
            type: object
            properties:
              replicas: {type: integer, minimum: 1}
              image: {type: string}
```

```bash
kubectl apply -f webapp-crd.yaml
# 预期：CRD 注册成功，kubectl get webapps 能识别这一新类型
kubectl get crd webapps.example.com
# 预期：列出该 CRD，显示名称、分组与版本
```

unknown kind 说明 CRD 还没注册成功，回查 schema 是否合法。

2. 读懂 reconcile 循环：取对象、比对、幂等修正：

循环必须幂等，出错返回 error 让框架重试。

```go
func (r *WebAppReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
    var app examplev1.WebApp
    if err := r.Get(ctx, req.NamespacedName, &app); err != nil {
        return ctrl.Result{}, client.IgnoreNotFound(err)
    }
    // 期望：Deployment 存在且副本数等于 spec.replicas；先查再建，重复执行结果一致
    return ctrl.Result{}, nil
}
```

非幂等动作对象会越变越多；修法是先查再建，已存在则更新。框架可用 kubebuilder 或 operator-sdk 生成骨架与接口代码。

3. 加 finalizer：删除前先做外部清理：

没有 finalizer，对象被直接删除，外围资源和残留引用泄漏。

```go
if app.DeletionTimestamp != nil {
    // 1. 外部清理：摘流量、备份数据、通知关联系统；2. 清理完成后移除 finalizer
    controllerutil.RemoveFinalizer(&app, "example.com/finalizer")
    return ctrl.Result{}, r.Update(ctx, &app)
}
```

删 CR 后一直 Terminating，说明清理动作没成功；查控制器日志中 finalizer 清理步骤报错，修好后控制器才移除标记。

4. 把状态回写进 status，让人不用翻日志判断：

把 Ready 与否和原因写进 status.conditions，kubectl get 就能读出现状。

```go
meta.SetStatusCondition(&app.Status.Conditions, metav1.Condition{
    Type: "Ready", Status: metav1.ConditionTrue,
    Reason: "ReplicasAvailable", Message: "all replicas are ready",
})
```

describe 看 Status 段的 Ready 条件与原因；status 一直不更新，核对控制器写 status 的权限与 RBAC。

5. 判断这个服务到底值不值得写 Operator：

只有重复发生、有顺序、要判断的运维知识才值得编码。

现成 Operator 能覆盖需求时优先选用；用之前读懂 CR 字段语义，出问题排查的是 CR 配置。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 删除 CR 后对象一直 Terminating | finalizer 清理动作未完成，控制器没移除标记 | 查控制器日志中对应 finalizer 的清理步骤报错 |
| reconcile 触发后多出一堆重复资源 | 循环非幂等，每次都新建而非先查再建 | 检查创建逻辑前是否先按标签或归属查询现有对象 |
| 服务不就绪但 kubectl 看不出原因 | 控制器没把条件回写到 status | 读控制器日志与 CR 的 status.conditions 段 |
| 两个控制器反复改同一批资源 | 多控制器争抢对象，缺少明确归属 | 核对资源 ownerReference 与各控制器选择范围 |
| CR 字段被接受但行为不符预期 | CRD schema 校验过宽，缺 minimum 或枚举约束 | 回 CRD schema 段补字段类型与取值范围 |
| Operator 报错权限不足 | 控制器 RBAC 只授了部分资源 | 查对应 Role/ClusterRole 覆盖的 verbs 与 resources |
| 升级 Operator 后旧 CR 不兼容 | CRD 版本变更，旧 spec 字段被移除或改名 | 比对新旧 CRD 版本字段，先迁移 CR 再升级控制器 |

## 四、五个坑

1. **把一次性脚本逻辑写进 reconcile**
   现象：对象越攒越多，每次对账都新增一份资源。
   原因：reconcile 由各类事件反复触发，非幂等动作每跑一次就新增。
   怎么避免：循环里一律先查询再创建或更新，保证重复执行结果一致。

2. **不写 finalizer 就允许删除 CR**
   现象：外部入口、卷、云资源和关联引用不回收，残留留在集群外。
   原因：对象被直接删除，删除动作不自带外围资源回收。
   怎么避免：有外部清理需求先加 finalizer，清理完成再移除。

3. **多个控制器争抢同一批资源**
   现象：状态被反复覆盖，对象在两个期望之间振荡。
   原因：两个控制器都改同一个 Deployment，归属不明确。
   怎么避免：明确每类资源只归一个控制器，用 ownerReference 标明归属。

4. **Operator 权限一步给到 cluster-admin**
   现象：控制器被攻破或配置出错时，影响范围是整个集群。
   原因：后台进程也被授了超范围权限。
   怎么避免：按命名空间和实际需要的资源、verbs 最小授权。

5. **为了流行而上 Operator**
   现象：多加一个要理解、升级、排障的组件，出问题先读 CR 语义而不是业务进程。
   原因：无状态服务套一层 Operator 没有对应的运维复杂度。
   怎么避免：选型先回到判据，Deployment 能解决就不要自研。

## 五、检查清单

```text
[ ] 能说清 CRD、CR 与 Controller 三者各管什么
[ ] 理解 reconcile 是持续对账的循环，逻辑必须幂等
[ ] 知道出错返回 error 交给框架重试，不在循环里 sleep 轮询
[ ] 会用 finalizer 在删除前完成外部清理并在之后移除标记
[ ] 明白 status.conditions 要回写就绪状态与原因，供 kubectl 查看
[ ] 能列出值得写 Operator 的信号和不必写的场景
[ ] 知道现成 Operator 优先选用，使用前读懂其 CR 字段语义
[ ] 控制器 RBAC 按资源与 verbs 最小授权，不给 cluster-admin
[ ] 每类资源归属单一控制器，ownerReference 标明
[ ] 能照着脚手架生成一个最小控制器骨架并读懂其结构
```
