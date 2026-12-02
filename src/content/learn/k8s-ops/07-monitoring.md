---
title: 第 7 章 · 监控与日志：集群侧要盯什么
module: 熟练篇
summary: 四类监控对象与关键阈值，事件与日志采集链路，五个"监控装了却看不见故障"的原因。
minutes: 50
---

## 一、先弄懂它是什么

监控像小区物业的值班台：保安只看大门进出车辆（节点状态），看不见住户家里水管漏不漏水（业务错误率）；值班台必须同时盯着门岗、住户、公共设施和报修记录，哪一层缺了，出事时都只能靠猜。

一句话定义：集群监控是把节点、工作负载、集群组件、业务四类对象的指标、事件与日志持续采集下来，设阈值告警并留痕排查；它只负责"看见并留下证据"，不负责自动修复，自愈由控制器与探针完成。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 指标（metric） | 随时间采集的数值，如 CPU 使用率、重启次数，通常带 Prometheus 风格名称 |
| 阈值 | 人为设定的告警界线，如磁盘 80% 警告、90% 严重，超过就触发通知 |
| 工作负载 | 由控制器管理的一组 Pod，如 Deployment、StatefulSet、DaemonSet |
| 集群组件 | kube-apiserver、etcd、scheduler、controller-manager、CNI 等控制面与网络组件 |
| 事件（Event） | Kubernetes 对象上记录的短时记录，如调度失败、拉取镜像失败，默认保留时间有限 |
| fsync 延迟 | etcd 把数据刷盘的耗时，刷盘慢说明磁盘是瓶颈，会拖慢整个控制面 |
| 日志采集链路 | 容器 stdout/stderr 落到节点文件后，由采集器汇入日志平台并带上 Pod 标签的过程 |

## 二、动手：把四类对象的指标和事件先摸一遍

**Step 1｜确认前提：监控链路在不在**

为什么：先确认采集器与指标端点存在，后面查不到指标才不会误判成"集群没数据"。

```bash
kubectl get pods -n kube-system
# 预期：能看到采集相关 Pod（如 Prometheus、node-exporter、日志采集 DaemonSet）处于 Running
kubectl top nodes
# 预期：列出各节点 CPU 与内存用量；若 top 命令无数据，说明 metrics-server 未就绪
```

偏差排查：`kubectl top` 报 metrics 服务不可用，先查 metrics-server Pod 是否 Running；采集器没起，后面所有指标命令都看不到数。

**Step 2｜节点侧：CPU、内存、磁盘与 inode 一起盯**

为什么：磁盘满与 inode 满都会让节点上的新 Pod 起不来，只盯 CPU 内存会漏掉这两类慢性故障。

```bash
kubectl describe node （节点名） | grep -A 12 "Allocated resources"
# 预期：看到 CPU/内存 requests 与 limits 分配情况；再到节点上用 df -h 与 df -i 看容量与 inode
```

PromQL 示例（在监控平台查询框执行）：

```promql
node_filesystem_avail_bytes{mountpoint="/"} < 0.2 * node_filesystem_size_bytes{mountpoint="/"}
node_filesystem_files_free{mountpoint="/"} < 0.15 * node_filesystem_files{mountpoint="/"}
# 预期：磁盘剩余不足 20%、inode 剩余不足 15% 的挂载点被列出；超过阈值即告警
```

偏差排查：磁盘占用高但找不到大文件，先查 inode 是否耗尽（大量小文件）；日志目录与容器运行时数据目录要分开看。

**Step 3｜工作负载：可用副本、重启次数与 OOM**

为什么：Pod 一直 Running 不代表健康，反复重启但每次都能起来的循环崩溃，只看状态列会被漏掉。

```promql
kube_deployment_status_replicas_unavailable > 0
increase(kube_pod_container_status_restarts_total[15m]) > 3
increase(kube_pod_container_status_last_terminated_reason{reason="OOMKilled"}[10m]) > 0
# 预期：不可用副本数大于 0、15min 内重启超过 3 次、出现 OOMKilled 被分别列出
```

偏差排查：重启次数高时，用 `kubectl logs -p` 看上一次容器退出前的输出；OOMKilled 多是内存 limit 给小了，先核对 limit 与实际用量。

**Step 4｜集群组件：apiserver 延迟与 etcd fsync**

为什么：组件变慢是全局性故障的前兆，apiserver 请求堆积、etcd 刷盘慢，会表现为全集群操作卡顿，但节点指标依然全绿。

```promql
histogram_quantile(0.99, sum(rate(apiserver_request_duration_seconds_bucket[5m])) by (le)) > 1
histogram_quantile(0.99, rate(etcd_disk_wal_fsync_duration_seconds_bucket[5m])) > 0.5
# 预期：apiserver p99 延迟超过 1s、etcd fsync p99 超过 500ms 的序列被列出
```

偏差排查：etcd fsync 持续偏高，先看 etcd 所在磁盘是否与高 IO 业务共盘、是否为普通机械盘；apiserver 延迟高再核对是否有大对象全量列表请求。

**Step 5｜事件与日志：把短命证据采进平台**

为什么：Event 默认只保留很短时间，现场过了就查不到；日志必须带上命名空间、Pod、容器标签，才能按服务过滤。

```bash
kubectl events --types=Warning -A
# 预期：列出全集群 Warning 事件；先确认本地能看到，再核对是否已被采集器汇入日志平台
kubectl logs -n app （Pod名） --tail=50
# 预期：能看到该 Pod 最近 50 行标准输出；标签缺失时日志平台里无法按服务检索
```

偏差排查：日志平台查不到某服务，先看采集 DaemonSet 是否在该节点上运行、标签是否带了 namespace 与 container；事件没留存就复盘不了调度与拉取失败的经过。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `kubectl top` 无数据 | metrics-server 未就绪或未安装 | `kubectl get pods -n kube-system` 查 metrics-server 状态 |
| 节点磁盘告警但 df 显示空间充足 | inode 耗尽，大量小文件占满索引 | 节点上执行 `df -i` 对比 inode 使用率 |
| Pod 反复重启但状态列常显示 Running | 循环崩溃，每次重启间隔短 | `kubectl logs -p` 看上次退出前输出与退出原因 |
| 容器被 OOMKilled | 内存 limit 小于实际用量 | `kubectl describe pod` 看 Last State 与内存 limit 设置 |
| 全集群 kubectl 操作都卡顿 | etcd 刷盘慢或 apiserver 请求堆积 | 查 etcd fsync p99 与 apiserver 请求延迟指标 |
| 调度失败但节点指标全绿 | 资源碎片、亲和性或 PDB 占用导致 Pending | `kubectl events` 与 `kubectl describe pod` 看 Pending 原因 |
| 日志平台里无法按服务检索 | 采集侧没带 namespace、Pod 标签 | 核对采集器配置与日志流标签映射 |

## 四、五个坑

1. **只监控节点指标**：CPU、内存、磁盘都绿，不代表业务正常；Pod 崩溃循环、调度失败、错误率升高都不在节点指标里。必须把工作负载与业务指标一并纳入，否则值班台只看得见机器，看不见服务。
2. **没有业务层指标**：节点全绿时，业务接口错误率、延迟、QPS 可能已经很差。缺业务指标的监控只能发现机器故障，发现不了发布后接口 5xx 激增这类问题。
3. **事件不采集只留在本地**：Event 是最短命的故障证据，保留期一过现场就消失。没把 Warning 事件汇入日志平台，事后复盘"为什么 Pod Pending"只能靠回忆和猜测。
4. **告警阈值直接用默认值**：每个集群的容量、负载与服务特性不同，默认阈值要么全是噪音，要么什么都不报。阈值要按本集群历史利用率与业务 SLA 逐项设定，并分级到可行动。
5. **漏掉集群组件指标**：etcd 慢、apiserver 堆积属于全局性故障，节点和业务指标未必先报警。只盯节点与工作负载，会在全集群诡异变慢时找不到指向组件的证据。

## 五、检查清单

```text
[ ] 会用 kubectl top nodes 与 describe node 读出节点 CPU、内存与分配情况
[ ] 知道磁盘与 inode 要分开盯，会用 df -h 与 df -i 核对
[ ] 会用重启次数与 OOMKilled 指标发现循环崩溃，并用 logs -p 追退出原因
[ ] 会查 apiserver p99 延迟与 etcd fsync 延迟，识别全局性变慢前兆
[ ] 会用 kubectl events 列出 Warning，并确认事件已采集进日志平台
[ ] 知道日志必须带命名空间、Pod、容器标签才能按服务过滤
[ ] 能按本集群容量设定分级阈值，而不是直接套用默认值
[ ] 在练习环境故意制造一次重启或告警，验证监控链路确实能报出来
```
