---
title: 第 2 章 · 发布与不中断
module: 入门篇
summary: 滚动策略与 PDB 配合，优雅退出三件事，双版本兼容，以及发布后报错的断点定位。
minutes: 40
---

## 一、先弄懂它是什么

一次不中断发布像餐厅换菜单：不能先把旧客人都赶出去再上新手艺，而要先让新学徒在后场备菜、能独立接客了，再一桌一桌换过来；换下来的旧学徒也要把手头这桌客人服务完才能离场。中间任何一步抢跑，客人都会撞见门口没人、上错菜。

一句话定义：发布是用滚动更新把旧副本逐步换成新副本的过程，靠 maxSurge/maxUnavailable 控制节奏、PDB 保护最低容量、优雅退出保证在途请求收尾；不中断的前提是新旧版本在接口、数据、消息上互相兼容。边界：本章讲工作负载层面的发布与回滚；渐进式发布策略（金丝雀、蓝绿）在交付章节展开。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 滚动更新 | 先加新副本、再减旧副本，逐步替换的默认发布方式 |
| maxSurge | 滚动期间最多允许超出期望副本数的实例数量 |
| maxUnavailable | 滚动期间最多允许不可用的实例数量，设 0 即不降可用 |
| PDB | PodDisruptionBudget，约束自愿中断时最少保留的副本数 |
| preStop | 容器被终止前先执行的钩子，用于摘流量前的缓冲 |
| SIGTERM | 终止信号，应用收到后应开始优雅关闭并退出 |
| terminationGracePeriodSeconds | 宽限期，超时后才发 SIGKILL 强杀 |
| 双版本兼容 | 灰度期间新旧实例同时在线，必须能互相读写数据与消息 |
| 灰度 | 先让一小部分流量到新版本，观察指标再逐步放量 |
| 回滚 | 把工作负载恢复到上一个 ReplicaSet 的操作 |

## 二、动手：配出一次可以安全滚动的发布

**Step 1｜前提：确认副本数与健康基线**

为什么：单副本滚动必然中断，探针不通时新副本会被反复重建；发布前先确认基线是多副本、探针反映真实可用。

```bash
kubectl get deploy app
# 预期：READY 副本数等于期望副本数，且副本数大于 1
kubectl get endpoints app
# 预期：ENDPOINTS 非空，说明后端有就绪实例在接流量
```

偏差排查：副本数为 1 先扩到 2 以上；Endpoints 为空先修 readiness，不要在实例不可用时直接发新版本。

**Step 2｜配置滚动策略与 PDB**

为什么：maxUnavailable 设 0 保证滚动期间不降可用副本，maxSurge 留出先扩后缩的空间；PDB 在节点维护或突发驱逐时守住最低在线数。

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: app
spec:
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxUnavailable: 0
      maxSurge: 25%
  template:
    spec:
      terminationGracePeriodSeconds: 30
```

```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: app-pdb
spec:
  minAvailable: 2
  selector:
    matchLabels:
      app: app
```

```bash
kubectl apply -f app.yaml
kubectl apply -f pdb.yaml
# 预期：策略与 PDB 创建成功；drain 时 PDB 会拒绝把副本降到 minAvailable 以下
```

偏差排查：PDB 导致 drain 卡住是保护生效，不是故障；先补副本或调低 PDB 上限再维护。

**Step 3｜配好优雅退出三件事**

为什么：摘流量、处理在途请求、超时强杀是三个独立环节，缺一个就会出现连接被掐断的 502；preStop 给代理规则留传播时间，应用收到 SIGTERM 后主动收尾。

```yaml
spec:
  template:
    spec:
      containers:
      - name: app
        lifecycle:
          preStop:
            exec:
              command: ["/bin/sh", "-c", "sleep 5"]
```

```bash
# 应用侧必须做到：捕获 SIGTERM，停止接新请求，等待在途请求结束后退出
# 预期：收到终止信号后先关闭监听端口，处理完连接，再以 0 退出码结束
```

偏差排查：没有 preStop 时摘流量与进程退出同时发生，代理规则还没传播完就有请求打到已退出容器；宽限期给得太短，长事务会被 SIGKILL 截断。

**Step 4｜发布前核对双版本兼容**

为什么：灰度期间新旧实例同时在线，接口删字段、数据改格式、消息换结构都会让另一侧读不懂；兼容必须在写代码时设计，不能上线后补救。

```text
接口：新版本只新增字段，不删除、不改旧字段语义；废弃字段分两阶段清理
数据：新表新列先双写、读旧格式，稳定后再切读新格式，最后清理旧结构
消息：消费者必须同时接受旧格式与新格式，生产者不跳过兼容期
```

```bash
kubectl rollout history deploy app
# 预期：列出历史修订版本；回滚时按历史版本定位
```

偏差排查：灰度期间报错指向旧版本读新格式数据，说明数据兼容没做到位；先停止放量，回滚后再补兼容层。

**Step 5｜分档灰度、观察指标再全量**

为什么：一次全量把风险集中到同一步；先少量副本验证，看过错率与延迟无异常再逐步放量。

```bash
# 先更新镜像到新版本，滚动会自动按策略替换
kubectl set image deploy app app=registry.example.com/app:1.1.0
kubectl rollout status deploy app
# 预期：rollout 等待直至新副本全部就绪；超时或卡住即中断放量
```

偏差排查：灰度档错误率上升，立刻执行 Step 6 回滚；不要边观察边继续加副本，把问题面扩大。

**Step 6｜演练回滚，并定位“发布成功但用户报错”**

为什么：回滚路径必须在没出事时练过；发布事件成功不代表用户侧正常，要按请求链路逐段找断点。

```bash
kubectl rollout undo deploy app
kubectl rollout status deploy app
# 预期：回到上一修订版本；旧 ReplicaSet 重新接管流量
```

定位顺序：readiness 是否只查了健康路径而没查依赖、ConfigMap 改了但 Pod 没重启、新域名解析或证书链不全、灰度缓存被新旧版本串写、副本间时钟时区不一致导致令牌判断出错。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 滚动期间偶发 502，旧副本一退出就报错 | 缺 preStop，摘流量与退出同时发生 | 查 lifecycle.preStop；确认代理规则传播有缓冲 |
| 新副本 Ready 但请求打到报错实例 | readiness 只探健康路径，没查数据库等依赖 | `kubectl describe pod` 看 readiness；补依赖检查 |
| drain 卡在 evicting pod | PDB 保护最低副本数，不允许继续驱逐 | `kubectl describe pdb`；补副本或调整 minAvailable |
| 回滚后应用读不了数据库 | 新版本写了新格式数据，旧版本不兼容 | 查数据变更是否双写；回滚前确认向前兼容 |
| 灰度后部分用户缓存读写出错 | 新旧版本写入了彼此不兼容的缓存格式 | 核对缓存 key 与序列化结构；隔离版本缓存 |
| 新域名浏览器报错、curl 却正常 | 证书链不全或解析只在部分节点生效 | 检查证书链与 DNS 解析；核对 TLS 配置 |
| 滚动一直卡住，副本新旧混杂 | 新副本 readiness 失败或探针过激误杀 | `kubectl logs` 新副本；看 Events 里的探针失败记录 |

## 四、五个坑

1. **单副本也走滚动发布**：只有一个实例时，策略再精细也必须先停旧再启新，期间必然有空窗。发布前把关键服务扩到至少两个副本，并配好 PDB 守住容量。
2. **只配探针不处理 SIGTERM**：应用收到终止信号后立刻退出，在途的请求、队列消费与数据库事务被截断；即便有 preStop，应用侧不优雅关闭照样丢请求。必须捕获信号、排空队列再退出。
3. **发布时顺手改了字段名或数据结构**：灰度期间新旧实例并存，删改字段会让另一侧解析失败，且问题只在混合流量下出现，很难复现。接口、数据、消息三类兼容要在发布清单里逐项打勾。
4. **maxUnavailable 与 PDB 互相打架**：策略允许降副本、PDB 又守着下限，节点维护时驱逐被反复阻断，发布节奏卡死。先按副本规模定好 minAvailable，再决定滚动百分比，两者口径要一致。
5. **把 rollout 成功当成用户侧成功**：控制器只看副本就绪，不代表下游依赖、缓存、证书都正常；发布后必须看过错率、延迟与业务日志。只盯 rollout status 就收尾，问题会在放量后才暴露。

## 五、检查清单

```text
[ ] 发布前确认副本数大于 1，且 Endpoints 有就绪实例
[ ] 滚动策略写了 maxUnavailable: 0 与合理的 maxSurge
[ ] 关键服务配了 PDB，minAvailable 与副本规模匹配
[ ] 容器配了 preStop，宽限期足够应用排空在途请求
[ ] 应用能正确捕获 SIGTERM 并优雅退出，而不是被 SIGKILL 截断
[ ] 接口、数据、消息三类兼容项在发布前逐项核对过
[ ] 灰度分档放量，每档看过错率与延迟，异常即停
[ ] 演练过 rollout undo，知道回滚后还要核对数据兼容性
```
