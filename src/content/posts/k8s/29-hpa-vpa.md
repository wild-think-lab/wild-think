---
title: K8s 审计与事件：集群里到底发生了什么
description: 集群事件怎么排序排查，审计策略怎么分级落盘，can-i 验证权限，以及回溯谁删了 Deployment 的标准顺序。
date: 2026-11-20
tags: [审计, 事件排查, 权限验证, 合规]
---

### 起因：早上发现一个 Deployment 没了，没人承认动过

早上接班，发现核心命名空间里一个 Deployment 不见了，发布记录里没有删除动作，值班群也没人提。第一件事不是猜是谁手滑，而是先把集群里留过痕迹的地方翻一遍：事件记录、审计日志、权限清单。等到能回答"哪个身份、什么时间、调了什么接口"，事故定性才落得下来。集群本身默认会留事件，审计日志则需要单独开启，这一篇把两条线索串起来：先看事件快速定位，再靠审计回溯操作人。

### 先看事件：get events 怎么排序、看什么

kubelet、调度器、控制器产生的状态变化会落成 Event 对象：调度失败、拉镜像失败、探针失败、副本变更、删除动作，都会在事件里留一条。默认列表不按时间排，直接 `kubectl get events` 读到的是乱序记录，排查必须按时间戳排序：

```bash
kubectl get events --sort-by=.lastTimestamp
kubectl get events -n <namespace> --sort-by=.lastTimestamp
kubectl describe deploy <name>
```

看事件重点抓三类：Warning 级别的失败事件、涉及 Delete、Kill 动作的记录、与时间线对得上的状态变更。describe 某个对象时，末尾 Events 段只列该对象相关记录，比全集群事件更容易定位。事件是排查的第一现场，但字段有限，回答不了"谁调的接口"，那部分要走审计。

事件默认在 etcd 里保留一段时间后被回收，kube-apiserver 的 `--event-ttl` 控制保留时长，默认约一小时；隔夜再查昨天的事件往往已经查不到，事件只适合当班排查。需要长期留存，做法是把事件通过监控链路采集到外部存储（日志平台、对象存储），由采集端负责保留周期，而不是依赖集群内 etcd；事件记录"发生了什么变化"，不记录发起者身份与请求细节，不能替代审计。怎么验证生效：删除一个测试 Pod，立刻按时间排序拉事件，确认删除与 Killing 记录能在时间线里对上；再核对 event-ttl 配置，确认当班时间窗内事件可查。

### 审计策略：audit policy 的 level 与日志落盘

Kubernetes 审计记录的是访问 kube-apiserver 的请求链路：谁、在什么时间、对哪个资源、做了什么操作。审计策略在 API 服务器侧配置，按规则匹配后决定记录级别：

- `None`：不记录。
- `Metadata`：只记请求元数据（用户、时间、资源、动词、来源 IP），不记请求体与响应体，量最小。
- `Request`：记录请求体，不记响应体。
- `RequestResponse`：请求与响应都记，量最大，排障价值最高但成本也最高。

策略文件按规则顺序匹配，命中第一条即定级。典型配置是对变更类操作记 Metadata 起步，对敏感资源按需升级级别；审计日志通过 `--audit-log-path` 指定落盘路径，配合轮转参数控制体积。

```yaml
apiVersion: audit.k8s.io/v1
kind: Policy
rules:
- level: Metadata
  verbs: ["create", "delete", "patch", "update"]
  resources:
  - group: apps
    resources: ["deployments", "statefulsets"]
- level: RequestResponse
  verbs: ["get", "list"]
  resources:
  - group: ""
    resources: ["secrets"]
```

怎么验证生效：在测试集群用一个测试账号执行一次更新或删除，检查审计日志中出现对应用户、动词与资源条目；再 `kubectl explain policy` 核对规则字段与级别取值没有写错。

### 用 can-i 验证权限：谁能删这个资源

回溯之前先盘权限：哪些身份具备删除 Deployment 的权限。`kubectl auth can-i` 可以模拟某用户对某资源的动作，避免直接给生产账号试操作：

```bash
kubectl auth can-i delete deployments
kubectl auth can-i delete deployments --as=alice
kubectl auth can-i delete deployments -n <namespace> --as=alice
kubectl get rolebinding,clusterrolebinding -n <namespace>
```

can-i 返回 yes 只代表权限链条上被授予了，不代表实际操作过；它用来缩小嫌疑人范围：先列出所有 can-i 为 yes 的账号，再拿审计日志按这些身份过滤。反过来，审计里出现一个 can-i 本应为 no 的操作，说明权限绑定或策略本身有漏洞，需要单独追。怎么验证生效：给测试账号绑一个只读 Role，`--as` 模拟后 can-i 应为 no；解绑或换管理员账号后再验，结果随之翻转。

### 审计日志的轮转、采集与回溯

审计日志落在 API 服务器本地文件时，必须配轮转：`--audit-log-maxage` 保留天数、`--audit-log-maxsize` 单个文件大小上限（MB）、`--audit-log-maxbackup` 保留文件个数；不做轮转，日志撑爆磁盘会反过来影响 API 服务。生产上更常见的做法是 audit log 输出到标准输出或文件，由节点日志采集器统一送到集中日志平台，在平台侧按周期留存与检索。

回溯"谁删了这个 Deployment"的标准顺序：先定对象名与命名空间、删除大致时间窗；在审计日志按资源类型 deployments、动词 delete、对象名过滤；取出发起用户、来源 IP、User-Agent；再用 can-i 与绑定关系核对该账号权限是否合理；最后对照操作记录确认是主动删除还是控制器联动。怎么验证生效：在测试环境删除一个测试 Deployment，按上述顺序能从审计日志反查到执行账号与时间，链路闭合再用于生产排查。

### 判断表：排查线索怎么选

| 问题 | 先查什么 | 别指望什么 |
| --- | --- | --- |
| 当班发现 Pod 重启、调度失败 | get events 按时间排序，describe 对象 | 隔夜再翻事件记录 |
| 需要确认谁做了变更、什么时间 | 审计日志按用户、动词、资源过滤 | 事件里找发起者身份 |
| 先缩小可能操作的账号范围 | auth can-i --as 逐个模拟权限 | 直接给生产账号试删除 |
| 敏感配置读取类操作 | 审计级别按需升到 RequestResponse | 全量 RequestResponse，日志成本失控 |
| 长期留存与合规检索 | 采集到外部日志平台并配轮转 | 依赖 etcd 内事件长期保存 |

### 本章要点

- 事件是当班排查第一现场，按 lastTimestamp 排序后先抓 Warning 与删除类记录；它保留时间短、不含身份，回答不了谁操作的。
- 事件由 --event-ttl 控制留存，默认很短，长期留存必须靠外部采集；事件不能替代审计日志。
- 审计级别分 Metadata、Request、RequestResponse，按变更与敏感资源分级配置；级别越细日志量越大，按需升级而不是全开。
- can-i --as 模拟权限缩小嫌疑范围，返回 yes 只代表有权限不代表操作过；审计结果与权限绑定要互相印证。
- 审计日志必须配轮转并集中采集，回溯按资源、动词、对象名与时间窗过滤，取出用户、来源 IP 与 User-Agent 再定性。
