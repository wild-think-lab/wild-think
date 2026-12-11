---
title: 第 3 章 · 从 Deployment 到能上生产：资源、探针、PDB 与滚动
module: 入门篇
summary: 把服务补到生产可用：取舍资源预留，分清三类探针，配好中断保护、优雅终止链路与滚动参数。
minutes: 40
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「cloud-native」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

一个能跑的 Deployment 离生产可用还有一段距离：资源要按实测留额度，探针要区分摘流与重启，维护窗口不能腾空副本，下线要有优雅退出。本章逐项动手把 Deployment 补到生产标准；检查清单式的判定标准另有章节，本篇聚焦参数怎么填、失败会怎样。

一句话定义：本章讲 `resources` 实测取值法（VPA recommend/压测）、三种探针具体参数与失败后果、PDB `minAvailable` 与 drain 的关系、`maxSurge/maxUnavailable` 滚动节奏、`preStop` 与宽限期、灰度与回滚命令。边界：不重复上线十项的清单判定。

### 从 Deployment 到生产可用的差距

默认 Deployment 只有副本数与镜像，没有资源额度、健康检查、中断保护与退出安排。生产化要补齐：requests/limits 按实测配，探针区分存活/就绪/启动，PDB 保证维护期可用副本，滚动参数控制新旧副本节奏，preStop 配合宽限期收尾在途请求。每一项都对应一类线上风险：限额缺失被挤垮，探针误判被重启，无 PDB 维护时丢服务，退出粗暴中断请求。

### resources 实测取值法

requests 是调度预留，limits 是硬上限。取值不靠猜：压测或 VPA recommend 给出稳态 CPU/内存区间，requests 按历史实测留余量，limits 覆盖突发。CPU limits 不设成与 requests 相等导致长期限流；内存 limits 给足避免 OOMKilled。Java 类运行时按容器内存比例配堆，避免堆与限额不一致。改完用 `kubectl top` 对照实际用量，逼近限额再调额度或查泄漏。

### 三种探针参数与失败后果

存活探针失败：重启容器，适合死锁、进程卡死；频繁误杀说明路径或阈值不对。就绪探针失败：从 Endpoints 摘除但不重启，适合临时不可用、依赖未就绪。启动探针：给慢启动应用缓冲，启动期不计入失败次数。参数含 `initialDelaySeconds`、`periodSeconds`、`failureThreshold`、`startPeriod`。liveness 配成慢接口路径会把正常容器判死；readiness 不覆盖依赖未就绪场景。探针命令/端口要对准真实健康检查。

### PDB 与节点 drain

PDB 声明自愿中断（驱逐、升级、节点维护）时最少保留的可用副本。`minAvailable` 写最少可用数或比例；drain 节点前调度器检查 PDB，若腾空副本会低于下限，drain 被阻断等待。多副本服务不配 PDB，一次节点维护或滚动升级可能把副本全部腾空。PDB 下限与副本数匹配：单副本服务无法靠 PDB 保证高可用，应先扩副本。

### 滚动参数与优雅终止

`maxSurge` 允许超出期望副本的数量，`maxUnavailable` 允许不可用的数量。先起新副本再摘旧副本，保留新旧重叠；`maxUnavailable` 过大会在发布期清空旧副本。终止流程：收到 SIGTERM 后跑 `preStop`，再等 `terminationGracePeriodSeconds`，超时强杀。preStop 做摘流等待、连接排空；宽限期覆盖在途请求收尾时间。进程要响应 SIGTERM，否则宽限期到被强杀，请求中断。

### 灰度与回滚命令

滚动更新改镜像或配置触发 Deployment  rollout；`rollout status` 看发布进度，`rollout history` 看版本，`rollout undo` 指回上一版本。灰度可先小流量新版本验证，再放大。回滚前确认上一版本镜像仍在仓库；回滚后核对探针与副本状态。发布期间观察错误率与延迟，异常先暂停放量或回退，不等全量完成。

## 二、动手：把 Deployment 补成能上生产的样子

1. 按实测配 resources：

压测或 VPA 给区间，requests 留余量，limits 覆盖突发。

```yaml
resources:
  requests: { cpu: "250m", memory: "512Mi" }
  limits: { cpu: "500m", memory: "1Gi" }
```

```bash
kubectl top pod -n app
# 预期：稳态用量距限额有余量；逼近 limits 查泄漏或调额度
```

```bash
# VPA 推荐（如已安装）查看建议区间
kubectl describe vpa order-api -n app
```

2. 配三类探针：

存活管重启，就绪管摘流，启动缓冲慢启动。

```yaml
livenessProbe:
  httpGet: { path: /healthz, port: 8080 }
  initialDelaySeconds: 10
  periodSeconds: 10
  failureThreshold: 3
readinessProbe:
  httpGet: { path: /ready, port: 8080 }
  periodSeconds: 5
startupProbe:
  httpGet: { path: /healthz, port: 8080 }
  failureThreshold: 30
  periodSeconds: 5
```

```bash
kubectl describe pod <pod> -n app
# 预期：三类探针可见；readiness 失败只摘流，liveness 失败才重启
```

3. 加 PDB 保护中断窗口：

声明最少可用副本，drain 不会腾空服务。

```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata: { name: order-api, namespace: app }
spec:
  minAvailable: 2
  selector:
    matchLabels: { app: order-api }
```

```bash
kubectl get pdb -n app
# 预期：minAvailable 生效；副本数不少于下限
```

4. 配滚动节奏与优雅退出：

maxSurge 先扩新副本，preStop 排空连接，宽限期覆盖收尾。

```yaml
strategy:
  type: RollingUpdate
  rollingUpdate:
    maxSurge: 1
    maxUnavailable: 0
template:
  spec:
    terminationGracePeriodSeconds: 30
    containers:
    - name: app
      lifecycle:
        preStop:
          exec:
            command: ["sh", "-c", "sleep 10"]
```

5. 发布与回滚：

观察 rollout 进度，异常按历史版本回退。

```bash
kubectl rollout status deployment/order-api -n app
kubectl rollout history deployment/order-api -n app
# 预期：列出修订版本；异常时 undo 指回上一版本
kubectl rollout undo deployment/order-api -n app
```

回滚后核对探针、副本与错误率；旧镜像确认仍在仓库可取。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 容器 137 被 OOM 杀 | 内存超 limits 被回收 | top 看内存占用，查泄漏或调大 limits |
| 正常容器被反复重启 | liveness 路径/阈值误判 | 核对存活探针健康路径与启动缓冲 |
| Pod 在跑但不接流量 | readiness 失败或依赖未就绪 | 读就绪条件与探针输出，查下游依赖 |
| drain 节点被卡住 | PDB 下限不满足，副本会腾空 | 查 PDB minAvailable 与当前可用副本 |
| 发布期旧副本被清空 | maxUnavailable 配置过激 | 读滚动策略，改大 maxSurge、收紧不可用比例 |
| 下线时在途请求被断 | 缺 preStop 或宽限期太短 | 核对 lifecycle 与 gracePeriod，进程是否响应 SIGTERM |
| 回滚找不到旧版本 | 旧镜像被清理或无历史记录 | 查镜像仓库保留策略与 rollout history |

## 四、五个坑

1. **不写 requests 只留 limits**
   现象：调度不预留，资源紧张时最先被驱逐，HPA 利用率也算不出。
   原因：把限额当成预留，没按实测留调度余量。
   怎么避免：requests 与 limits 同时配，requests 按历史用量留足。

2. **liveness 指向慢接口**
   现象：启动慢或瞬时抖动的容器被反复判死重启。
   原因：存活探针覆盖了不该由重启解决的场景。
   怎么避免：存活只探真正死锁，慢启动交给 startup，摘流交给 readiness。

3. **多副本服务不配 PDB**
   现象：节点维护或升级时副本被同时腾空，服务中断。
   原因：缺中断保护，自愿中断不受下限约束。
   怎么避免：按副本数配 minAvailable，单副本先扩副本再谈高可用。

4. **maxUnavailable 设成可清空旧副本**
   现象：滚动发布过程在途请求被中断，回退窗口不可用。
   原因：新旧副本没有重叠缓冲。
   怎么避免：用 maxSurge 先起新副本，maxUnavailable 收紧到 0 或小比例。

5. **进程不响应 SIGTERM 靠强杀**
   现象：退出时连接未排空，在途请求中断。
   原因：缺 preStop 与优雅终止，宽限期到被强杀。
   怎么避免：preStop 摘流等待，宽限期覆盖收尾，应用响应终止信号。

## 五、检查清单

```text
[ ] requests/limits 按压测或 VPA 实测配置，top 对照过实际用量
[ ] 堆内存等运行时参数与容器限额比例一致
[ ] liveness/readiness/startup 职责清晰，路径端口与阈值匹配
[ ] 慢启动配 startupProbe，启动期不计入失败次数
[ ] PDB minAvailable 与副本数匹配，drain 不会腾空服务
[ ] 滚动 maxSurge 与 maxUnavailable 配置保留新旧重叠
[ ] 配了 preStop 摘流排空，terminationGracePeriodSeconds 覆盖收尾
[ ] 应用响应 SIGTERM，下线不粗暴中断在途请求
[ ] rollout status/history 可用，回滚指回上一修订版本
[ ] 回滚前确认旧镜像在仓库，回退后核对探针与错误率
```
