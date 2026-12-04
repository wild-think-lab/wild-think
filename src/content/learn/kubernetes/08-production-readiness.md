---
title: 第 8 章 · 上生产的最后一公里：资源、HPA、PDB 与发布策略
module: 熟练篇
summary: 分清三种探针与 requests/limits，配好 HPA、PDB 与发布策略并验收。
minutes: 45
---

## 一、先弄懂它是什么

把上生产想成开店前的验收：设备功率要留余量，门口要有迎客与打烊规则，高峰期能加人手，装修施工不能把店门锁死，来客数量要有上限，营业状态与流水要能被看到。本章站在检查清单视角，逐项判定服务是否达到上线标准，每项给判定标准与一条验证命令；具体 YAML 配置写法另有章节，本篇不手把手展开。

一句话定义：上生产的最后一公里覆盖资源预留与限额、存活/就绪/启动探针、PDB 中断保护、副本与反亲和、HPA 指标、滚动发布参数、优雅退出、资源配额、网络策略与日志指标接入十件事。边界：只做判定与验收，不重复逐项配置教程。

### 上线验收与本地能跑的分界

本地能跑只说明进程在开发机启动；生产验收要求在集群约束下：资源不超卖、故障时能被探活与摘除、高峰能弹性、维护窗口不丢多数副本、对外访问有边界、运行状态可观测。验收先看工作负载是否配齐这十项，再用命令读出实际值核对，而不是凭"镜像推上去了"判断就绪。

### requests 与 limits 的判定口径

requests 是调度预留，limits 是硬上限。判定标准：每个容器都有 requests 与 limits，requests 按历史实测留余量，limits 覆盖突发；CPU limits 不设成与 requests 相等导致长期限流，内存 limits 给足避免 OOMKilled。验证命令读 Deployment 容器段的 resources，核对两个字段都存在且数值合理；缺 requests 的容器无法被 HPA 正确计算利用率，也会在资源紧张时最先被驱逐。

### 三种探针分别保护什么

存活探针（liveness）失败表示进程卡死，重启容器；就绪探针（readiness）失败表示暂时不能接流量，从 Endpoints 摘除但不重启；启动探针（startup）给慢启动应用缓冲，启动期间不计入失败次数。判定标准：长启动服务配 startup，接口健康检查用 readiness，真正死锁才用 liveness；探针路径与端口正确，`start_period` 与 `failureThreshold` 匹配启动时长。验证命令读 Pod 探针配置与最近探活结果。

### PDB 与反亲和的中断保护

PDB（PodDisruptionBudget）保证自愿中断（驱逐、升级、节点维护）时可用副本不低于下限；反亲和把副本分散到不同节点，避免单节点故障整组失联。判定标准：多副本服务有 PDB 写明最小可用，副本数与节点数匹配，反亲和规则生效。验证命令查 PDB 状态与 Pod 分布节点；没有 PDB 时一次节点维护或滚动升级可能把副本全部腾空。

### 弹性指标与滚更参数

HPA 要有正确指标：等待下游、排队类服务用业务指标而非 CPU；目标利用率按容量基线定。滚动发布参数控制新旧副本节奏：maxSurge 允许超出的副本数，maxUnavailable 允许不可用的副本数。判定标准：HPA 指标源可取数，滚更不会在发布期同时耗尽新旧副本。验证命令 describe HPA 看当前指标与目标副本，读 Deployment 滚更策略字段。

### 可观测接入与配额边界

日志走标准输出被采集器收走，指标暴露到监控管道；命名空间设 ResourceQuota 防止单业务占满集群。网络策略默认限制跨命名空间与不受信流量。判定标准：服务有日志与指标接入路径，命名空间配额已配，对外访问经过策略白名单。验证命令查采集配置、配额对象与 NetworkPolicy；缺少可观测时，线上故障只能靠登容器猜。

## 二、动手：给一个服务配齐资源、探针、弹性与中断保护

1. 核对资源预留与限额：

判定标准：容器段存在 requests 与 limits，CPU 按实测预留、内存给足突发。

```bash
kubectl describe deployment order-api -n app | grep -A6 resources
# 预期：看到 requests 与 limits 两组数值；缺 requests 先补预留
```

偏差：CPU limits 与 requests 相同会造成持续限流；内存 limits 过低表现为 137 退出。

2. 核对三类探针配置：

判定标准：慢启动有 startup，摘流用 readiness，死锁才用 liveness；路径端口与阈值匹配。

```bash
kubectl get deployment order-api -n app -o jsonpath='{.spec.template.spec.containers[0].probes}'
# 预期：三类探针字段可见；readiness 指向健康检查路径
```

偏差：探针打到登录页或 404，会被反复摘流；liveness 误杀正常慢请求。

3. 核对 PDB 与副本分布：

判定标准：多副本服务有最小可用 PDB，副本分散在不同节点。

```bash
kubectl get pdb -n app
kubectl get pods -n app -o wide | awk '{print $1,$7}'
# 预期：PDB 存在且 minAvailable 合理；Pod 不集中在同一节点
```

偏差：副本全在单节点，节点故障即整组不可用；无 PDB 时维护操作可腾空副本。

4. 核对 HPA 指标与滚更策略：

判定标准：指标可取数，目标利用率对齐瓶颈类型；滚更 maxSurge/maxUnavailable 不冲突。

```bash
kubectl describe hpa order-api -n app | grep -A4 "Current Metrics"
kubectl get deployment order-api -n app -o jsonpath='{.spec.strategy}'
# 预期：当前指标与目标值可见；滚更策略字段完整
```

偏差：CPU 不高却慢，瓶颈在下游等待，应换业务指标；maxUnavailable 设成 100% 会在发布期清空旧副本。

5. 核对优雅退出、配额、网络策略与可观测：

判定标准：`terminationGracePeriodSeconds` 覆盖收尾时间，命名空间有配额，入站策略有白名单，日志指标已接入。

```bash
kubectl get deployment order-api -n app -o jsonpath='{.spec.template.spec.terminationGracePeriodSeconds}'
kubectl get resourcequota -n app
kubectl get networkpolicy -n app
# 预期：退出宽限秒数、配额对象、策略清单均有输出
```

偏差：宽限太短导致在途请求被强杀；无配额时单业务可挤占全集群；日志未接入则线上问题无据可查。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 容器频繁 137 退出 | 内存超过 limits 被回收 | describe 看内存占用与限额，查泄漏或调大 limits |
| Pod 反复重启但接口正常 | liveness 探针路径或阈值误判 | 读探针配置与探活日志，核对健康检查路径 |
| 新 Pod 一直不接流量 | readiness 失败或未配 startup | describe Pod 看就绪条件与探针输出 |
| 节点维护后服务短暂全挂 | 无 PDB，副本被同时腾空 | 查 PDB minAvailable 与驱逐事件 |
| HPA 指标列 unknown | metrics 链路不通或缺 requests | `kubectl top pod` 取数，核对容器 requests |
| 发布期间旧副本被清空 | maxUnavailable 配置过激 | 读滚更策略，调大 maxSurge、收紧不可用比例 |
| 线上故障无法定位 | 日志指标未接入，无配额边界 | 查采集配置、ResourceQuota 与 NetworkPolicy |

## 四、五个坑

1. **只配 limits 不配 requests**
   现象：调度不预留资源，资源紧张时容器最先被驱逐，HPA 利用率也算不出。
   原因：把限额当成预留，没有按实测留调度余量。
   怎么避免：每个容器同时写 requests 与 limits，requests 按历史用量留足。

2. **用 liveness 探针处理慢启动**
   现象：启动慢的容器在就绪前被反复判死重启。
   原因：缺少 startup 探针，启动阶段计入了失败次数。
   怎么避免：慢启动服务配 startup 探针，readiness 负责摘流，liveness 只管死锁。

3. **多副本全压在同一节点**
   现象：单节点故障整组失联，升级时也无法分散风险。
   原因：未配反亲和，调度把副本放到同一台机器。
   怎么避免：加 Pod 反亲和规则，副本数与节点规模匹配。

4. **滚更时允许旧副本全部不可用**
   现象：发布过程中在途请求被中断，回退窗口里服务不可用。
   原因：maxUnavailable 设得过激，新旧副本没有重叠缓冲。
   怎么避免：用 maxSurge 先起新副本再摘旧副本，控制不可用比例。

5. **上线前不接日志与指标**
   现象：线上出问题只能登容器猜，故障时长拉长。
   原因：把可观测当成上线后的补充，验收清单里漏掉这一项。
   怎么避免：验收时核对日志采集、指标暴露与配额策略，缺一项不交付。

## 五、检查清单

```text
[ ] 每个容器都有 requests 与 limits，requests 按实测预留，limits 覆盖突发
[ ] 存活、就绪、启动三类探针职责清晰，路径端口与阈值匹配启动时长
[ ] 多副本服务配了 PDB，写明最小可用副本数
[ ] 副本通过反亲和分散到不同节点，不集中在单台机器
[ ] HPA 指标源可取数，指标类型对齐真实瓶颈，目标利用率按基线定
[ ] 滚更 maxSurge 与 maxUnavailable 配置合理，发布期保留新旧重叠
[ ] terminationGracePeriodSeconds 覆盖在途请求收尾时间
[ ] 命名空间配了 ResourceQuota，防止单业务占满集群
[ ] 网络策略按白名单限制跨命名空间与不受信入站流量
[ ] 日志走标准输出接入采集，指标暴露到监控管道，可观测可追溯
```
