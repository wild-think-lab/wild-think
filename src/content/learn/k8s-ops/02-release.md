---
title: 第 2 章 · 发布与不中断
module: 入门篇
summary: 滚动策略与 PDB 配合，优雅退出三件事，双版本兼容，以及发布后报错的断点定位。
minutes: 40
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「k8s-ops」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

一次不中断发布像餐厅换菜单：不能先把旧客人都赶出去再上新手艺，而要先让新学徒在后场备菜、能独立接客了，再一桌一桌换过来；换下来的旧学徒也要把手头这桌客人服务完才能离场。中间任何一步抢跑，客人都会撞见门口没人、上错菜。发布是用滚动更新把旧副本逐步换成新副本的过程，靠 maxSurge/maxUnavailable 控制节奏、PDB 保护最低容量、优雅退出保证在途请求收尾；不中断的前提是新旧版本在接口、数据、消息上互相兼容。本章讲工作负载层面的发布与回滚；节点故障与容量在节点章节，金丝雀、蓝绿等渐进式策略在交付章节。

### 滚动更新与节奏参数

滚动更新是先加新副本、再减旧副本，逐步替换的默认发布方式。maxSurge 是滚动期间最多允许超出期望副本数的实例数量；maxUnavailable 是滚动期间最多允许不可用的实例数量，设 0 即不降可用。maxUnavailable 设 0 保证滚动期间不降可用副本，maxSurge 留出先扩后缩的空间。

### PDB 与最低容量

PDB 是 PodDisruptionBudget，约束自愿中断时最少保留的副本数。它在节点维护或突发驱逐时守住最低在线数；drain 卡在 evicting pod 是保护生效，不是故障。PDB 与滚动策略口径要一致，先按副本规模定 minAvailable，再决定滚动百分比。

### 优雅退出三件事

摘流量、处理在途请求、超时强杀是三个独立环节，缺一个就会出现连接被掐断的 502。preStop 是容器被终止前先执行的钩子，用于摘流量前的缓冲；SIGTERM 是终止信号，应用收到后应开始优雅关闭并退出；terminationGracePeriodSeconds 是宽限期，超时后才发 SIGKILL 强杀。preStop 给代理规则留传播时间，应用收到 SIGTERM 后主动收尾。

### 双版本兼容边界

灰度期间新旧实例同时在线，必须能互相读写数据与消息。接口上新版本只新增字段，不删除、不改旧字段语义；数据上新表新列先双写、读旧格式，稳定后再切读新格式；消息上消费者必须同时接受旧格式与新格式。兼容必须在写代码时设计，不能上线后补救。

### 灰度放量与回滚

灰度是先让一小部分流量到新版本，观察指标再逐步放量。一次全量把风险集中到同一步，先少量副本验证，看过错率与延迟无异常再逐步放量。回滚是把工作负载恢复到上一个 ReplicaSet 的操作，回滚路径必须在没出事时练过。rollout 成功只代表副本就绪，不代表下游依赖、缓存、证书都正常。

### 发布后报错的断点定位

发布事件成功不代表用户侧正常，要按请求链路逐段找断点。定位顺序包括 readiness 是否只查了健康路径而没查依赖、ConfigMap 改了但 Pod 没重启、新域名解析或证书链不全、灰度缓存被新旧版本串写、副本间时钟时区不一致导致令牌判断出错。灰度档错误率上升，立刻回滚，不要边观察边继续加副本。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 滚动更新 | 先加新副本再减旧副本，逐步替换 |
| maxSurge | 滚动期最多超出期望副本数的实例数 |
| maxUnavailable | 滚动期最多不可用实例数，0 即不降可用 |
| PDB | 约束自愿中断最少保留副本数 |
| preStop | 容器终止前先执行的钩子 |
| SIGTERM | 终止信号，应用收到后优雅关闭退出 |
| 宽限期 | 超时后才发 SIGKILL 强杀 |
| 双版本兼容 | 灰度期新旧实例同时在线，能互读写 |
| 灰度 | 小部分流量到新版本，观察再放量 |
| 回滚 | 恢复到上一个 ReplicaSet 的操作 |

合格发布与抢跑上线的差别在副本基线、节奏参数、优雅退出、兼容设计、放量观察：

- 合格：多副本基线，maxUnavailable 为 0 配 PDB，preStop 加信号捕获排空在途，接口数据消息兼容，分档灰度看指标，回滚演练过。
- 不合格：单副本走滚动，只配探针不处理 SIGTERM，顺手改字段数据结构，策略与 PDB 打架，把 rollout 成功当用户侧成功。

**底线：发布前多副本且 Endpoints 有就绪实例；maxUnavailable 为 0、maxSurge 留空间；PDB 守最低容量；优雅退出靠 preStop、信号捕获、宽限期；新旧版本接口数据消息兼容；分档灰度看过错率延迟；回滚路径提前演练。**

## 二、动手：配出一次可以安全滚动的发布

1. 确认副本数与健康基线：

```bash
kubectl get deploy app
kubectl get endpoints app
# 预期：READY 副本等于期望副本且大于 1；ENDPOINTS 非空有就绪实例
```

2. 配置滚动策略与 PDB：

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

3. 配好优雅退出三件事：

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
# 应用侧捕获 SIGTERM，停止接新请求，等待在途请求结束后退出
# 预期：收到信号后先关闭监听端口，处理完连接，再以 0 退出码结束
```

4. 核对双版本兼容：

```text
接口：新版本只新增字段，不删除不改旧字段语义；废弃字段分两阶段清理
数据：新表新列先双写读旧格式，稳定后切读新格式，最后清理旧结构
消息：消费者同时接受旧格式与新格式，生产者不跳过兼容期
```

5. 分档灰度并演练回滚：

```bash
kubectl set image deploy app app=registry.example.com/app:1.1.0
kubectl rollout status deploy app
kubectl rollout history deploy app
# 预期：rollout 等待新副本全部就绪；history 列出历史修订供回滚定位
```

```bash
kubectl rollout undo deploy app
kubectl rollout status deploy app
# 预期：回到上一修订版本，旧 ReplicaSet 重新接管流量
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 滚动期间偶发 502，旧副本退出就报错 | 缺 preStop，摘流量与退出同时发生 | 查 lifecycle.preStop，确认代理规则传播有缓冲 |
| 新副本 Ready 但请求打到报错实例 | readiness 只探健康路径，没查依赖 | describe pod 看 readiness，补依赖检查 |
| drain 卡在 evicting pod | PDB 保护最低副本数，不允许继续驱逐 | describe pdb，补副本或调整 minAvailable |
| 回滚后应用读不了数据库 | 新版本写了新格式数据，旧版本不兼容 | 查数据变更是否双写，回滚前确认向前兼容 |
| 灰度后部分用户缓存读写出错 | 新旧版本写入彼此不兼容的缓存格式 | 核对缓存 key 与序列化结构，隔离版本缓存 |
| 新域名浏览器报错 curl 却正常 | 证书链不全或解析只在部分节点生效 | 检查证书链与 DNS 解析，核对 TLS 配置 |
| 滚动一直卡住副本新旧混杂 | 新副本 readiness 失败或探针过激误杀 | logs 新副本，看 Events 探针失败记录 |

## 四、五个坑

1. **单副本也走滚动发布**
   现象：策略再精细也必须先停旧再启新，期间有空窗。
   原因：只有一个实例，无法先扩后缩。
   怎么避免：关键服务发布前扩到至少两个副本，配好 PDB 守容量。

2. **只配探针不处理 SIGTERM**
   现象：在途请求、队列消费与数据库事务被截断。
   原因：应用收到信号立刻退出，即便有 preStop 也不优雅关闭。
   怎么避免：捕获信号、排空队列与在途请求再退出。

3. **发布时顺手改字段名或数据结构**
   现象：混合流量下另一侧解析失败，问题很难复现。
   原因：灰度期新旧并存，删改字段破坏兼容。
   怎么避免：接口、数据、消息三类兼容在发布清单逐项打勾。

4. **maxUnavailable 与 PDB 互相打架**
   现象：节点维护时驱逐被反复阻断，发布节奏卡死。
   原因：策略允许降副本，PDB 又守下限，口径不一致。
   怎么避免：先按副本规模定 minAvailable，再定滚动百分比，两者口径一致。

5. **把 rollout 成功当成用户侧成功**
   现象：放量后问题才暴露，下游依赖缓存证书已异常。
   原因：控制器只看副本就绪，不代表用户侧正常。
   怎么避免：发布后看过错率、延迟与业务日志，不只盯 rollout status。

## 五、检查清单

```
[ ] 发布前确认副本数大于 1，且 Endpoints 有就绪实例
[ ] 滚动策略写了 maxUnavailable 为 0 与合理 maxSurge
[ ] 关键服务配了 PDB，minAvailable 与副本规模匹配
[ ] 容器配了 preStop，宽限期足够应用排空在途请求
[ ] 应用能正确捕获 SIGTERM 并优雅退出，不被 SIGKILL 截断
[ ] 接口、数据、消息三类兼容项发布前逐项核对过
[ ] 灰度分档放量，每档看过错率与延迟，异常即停
[ ] 演练过 rollout undo，知道回滚后还要核对数据兼容性
[ ] 知道 readiness 要查依赖，不只探健康路径
[ ] 发布后核对缓存、证书、域名解析与时钟时区，不只看副本就绪
```
