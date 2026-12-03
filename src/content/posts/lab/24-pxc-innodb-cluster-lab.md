---
title: PXC 与 InnoDB Cluster 实验：三节点写入冲突与切换
description: 三节点验证 PXC 冲突中止与重试、组复制单主多主模式、杀主切换与应用重连，并划清两种方案适用边界。
date: 2026-01-20
tags: [实验,MySQL,高可用]
---

### 目标：三节点同时写同一行看冲突，杀掉主节点看切换

这个实验在三节点 MySQL 环境上分别观察两套高可用方案：Percona XtraDB Cluster（PXC，基于 Galera 认证复制）与 InnoDB Cluster（基于 Group Replication，配合 MySQL Shell 与 Router）。目标有两个：一是在多个节点同时写同一行，观察写冲突如何被检测、中止，客户端怎么重试；二是杀掉当前主节点，观察选主、新主对外服务以及应用重连的过程。主从复制的延迟、半同步与手工切换另文记录，这里只聚焦多主同步复制下的冲突处理与集群切换。涉及的变量名与行为以所用 MySQL、PXC 版本官方文档为准。

### 两套方案的角色与关键状态变量

PXC 节点通过 wsrep 插件组成集群，事务在本地执行后送到集群做认证，认证通过才在其他节点应用。关键状态变量包括 `wsrep_cluster_status`（集群状态）、`wsrep_connected`、`wsrep_ready`、`wsrep_local_state_uuid`（集群身份）和 `wsrep_local_bf_aborts`（因冲突被中止的本地事务数）。InnoDB Cluster 底层是 Group Replication：组内成员通过复制组同步事务，可配单主（只有主节点接受写）或多主；成员信息在 `performance_schema.replication_group_members`，模式由 `group_replication_single_primary_mode` 控制，集群名是 `group_replication_group_name`。

```sql
-- PXC 关键状态
SHOW STATUS LIKE 'wsrep_cluster_status';
SHOW STATUS LIKE 'wsrep_connected';
SHOW STATUS LIKE 'wsrep_ready';
SHOW STATUS LIKE 'wsrep_local_bf_aborts';
SHOW STATUS LIKE 'wsrep_last_committed';

-- Group Replication 成员与模式
SELECT member_id, member_host, member_port, member_state, member_role
FROM performance_schema.replication_group_members;
SHOW VARIABLES LIKE 'group_replication_single_primary_mode';
```

### PXC 写冲突：wsrep_local_bf_aborts 与重试

PXC 是乐观复制：事务先在本地跑，提交时进入认证流程。两个节点同时修改同一行，后提交的一方认证失败，本地事务被回滚，计入 `wsrep_local_bf_aborts`，客户端收到错误。实验做法：三个节点上各自开一个会话，准备同一行的计数器，循环自增提交；观察冲突节点的中止计数上升、报出死锁或复制冲突类错误。应用侧必须做有限次重试：冲突重试要带退避，不能无限循环；业务设计上尽量把同一行的写集中到固定节点，减少跨节点并发改同一记录。多主同时写是 PXC 的能力，但冲突窗口始终存在，写热点行不适合分散到多节点并发提交。

### Group Replication 的单主与多主模式

Group Replication 单主模式下，组内选一个主节点接受写，其他成员只读；写请求即使连到从节点也会被拒绝，由 MySQL Router 或应用把写路由到主。多主模式允许任意成员写，同样存在冲突检测，冲突事务会被判定失败。实验先在单主模式下确认从节点写被拒，再观察主节点故障后新主选举；多主模式只做对照实验，不在生产默认开启。单主模式行为可预期，适合大多数业务；多主适合能把写按分片隔离、冲突极少的场景。

### 切换演练：节点重启后应用重连

杀掉当前主节点进程，观察组成员踢出故障节点、剩余节点选举新主。PXC 中节点重新加入时通过状态转移补齐缺欠事务；Group Replication 中成员回到组内后按配置恢复角色。切换对应用的影响在于连接：旧主地址失效后，连接池要能探活并重连到新主。用 Router 时由它跟踪组内主角色并更新路由；直连场景应用要监听拓扑变化或配合 VIP/DNS 切换，重试只读事务、重连后再发写事务。演练后核对：新主可写、旧主回接后角色正确、没有出现双主同时接受写。

### 两种方案的适用边界

| 维度 | PXC（Galera） | InnoDB Cluster（Group Replication） |
| --- | --- | --- |
| 复制模型 | 乐观认证复制，多主可写 | 组复制，可单主或多主 |
| 冲突表现 | 认证失败回滚，计入 bf_aborts，应用重试 | 冲突事务判定失败，单主下从节点写直接拒绝 |
| 写入口 | 多节点可写，热点行冲突风险高 | 单主模式写集中到主，行为可预期 |
| 配套组件 | PXC 自身集群，应用侧处理路由 | MySQL Shell 管集群，Router 做路由 |
| 适用场景 | 多活写能按业务隔离、冲突可控 | 通用高可用，单主读写分离配合 Router |

实验记录要补齐两轮观察：一轮是并发写同一行时的中止次数与客户端重试次数，一轮是杀主后新主选举耗时与应用重连次数；两组数据分开记，不要把复制延迟和切换耗时混在同一个指标里。节点回接后还要核对事务是否补齐、位点是否追上，再决定是否把流量切回。

### 本章要点

- 实验先分清两套底座：PXC 看 wsrep 状态变量，InnoDB Cluster 看 replication_group_members 与单主开关
- PXC 乐观认证下并发改同一行会中止本地事务，`wsrep_local_bf_aborts` 计数上升，应用必须有限重试并退避
- Group Replication 单主模式从节点只读，写被拒；多主允许任意节点写但仍有冲突检测，生产默认单主
- 杀主后观察选举新主、旧主回接补齐事务，应用连接池要能探活重连，避免双主同时写
- 选型上写热点集中、冲突难避免时倾向单主方案；多活写只有在按业务隔离、冲突极少时才考虑多主
