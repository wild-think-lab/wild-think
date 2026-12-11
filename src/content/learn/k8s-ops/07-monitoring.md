---
title: 第 7 章 · 监控与日志：集群侧要盯什么
module: 熟练篇
summary: 四类监控对象与关键阈值，事件与日志采集链路，五个"监控装了却看不见故障"的原因。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「k8s-ops」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

监控像小区物业的值班台：保安只看大门进出车辆即节点状态，看不见住户家里水管漏不漏水即业务错误率；值班台必须同时盯着门岗、住户、公共设施和报修记录，哪一层缺了，出事时都只能靠猜。集群监控是把节点、工作负载、集群组件、业务四类对象的指标、事件与日志持续采集下来，设阈值告警并留痕排查；它只负责看见并留下证据，不负责自动修复，自愈由控制器与探针完成。这一章讲四类监控对象与关键阈值、事件与日志采集链路，以及监控装了却看不见故障的常见原因。指标体系与告警设计在可观测性章节，这里聚焦集群侧要盯什么。

### 指标、阈值与四类对象

指标是随时间采集的数值，如 CPU 使用率、重启次数，通常带 Prometheus 风格名称。阈值是人为设定的告警界线，如磁盘 80% 警告、90% 严重，超过就触发通知。四类对象分别是节点、工作负载、集群组件、业务。工作负载是由控制器管理的一组 Pod，如 Deployment、StatefulSet、DaemonSet；集群组件是 kube-apiserver、etcd、scheduler、controller-manager、CNI 等控制面与网络组件。

### 节点侧要盯的资源

节点不只盯 CPU 与内存，磁盘满与 inode 满都会让新 Pod 起不来。磁盘看剩余空间，inode 看剩余索引节点，大量小文件会耗尽 inode 而空间仍充足。日志目录与容器运行时数据目录要分开看。节点指标反映机器资源，不直接代表服务健康。

### 工作负载：副本、重启与 OOM

Pod 一直 Running 不代表健康，反复重启但每次都能起来的循环崩溃，只看状态列会被漏掉。要盯可用副本数、重启次数与 OOMKilled 退出原因。重启次数高时看上一次容器退出前的输出；OOMKilled 多是内存 limit 给小了，先核对 limit 与实际用量。

### 集群组件：全局性前兆

组件变慢是全局性故障的前兆。apiserver 请求堆积、etcd 刷盘慢，会表现为全集群操作卡顿，但节点指标依然全绿。etcd fsync 延迟是 etcd 把数据刷盘的耗时，刷盘慢说明磁盘是瓶颈，会拖慢整个控制面。这类指标不盯，全集群诡异变慢时找不到指向组件的证据。

### 事件与日志采集链路

事件（Event）是 Kubernetes 对象上记录的短时记录，如调度失败、拉取镜像失败，默认保留时间有限。日志采集链路是容器 stdout/stderr 落到节点文件后，由采集器汇入日志平台并带上 Pod 标签的过程。Event 是最短命的故障证据，现场过了就查不到；日志必须带命名空间、Pod、容器标签，才能按服务过滤。

### 阈值分级与可行动性

每个集群的容量、负载与服务特性不同，默认阈值要么全是噪音，要么什么都不报。阈值要按本集群历史利用率与业务 SLA 逐项设定，并分级到可行动：警告级提示关注，严重级触发通知与处置。监控的价值在于告警能指向明确对象与动作，而不是堆一堆无人看的曲线。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 指标 | 随时间采集的数值，如 CPU 使用率、重启次数 |
| 阈值 | 人为设定的告警界线，超过触发通知 |
| 工作负载 | 控制器管理的一组 Pod |
| 集群组件 | 控制面与网络等基础组件 |
| 事件 | 对象上记录的短时调度与失败记录 |
| fsync 延迟 | etcd 刷盘耗时，慢则磁盘是瓶颈 |
| 日志链路 | 容器输出经采集器汇入平台并带标签 |
| OOMKilled | 容器因超内存 limit 被终止的退出原因 |

合格监控与只看节点绿不绿的差别在四类对象全覆盖、事件日志留痕、组件指标盯全局、阈值按本集群设定：

- 合格：节点磁盘 inode 一起盯，工作负载看副本重启 OOM，组件看 apiserver 与 etcd 延迟，事件汇入平台，日志带标签，阈值分级可行动。
- 不合格：只盯节点 CPU 内存，缺业务指标，事件不采集只留本地，阈值套默认值，漏掉集群组件指标。

**底线：监控覆盖节点、工作负载、组件、业务四类；磁盘与 inode 分开盯；循环崩溃看重启次数与 OOM；组件延迟是全局变慢前兆；事件短命要及时采集；日志带标签才能检索；阈值按本集群 SLA 分级。**

## 二、动手：把四类对象的指标和事件先摸一遍

1. 确认监控链路在不在：

```bash
kubectl get pods -n kube-system
kubectl top nodes
# 预期：采集相关 Pod 处于 Running；top 列出节点 CPU 内存，无数据则 metrics-server 未就绪
```

2. 节点侧看资源分配：

```bash
kubectl describe node 节点名 | grep -A 12 "Allocated resources"
# 预期：看到 CPU/内存 requests 与 limits；再到节点上 df -h 与 df -i 看容量与 inode
```

3. 工作负载指标查询：

```promql
kube_deployment_status_replicas_unavailable > 0
increase(kube_pod_container_status_restarts_total[15m]) > 3
increase(kube_pod_container_status_last_terminated_reason{reason="OOMKilled"}[10m]) > 0
# 预期：不可用副本、15 分钟重启超 3 次、出现 OOMKilled 被分别列出
```

4. 集群组件延迟查询：

```promql
histogram_quantile(0.99, sum(rate(apiserver_request_duration_seconds_bucket[5m])) by (le)) > 1
histogram_quantile(0.99, rate(etcd_disk_wal_fsync_duration_seconds_bucket[5m])) > 0.5
# 预期：apiserver p99 超 1s、etcd fsync p99 超 500ms 的序列被列出
```

5. 事件与日志核对：

```bash
kubectl events --types=Warning -A
kubectl logs -n app Pod名 --tail=50
# 预期：列出全集群 Warning 事件；看到该 Pod 最近 50 行标准输出
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| kubectl top 无数据 | metrics-server 未就绪或未安装 | get pods -n kube-system 查 metrics-server 状态 |
| 节点磁盘告警但 df 空间充足 | inode 耗尽，大量小文件占满索引 | 节点上 df -i 对比 inode 使用率 |
| Pod 反复重启但状态常显示 Running | 循环崩溃，每次重启间隔短 | logs -p 看上次退出前输出与退出原因 |
| 容器被 OOMKilled | 内存 limit 小于实际用量 | describe pod 看 Last State 与内存 limit |
| 全集群 kubectl 操作卡顿 | etcd 刷盘慢或 apiserver 请求堆积 | 查 etcd fsync p99 与 apiserver 请求延迟 |
| 调度失败但节点指标全绿 | 资源碎片、亲和性或 PDB 占用 | events 与 describe pod 看 Pending 原因 |
| 日志平台无法按服务检索 | 采集侧没带 namespace、Pod 标签 | 核对采集器配置与日志流标签映射 |
| 事件复盘找不到现场 | Warning 事件未采集，保留期已过 | 核对采集器是否汇入事件到日志平台 |

## 四、五个坑

1. **只监控节点指标**
   现象：CPU 内存磁盘全绿，服务却已经出问题。
   原因：Pod 崩溃循环、调度失败、错误率升高不在节点指标里。
   怎么避免：把工作负载与业务指标一并纳入，不只盯机器。

2. **没有业务层指标**
   现象：节点全绿，接口错误率延迟 QPS 已经很差。
   原因：缺业务指标，只能发现机器故障。
   怎么避免：纳入接口错误率、延迟、QPS，覆盖发布后 5xx 激增这类问题。

3. **事件不采集只留在本地**
   现象：事后复盘 Pod Pending 原因只能靠回忆。
   原因：Event 保留期短，Warning 事件没汇入平台。
   怎么避免：把 Warning 事件采集进日志平台，保留调度与拉取失败经过。

4. **告警阈值直接用默认值**
   现象：阈值要么全是噪音，要么什么都不报。
   原因：未按本集群容量与 SLA 设定。
   怎么避免：按历史利用率与业务 SLA 逐项设定，分级到可行动。

5. **漏掉集群组件指标**
   现象：全集群诡异变慢，找不到指向组件的证据。
   原因：只盯节点与工作负载，没看 etcd 与 apiserver。
   怎么避免：纳入组件延迟指标，识别全局性变慢前兆。

## 五、检查清单

```
[ ] 会用 top nodes 与 describe node 读出节点 CPU、内存与分配情况
[ ] 知道磁盘与 inode 分开盯，会用 df -h 与 df -i 核对
[ ] 会用重启次数与 OOMKilled 发现循环崩溃，logs -p 追退出原因
[ ] 会查 apiserver p99 延迟与 etcd fsync 延迟，识别全局前兆
[ ] 会用 events 列出 Warning，并确认事件已采集进日志平台
[ ] 知道日志必须带命名空间、Pod、容器标签才能按服务过滤
[ ] 能按本集群容量设定分级阈值，不直接套默认值
[ ] 理解节点指标绿不代表业务健康，需补工作负载与业务指标
[ ] 知道 etcd 与 apiserver 变慢是全局性故障前兆
[ ] 在练习环境制造一次重启或告警，验证监控链路能报出来
```
