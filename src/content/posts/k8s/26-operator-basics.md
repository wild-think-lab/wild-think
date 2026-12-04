---
title: 写一个 Operator：CRD 到 reconcile 的最小闭环
description: CRD 规格状态与展示列定义，调和循环与幂等设计，脚手架关键文件，状态条件事件与命令行调试方法。
date: 2026-05-07
tags: [Kubernetes,Go,架构]
---

### 起因：想把一套部署流程写成自动控制器，不知道从哪下手

日常把中间件、应用部署到 Kubernetes，常要手动建资源、盯状态、出问题再补。Operator 把这套流程写成控制器：用户声明期望的自定义资源，控制器比对实际与期望状态，收敛到一致。最小闭环是定义 CRD 描述期望与状态、写 reconcile 循环、结果写回 status、用 kubectl 调试。这篇按链路讲：reconcile 做什么、CRD 怎么设计、循环怎么幂等、脚手架关键文件、状态事件怎么上报。

### 声明式控制循环：reconcile 在做什么

Kubernetes 本身有声明式模型：用户提交期望状态，控制循环不断调和实际状态。Operator 把特定应用的运维知识编成一个 controller，监听自定义资源的增删改，每次触发 reconcile。reconcile 拿到一个资源对象，读取其 spec，对照集群里实际存在的资源，缺什么建什么、偏什么改什么，再把结果写回 status。

```text
闭环：用户提交 CR（期望状态）
  → controller watch 到变更，触发 reconcile
  → 读取 spec，查询实际状态
  → 对比差异，创建/更新/修正子资源
  → 把就绪状态与条件写回 CR 的 status
  → 循环直到实际与期望一致
```

reconcile 不假设只被调用一次：同一对象可能因事件、周期同步多次进入循环。控制器是无状态的，每次 reconcile 都从集群实际状态重新判断，而不是依赖内存里记的上次结果。收敛目标是实际状态追上 spec；无法满足时在 status 记录原因与等待条件。理解这个循环是写 Operator 的基础：不是写一次性部署脚本，而是写持续调和的控制器。

### CRD 定义：spec、status 与 printer columns

CRD（自定义资源定义）声明新的资源类型，分 spec 与 status 两段。spec 是用户填写的期望状态，如副本数、镜像、配置；status 是控制器回写的实际状态，如就绪副本、条件、当前运行版本。用户不改 status，由 controller 维护。

```yaml
# 最小 CRD 片段：spec 定义期望，status 定义回写状态
apiVersion: example.com/v1
kind: MyApp
spec:
  replicas: 3
  image: nginx:1.25
status:
  readyReplicas: 2
  conditions:
    - type: Ready
      status: "False"
      reason: Reconciling
```

printer columns 定义 `kubectl get` 时默认展示哪些列，把常用状态字段暴露出来，不用每次 `-o yaml` 翻全量。字段类型、校验规则在 CRD schema 里定义，枚举与必填约束写清楚。spec 字段设计稳定、向后兼容，status 与 spec 分离，避免用户误改运行状态。CRD 版本演进考虑迁移与兼容，字段新增保持可选。

### reconcile 循环与幂等设计

reconcile 必须幂等：同一对象重复 reconcile 多次，结果一致，不产生重复资源或副作用。创建子资源前先查询是否已存在，存在则更新比对，而不是每次新建。更新操作带必要的归属与版本判断，避免覆盖并发改动。

```go
// reconcile 思路：查实际 → 对比期望 → 存在则更新，不存在则创建
func (r *MyAppReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
  var app examplev1.MyApp
  if err := r.Get(ctx, req.NamespacedName, &app); err != nil { return ctrl.Result{}, err }
  // 查询子资源，按 spec 对比；缺失则创建，偏差则更新
  // 成功后更新 app.Status，返回重试间隔
  return ctrl.Result{RequeueAfter: 30 * time.Second}, nil
}
```

幂等还体现在删除处理：对象被删除时清理子资源与 finalizer，重复进入不报错。无法立即满足的条件（依赖未就绪、资源不足）返回错误或重排队列，稍后再试，而不是卡住循环。reconcile 内不做长时间阻塞操作，重活拆成异步与状态跟踪。每轮 reconcile 记录差异与动作，便于排查为什么反复调和。幂等性决定 Operator 能否安全地多次重入与重启。

### kubebuilder 脚手架关键文件

kubebuilder 是搭建 Operator 项目的脚手架，生成目录骨架与配置。`api/` 存放 CRD 的 Go 类型定义与 schema；`controller/` 存放 reconcile 逻辑；`config/` 存放 RBAC、CRD、部署等 YAML 清单；`samples/` 是示例自定义资源；`Makefile` 封装生成清单、安装、部署命令。

| 文件/目录 | 职责 | 关注点 |
| --- | --- | --- |
| api/ | CRD 类型与字段定义 | spec/status 结构、校验与版本 |
| controller/ | reconcile 调和逻辑 | 幂等、错误处理与重排队列 |
| config/ | RBAC、CRD、部署清单 | 权限范围、资源安装顺序 |
| samples/ | 示例 CR | 调试时提交的期望资源样例 |
| Makefile | 代码生成与部署命令 | manifests、install、run 等目标 |

脚手架生成的深拷贝、RBAC 注解与清单由工具维护，改完类型后重新生成。RBAC 按控制器实际访问的资源最小授权，不放宽到全量权限。项目结构遵循脚手架约定，后续添加新资源类型按同样流程加 API 与 controller。理解各目录职责后，新增逻辑知道改哪里，而不是在骨架里找文件。

### status.conditions 与事件上报

控制器把运行进展写回 status，用 conditions 表达当前处于什么状态。conditions 是一组条件，每个有类型、状态、原因与消息，如 Ready、Progressing、Degraded；状态随调和进展更新。除了 status，控制器还可以发 Kubernetes Event，记录创建资源、失败原因等动作，便于 `kubectl describe` 查看历史。

```text
conditions 示例：
  Ready=True/False，reason 说明就绪或未就绪原因
  Progressing 表示正在调和，Degraded 表示出现问题
  Event 记录子资源创建、更新与报错，describe 可见
```

status 更新要处理冲突：回写前重新取对象，避免覆盖其他改动。条件状态与实际资源对应，不写与现状不符的就绪标记。事件用于辅助排查，关键失败原因同时进 status 便于查询。状态字段设计让人一眼看出是否就绪、卡在哪一步。conditions 遵循约定结构，便于上层工具与看板读取。status 与事件共同构成 Operator 对外可观测的状态面。

### 观察与调试：kubectl get 与 -o yaml

Operator 上线后用 kubectl 观察资源状态。`kubectl get` 按 printer columns 看概览：就绪副本、状态、原因；`kubectl describe` 看事件与详细条件；`kubectl get -o yaml` 查看完整 spec 与 status，确认控制器回写了什么。

```bash
# 概览、事件详情、完整状态
kubectl get myapps
kubectl describe myapps <name>
kubectl get myapps <name> -o yaml
```

调试时对照 spec 与 status：期望副本与就绪副本差异、conditions 原因、事件里的报错。控制器日志看 reconcile 触发与错误，结合 status 与事件定位是哪一步没满足。反复重建或状态不收敛，检查幂等、归属标签与依赖条件。先在测试集群用示例 CR 跑通闭环，再推广。观察流程是 get 看概览、describe 看事件、yaml 看状态、日志看 reconcile，四层对照。

### 本章要点

- Operator 是声明式控制器：监听 CR 变更触发 reconcile，比对期望与实际，调和到一致；reconcile 可多次重入，不靠内存状态
- CRD 分 spec（用户期望）与 status（控制器回写），printer columns 定义 get 默认列；字段校验与兼容在 schema 定义
- reconcile 必须幂等：先查存在再更新创建，删除走 finalizer，不满足条件返回重排队列；不做长时间阻塞
- kubebuilder 骨架：api 定类型、controller 写逻辑、config 放清单、samples 给样例、Makefile 封装生成部署
- 用 status.conditions 表达就绪/进展/退化状态，配 Event 记录动作与报错；回写前重新取对象防冲突
- 调试用 get 看概览、describe 看事件、yaml 看完整状态、日志看 reconcile；测试集群先跑通闭环再推广
