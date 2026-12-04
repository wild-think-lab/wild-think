---
title: Operator 与 CRD：把人的运维知识写成控制器
description: 自定义资源 spec 与 status 分工，调和循环重排队，事件来源与 RBAC 注解，控制器幂等要求。
date: 2023-03-29
tags: [Kubernetes,架构,Go]
---

### 起因：把重复的运维动作固化成控制器，代码结构该怎么拆才站得住

手动运维有状态服务要反复盯副本、配置、升级与故障恢复；Operator 把这些知识写成控制器，让集群按期望状态自动收敛。本篇从写代码视角讲最小实现：CRD 的 spec 与 status 分工，Reconcile 骨架与重排队语义，Owns/Watches 事件来源，RBAC 注解、schema 校验与幂等要求；概念一句带过，原理教学另文展开。

### CRD schema：spec 与 status 分工

自定义资源分两段：`spec` 是用户声明的期望状态，可被修改；`status` 是控制器上报的实际观测状态，由控制器维护。schema 用 OpenAPI 描述字段类型、默认值与校验规则，必填项、枚举、范围在这里约束。设计上把"想要什么"放 spec，"现在怎样"放 status，不要让用户去改运行态字段。

```yaml
apiVersion: example.com/v1
kind: AppService
metadata:
  name: demo
spec:
  replicas: 3
  image: nginx:1.25
status:
  readyReplicas: 3
  phase: Running
```

spec 字段要有稳定演进策略：新增字段给默认值，废弃字段保留兼容，不要随意改类型。status 常用条件（Conditions）表达就绪、可用、升级中这类状态，附最近一次变更原因。`kubectl explain` 读取 CRD schema 展示字段，写控制器前先用它核对字段名与类型，避免代码与定义脱节。

### Reconcile 骨架与 Requeue 语义

控制器核心是 Reconcile：拿到一个对象的键，比较期望与实际状态，做必要调整后返回。返回 `Requeue` 或带错误与重试间隔，让控制器在条件未满足或出错时再次入队；返回空表示本次已收敛，等待新事件触发。Reconcile 必须幂等——重复执行结果一致，不能在调和过程里叠加创建重复资源。

```go
func (r *AppServiceReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
    var app appv1.AppService
    if err := r.Get(ctx, req.NamespacedName, &app); err != nil {
        return ctrl.Result{}, client.IgnoreNotFound(err)
    }
    // 对照期望与实际，创建/更新下属资源
    if err := r.reconcileDeployment(ctx, &app); err != nil {
        return ctrl.Result{Requeue: true}, err
    }
    // 更新 status
    return ctrl.Result{RequeueAfter: 30 * time.Second}, nil
}
```

错误处理区分两类：可重试的临时失败返回错误并 Requeue；对象已删除按 finalizer 流程清理后返回。RequeueAfter 用于周期性对账，而不是靠无限重试压集群。每次调和先读最新对象状态，避免基于过期快照做决策。控制器不维护自己的内存状态，状态都落在 API 与下属资源上，重启后可重新收敛。

调和循环的核心是"期望 vs 实际"：先从 API 读取主对象当前 spec，再列出下属资源实际状态，逐项比对缺口后再创建、更新或删除。不要假设上次调和留下的状态一定还在，下属资源可能被手动改动或删除，每次都以集群现状为准。状态更新要避免冲突：先读最新对象，patch 时带资源版本或使用 merge patch，多人或多控制器并发修改时不至于覆盖对方改动。调和结果写回 status，把就绪副本、阶段与失败原因暴露出来，便于上层编排与排查。

幂等要求贯穿创建、更新与删除全流程：创建前查询是否已存在，存在则比对差异；更新采用声明式 patch，不重建已保留的字段；删除通过 finalizer 先回收外部资源、再移除最终izer，防止云资源、负载均衡或外部副作用残留。事件触发可能合并、迟到或重复，Reconcile 必须能安全地被多次调用而不产生重复对象或重复副作用。控制器代码保持无状态、可重入，业务规则集中在调和函数里，便于单测覆盖各种期望与实际组合。

### 事件来源：Owns 与 Watches

控制器靠事件触发调和。`Owns` 监听控制器创建的下属资源（如 Deployment、Service），它们变化时反查所属主对象入队；`Watches` 监听任意指定类型资源，按映射规则关联到主对象。事件来源决定了哪些变化会被感知：只 Watch 主对象，下属资源漂移就发现不了；Owns 覆盖下属资源，副本与配置变动能触发重新调和。

```go
// 监听下属 Deployment，变化时入队所属 AppService
builder.Owns(&appv1.AppService{}, &appsv1.Deployment{})
```

设计事件图时列清：主对象变更、下属资源变更、外部依赖（配置、Secret）变更分别由哪条 Watch 覆盖。过滤函数避免无关对象入队，降低无效调和。事件可能合并或丢失，Reconcile 本身要能在无事件时靠周期对账收敛，不把正确性押在事件必达上。

### RBAC、注解与本地调试

控制器访问 API 需要 RBAC 授权，kubebuilder 用 `// +kubebuilder:rbac` 注解声明权限，生成角色清单。注解同时标注子资源、范围与校验规则。本地调试用 envtest 或连测试集群，在进程里直接跑 Reconcile 断点观察入队与调和结果；先在小范围对象上验证，再推到集群。

```go
// +kubebuilder:rbac:groups=apps,resources=deployments,verbs=get;list;watch;create;update
func (r *AppServiceReconciler) reconcileDeployment(...) { }
```

幂等要求贯穿创建与更新：创建前查是否已存在，更新用 patch 并容忍字段冲突；删除走 finalizer，先清理外部资源再移除最终izer，避免残留泄漏。调试期打印对象键、调和阶段与结果，上线后用结构化日志记录关键决策。schema 改完用 `kubectl explain` 与示例 YAML 校验，确认必填、默认值与枚举符合预期，再提交控制器代码。

本地调试用 envtest 起临时控制面，或直连测试集群在进程内断点单步 Reconcile，观察入队对象、读取的下属资源与返回结果。控制器测试覆盖期望与实际一致、资源缺失需创建、漂移需纠正、删除需清理等分支，幂等性用重复调和断言无重复资源。版本演进注意 CRD schema 兼容性，存量对象与下属资源在升级后仍能被正确调和，不依赖手工清理。判断是否自建 Operator：重复的人工运维流程、有明确期望状态模型、长期维护价值高时再投入；一次性脚本或简单转发不必封装成控制器。

| 概念 | 代码/配置位置 | 回答的问题 |
| --- | --- | --- |
| spec | CRD 定义 + 用户输入 | 用户期望达到什么状态 |
| status | 控制器回写 | 当前实际处于什么状态 |
| Reconcile | 控制器调和函数 | 期望与实际差多少，怎么补 |
| Owns/Watches | 事件绑定配置 | 哪些资源变化会触发调和 |
| RBAC 注解 | 控制器源码标记 | 控制器有权访问哪些 API |

### 本章要点

- spec 放期望、status 放观测，schema 约束类型与校验；字段演进给默认值、保兼容，`kubectl explain` 核对定义。
- Reconcile 幂等且可重试，临时失败 Requeue，周期对账用 RequeueAfter；先读最新对象，不依赖内存快照。
- Owns 覆盖下属资源漂移，Watches 关联外部依赖；事件可能合并丢失，正确性靠对账而非事件必达。
- RBAC 由注解声明并生成角色，finalizer 保证删除时外部资源先清理。
- 本地用 envtest 或测试集群断点调试，创建更新走 patch 容忍冲突，避免重复资源。
- 设计事件图列清主对象、下属资源与外部依赖的触发路径，过滤无关对象减少无效调和。
