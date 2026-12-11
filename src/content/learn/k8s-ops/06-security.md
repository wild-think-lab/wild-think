---
title: 第 6 章 · 安全边界与审计
module: 熟练篇
summary: 四层安全边界，RBAC 最小化写法，审计三档日志，以及五类配置后仍被绕过的原因。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「k8s-ops」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

把集群安全想成园区分区：围墙划定命名空间边界，门禁（RBAC）决定谁能进哪栋楼，访客身份（ServiceAccount）限制随身权限，安检（准入与镜像策略）拦危险物品，监控录像（审计日志）事后还原谁在什么时候做了什么。边界先划清，权限按最小给，行为留痕可追溯。

一句话定义：本章讲命名空间与 RBAC 边界、ServiceAccount 与令牌自动挂载、Pod Security Admission 三档、kube-apiserver 审计策略分级与落点、`kubectl auth can-i --as` 验证、镜像来源与准入控制。边界：RBAC 四象限与最小化写法另有章节，本篇聚焦边界划定与审计取证。

### 四层安全边界总览

第一层命名空间做资源与策略的分区；第二层 RBAC 约束主体对资源与动词的权限；第三层 Pod 安全标准限制容器运行姿态；第四层准入与镜像策略控制哪些镜像能进集群。四层叠加：边界决定活动范围，权限决定动作大小，安全标准限制姿态，准入拦截来源，审计记录行为。单层加固挡不住越界使用，需要各层按职责配合；审计贯穿前四层，把谁在边界内做了什么动作留成可回溯的记录。

### 命名空间与 RBAC 边界

命名空间把工作负载、配置与网络策略分区，跨区访问要显式放行。RBAC 用 Role/ClusterRole 绑 Subject，资源与动词尽量收窄：能看日志就不给 pod 全权限，能读 ConfigMap 就不绑写权限。权限边界按团队与环境切分，测试账号不挂生产角色。验证权限用 `auth can-i` 模拟目标身份，避免把"能登录"误当成"有操作权"。

### ServiceAccount 与令牌自动挂载

每个 Pod 可挂一个 ServiceAccount 作为 API 身份；默认挂载的令牌能访问 API，非必要应关闭自动挂载。`automountServiceAccountToken: false` 关掉 Pod 级令牌注入；不需要调 API 的工作负载用 `default` 之外的专用账号并收紧权限。令牌过期与轮换按集群策略管理，不把长期令牌写进镜像或配置。身份最小化：Pod 只拿完成任务所需的 API 权限。

### Pod Security Admission 三档

PSA 在准入时按三档约束 Pod 姿态：privileged 不限制，baseline 去掉明显危险项，restricted 对标加固基线（禁特权、限能力、禁止宿主命名空间与危险挂载）。命名空间按档打标签，新建 Pod 进入对应档位；历史应用先在 baseline 观察，再逐步向 restricted 收敛。违规 Pod 被拒或告警，档位策略与业务实际姿态匹配，避免一上来全 restricted 导致存量起不来。

### API 审计策略分级与落点

apiserver 审计记录谁在什么时间访问了什么资源、用什么动词。审计策略分级别：None 不记录，Metadata 记请求元数据（用户、资源、动词），Request 记请求体，Response 记响应体；级别越细数据量越大。审计日志按后端落点保存（日志文件或聚合系统），生产至少保留 Metadata 级别用于事后取证。敏感操作（删除资源、改绑定、提升权限）应能从审计中还原时间线；只看准入拒绝记录不足以追溯越权尝试。

### 镜像来源与准入控制

准入控制器在资源进入集群前校验：镜像必须来自受信仓库，高危漏洞与未签名镜像被拦截。策略可校验镜像仓库前缀、签名与扫描结果，禁止直接用公共 latest 镜像上生产。准入与 PSA 配合：准入管"哪份镜像能进"，PSA 管"容器以什么姿态跑"。镜像来源白名单按环境维护，测试与生产仓库分开，避免非受信制品混入。准入规则变更要先在测试环境验证，避免误拦正常业务镜像导致发布卡住。

## 二、动手：搭一套最小权限的安全基线

1. 按环境与团队划分命名空间：

工作负载与配置分区，跨区访问显式放行，不共用一个大命名空间。

```bash
kubectl create ns app-prod
kubectl get ns
# 预期：环境/团队命名空间分开，策略按命名空间落地
```

边界先于权限；命名空间混放会让 RBAC 与网络策略难以收窄。

2. 收紧 RBAC 并模拟身份验证：

角色只给必要资源与动词，用 `auth can-i` 以目标身份核对。

```bash
kubectl auth can-i get pods --as=system:serviceaccount:app-prod:reader
# 预期：只读账号能 get pods；超出范围的动词返回 no
kubectl auth can-i delete pods --as=system:serviceaccount:app-prod:reader
# 预期：返回 no，证明删除权限未授予
```

权限按资源与动词收窄；能读日志不绑 pod 全权限，能读配置不绑写权限。

3. 关闭不必要的令牌自动挂载：

不调 API 的负载关闭自动挂载，专用账号收紧权限。

```yaml
# Pod 模板片段
spec:
  serviceAccountName: app-reader
  automountServiceAccountToken: false
```

```bash
kubectl describe pod <pod> -n app-prod | grep -i automount
# 预期：automountServiceAccountToken 为 false；需要调 API 的专用账号另授最小权限
```

长期令牌不进镜像与配置；身份只拿完成任务所需的 API 权限。

4. 给命名空间打 PSA 档位：

先 baseline 观察存量，再向 restricted 收敛，违规被拒或告警。

```bash
kubectl label ns app-prod pod-security.kubernetes.io/enforce=baseline
kubectl label ns app-prod pod-security.kubernetes.io/audit=baseline
# 预期：新建 Pod 按 baseline 校验，违规在准入与审计中可见
```

存量应用先在 baseline 跑稳；restricted 前核对特权、能力与宿主挂载是否清理。

5. 核对审计级别与镜像准入：

生产至少保留 Metadata 级审计；镜像按受信仓库白名单准入。

```bash
kubectl get validatingadmissionpolicy
# 预期：存在镜像来源、签名或扫描相关的准入策略
# 审计后端落点：查看 apiserver 审计配置与日志/聚合系统保留级别
```

准入管镜像来源，PSA 管运行姿态；白名单按环境分开维护。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 普通账号能删生产 Pod | RBAC 绑了过宽的 ClusterRole 或动词 | `auth can-i --as` 模拟身份，核对 Role 资源与动词 |
| Pod 携带多余 API 令牌 | 自动挂载未关闭，ServiceAccount 权限过大 | 查 `automountServiceAccountToken` 与账号绑定角色 |
| 特权容器被准入放行 | 命名空间 PSA 档位为 privileged | 查 ns 的 PSA 标签与 enforce/audit 档位 |
| 事后查不到谁做的操作 | 审计级别过低或未落保存 | 核对 apiserver 审计策略级别与后端保留配置 |
| 公共 latest 镜像进了生产 | 准入缺镜像来源白名单 | 查准入策略的仓库前缀校验与签名要求 |
| 跨命名空间互访失控 | 网络策略与 RBAC 边界未收窄 | 核对跨区访问规则与账号授权范围 |
| 违规 Pod 静默启动 | PSA 只配 audit 未配 enforce | 查档位标签，违规应在准入被拒或告警 |

## 四、五个坑

1. **给账号绑 cluster-admin 求省事**
   现象：账号能改任意资源，越权后难以追溯边界。
   原因：RBAC 未按资源与动词收窄，用高权限角色兜底。
   怎么避免：角色只给必要动作，用 `auth can-i` 模拟验证最小权限。

2. **默认挂载的令牌不处理**
   现象：Pod 令牌可访问 API，被攻破后扩大控制面。
   原因：非必要负载保留自动挂载，账号用宽权限 default。
   怎么避免：关闭自动挂载，专用账号授最小权限，令牌不落地到配置。

3. **PSA 一上来全 restricted**
   现象：存量应用因历史姿态被批量拒起，业务中断。
   原因：没先 baseline 观察，档位超过现有应用承受度。
   怎么避免：先 baseline 跑稳，清理特权与危险挂载后再升 restricted。

4. **审计只留准入拒绝记录**
   现象：越权尝试与敏感操作事后无法还原时间线。
   原因：审计级别过低或后端未保留取证日志。
   怎么避免：生产至少 Metadata 级别，敏感操作可回溯到用户与动词。

5. **准入不校验镜像来源**
   现象：非受信仓库、未签名镜像进入生产。
   原因：缺仓库白名单与签名扫描策略。
   怎么避免：准入按环境维护来源白名单，拦截高危与未签名制品。

## 五、检查清单

```text
[ ] 命名空间按环境与团队分区，跨区访问显式放行
[ ] RBAC 角色资源与动词收窄，测试账号不挂生产角色
[ ] 用 auth can-i --as 模拟目标身份，验证权限边界
[ ] 不调 API 的 Pod 关闭 automountServiceAccountToken
[ ] ServiceAccount 专用化，只授完成任务所需的 API 权限
[ ] 长期令牌未写进镜像或配置，轮换策略明确
[ ] 命名空间配 PSA enforce 与 audit 档位，违规可拒可告警
[ ] 存量先 baseline 观察，清理后再向 restricted 收敛
[ ] 生产审计至少 Metadata 级别，后端保留可追溯的操作记录
[ ] 准入校验镜像受信来源、签名与扫描结果，测试生产仓库分开
```
