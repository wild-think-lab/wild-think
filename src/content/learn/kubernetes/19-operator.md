---
title: 第 19 章 · Operator：把运维知识写成控制器代码
module: 进阶篇
summary: 读懂 CRD、reconcile 循环与删除保护，判断何时才值得自研控制器。
minutes: 50
---

## 一、先弄懂它是什么

Operator 像把老师傅的运维经验写成一个一直值班的学徒：你只交代一句"要三个数据库副本、每天备份"，学徒就不断对照现状和要求，自动补齐副本、做备份、处理主从切换；要下线时，学徒先把收尾工作做完再离场，不会留下没拆的外围设施。

一句话定义：Operator 是 CRD（声明出一种自定义对象）加 Controller（监听这类对象，把实际状态持续收敛到期望状态）再加上领域运维知识的组合。边界：本章不展开 Go 脚手架的逐行代码，聚焦控制器模型、reconcile 原则、finalizer 与选型边界；普通无状态应用用 Deployment 就够，并不是什么服务都要套 Operator。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| CRD | 自定义资源定义，把一种新的对象类型（如 WebApp）登记进 Kubernetes |
| CR | 按 CRD 创建出来的具体自定义资源实例，spec 里写期望状态 |
| Controller（控制器） | 常驻进程，监听自己管的对象，对比期望与实际并修正差距 |
| Reconcile | 控制器的主循环：取对象、比对、修正、返回结果，可被反复触发 |
| 期望状态 / 实际状态 | 期望写在 CR 的 spec 里，实际是集群当前对象状态，控制器负责抹平差距 |
| finalizer | 挂在 CR 上的删除标记，存在期间对象不会被真正删掉，留给控制器做清理 |
| Status / Condition | 回写到 CR status 段的就绪状态与原因，可用 kubectl 直接查看 |
| kubebuilder / operator-sdk | 两类生成控制器项目骨架、CRD 与校验代码的脚手架工具 |

## 二、动手：读懂 CRD、reconcile 与 finalizer 的最小骨架

**Step 1｜先看清一份 CRD 定义了什么**

为什么：CRD 决定集群里能出现哪种对象、字段有哪些类型约束；先读懂 group、scope、names 与 versions，再看控制器怎么管它。

```yaml
# webapp-crd.yaml
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: webapps.example.com
spec:
  group: example.com
  scope: Namespaced
  names:
    kind: WebApp
    plural: webapps
    singular: webapp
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
              replicas:
                type: integer
                minimum: 1
              image:
                type: string
```

```bash
kubectl apply -f webapp-crd.yaml
# 预期：CRD 注册成功；kubectl get webapps 能识别这一新类型
kubectl get crd webapps.example.com
# 预期：列出该 CRD，显示名称、分组与版本
```

偏差排查：`unknown kind` 说明 CRD 还没注册成功，回查 schema 是否合法；字段类型写错会在 apply CR 时被 openAPIV3Schema 校验拦下。

**Step 2｜读懂 reconcile 循环：取对象、比对、幂等修正**

为什么：控制器不靠"按步骤执行一次脚本"，而是不断被事件触发，把实际状态拉回期望状态；所以循环必须幂等，出错返回 error 让框架重试。

```go
func (r *WebAppReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
    var app examplev1.WebApp
    if err := r.Get(ctx, req.NamespacedName, &app); err != nil {
        return ctrl.Result{}, client.IgnoreNotFound(err)
    }
    // 期望：Deployment 存在且副本数等于 spec.replicas
    // 实际：读取当前 Deployment，比对后不一致就修正；重复执行结果保持一致
    // 出错时返回 error，由控制器按退避策略重试，不在代码里 sleep 轮询
    return ctrl.Result{}, nil
}
```

偏差排查：reconcile 里做了非幂等动作（每次都新建一条资源），对象会越变越多；修法是先查再建，已存在则更新。框架可用 kubebuilder 或 operator-sdk 生成项目骨架、CRD 清单与接口代码，不必从零搭工程。

**Step 3｜加 finalizer：删除前先做外部清理**

为什么：CR 删掉前可能还要摘流量、备份数据、解绑云资源；没有 finalizer，对象被直接删除，外围资源和残留引用泄漏。

```go
if app.DeletionTimestamp != nil {
    // 1. 先做外部清理：摘入口流量、备份数据、通知关联系统
    // 2. 清理完成后再移除 finalizer
    controllerutil.RemoveFinalizer(&app, "example.com/finalizer")
    return ctrl.Result{}, r.Update(ctx, &app)
}
```

```bash
kubectl get webapp <名> -o jsonpath='{.metadata.finalizers}'
# 预期：看到 example.com/finalizer；删除时对象先进入 Terminating，等控制器清理完才消失
```

偏差排查：删 CR 后对象一直 Terminating，说明 finalizer 对应的清理动作没成功；查控制器日志里清理步骤失败的原因，修好后控制器才会移除 finalizer。

**Step 4｜把状态回写进 status，让人不用翻日志判断**

为什么：Reconcile 结果只留在控制器日志里，使用者看不到；把 Ready 与否和原因写进 status.conditions，`kubectl get` 就能读出现状。

```go
meta.SetStatusCondition(&app.Status.Conditions, metav1.Condition{
    Type:    "Ready",
    Status:  metav1.ConditionTrue,
    Reason:  "ReplicasAvailable",
    Message: "all replicas are ready",
})
```

```bash
kubectl describe webapp <名>
# 预期：Status 段显示 Ready 条件与原因；不就绪时能直接看到失败原因
```

偏差排查：status 一直不更新，核对控制器是否有写 status 的权限与对应 RBAC；条件类型与状态取值要保持一致，便于外部判断。

**Step 5｜判断这个服务到底值不值得写 Operator**

为什么：Operator 的开发和维护成本不低；只有重复发生、有顺序、要判断的运维知识才值得编码，其余用平台原生工作负载解决。

```text
值得写的信号：
- 扩缩、备份、主从切换、故障转移需要按顺序执行并判断条件
- 状态要被持续守护，异常后自动回到期望状态
- 这套运维知识稀缺、反复发生，靠人工值班不可持续
不必写的信号：
- 无状态、部署一次后无需专属编排流程
- Deployment 或 StatefulSet 加普通模板就能满足
- 团队还没摸清这个服务的运维套路
```

偏差排查：现成 Operator 能覆盖需求时优先选用；用之前要读懂它的 CR 字段语义，出问题排查的是 CR 配置，而不只是底层软件本身。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 删除 CR 后对象一直 Terminating | finalizer 清理动作未完成，控制器没移除标记 | 查控制器日志中对应 finalizer 的清理步骤报错 |
| reconcile 触发后多出一堆重复资源 | 循环非幂等，每次都新建而非先查再建 | 检查创建逻辑前是否先按标签或归属关系查询现有对象 |
| 服务不就绪但 kubectl 看不出原因 | 控制器没把条件回写到 status | 读控制器日志与 CR 的 status.conditions 段 |
| 两个控制器反复改同一批资源 | 多个控制器争抢对象，缺少明确归属 | 核对资源 ownerReference 与各控制器的选择范围 |
| 应用 CR 字段被接受但行为不符合预期 | CRD schema 校验过宽，缺 minimum 或枚举约束 | 回 CRD schema 段补字段类型与取值范围 |
| Operator 报错权限不足 | 控制器 RBAC 只授了部分资源 | 查控制器对应的 Role/ClusterRole 覆盖的 verbs 与 resources |
| 升级 Operator 后旧 CR 不兼容 | CRD 版本变更，旧 spec 字段被移除或改名 | 比对新旧 CRD 版本字段，先迁移 CR 再升级控制器 |

## 四、五个坑

1. **把一次性脚本逻辑写进 reconcile**：reconcile 会由各类事件反复触发，非幂等动作每跑一次就新增一份资源，对象越攒越多。循环里一律先查询再创建或更新，保证重复执行结果一致。
2. **不写 finalizer 就允许删除 CR**：外部入口、卷、云资源和关联系统引用不会自动回收，数据和残留对象留在集群外。有外部清理需求时先加 finalizer，清理完成再移除，别指望删除动作自带回收。
3. **多个控制器争抢同一批资源**：两个控制器都改同一个 Deployment，状态被反复覆盖，对象在两个期望之间振荡。明确每类资源只归一个控制器管理，用 ownerReference 标明归属，其它控制器不介入。
4. **Operator 权限一步给到 cluster-admin**：控制器被攻破或配置出错时，影响范围是整个集群。按命名空间和实际需要的资源、verbs 最小授权，后台进程也遵守最小权限原则。
5. **为了流行而上 Operator**：无状态服务套一层 Operator，等于多加一个要理解、要升级、要排障的组件；出问题时要先读懂它的 CR 语义，而不是直接看业务进程。选型先回到上一步的判据，Deployment 能解决就不要自研。

## 五、检查清单

```text
[ ] 能说清 CRD、CR 与 Controller 三者各管什么
[ ] 理解 reconcile 是持续对账的循环，逻辑必须幂等
[ ] 知道出错返回 error 交给框架重试，不在循环里 sleep 轮询
[ ] 会用 finalizer 在删除前完成外部清理并在之后移除标记
[ ] 明白 status.conditions 要回写就绪状态与原因，供 kubectl 查看
[ ] 能列出值得写 Operator 的三个信号和不必写的两类场景
[ ] 知道现成 Operator 优先选用，使用前要读懂其 CR 字段语义
[ ] 有自己的练习目录，能照着脚手架生成一个最小控制器骨架
```
