---
title: 第 27 章 · 部署 PostgreSQL 高可用集群
module: 进阶篇
summary: Patroni 加 etcd 搭一主两从库，HAProxy 读写分离，演练切换并备份。
minutes: 50
---

## 一、先弄懂它是什么

把数据库高可用想成一支值班车队：主库是当班司机，负责接单写入；两个从库是副驾，随时跟着路线；etcd 是调度台，用投票决定谁当班，避免两辆车同时开一条线；HAProxy 是门口的调度员，写单子只递给当班司机，读单子可以分给副驾。

一句话定义：Patroni 是 PostgreSQL 的高可用编排器，负责选主、提升与复活从库；etcd 作为分布式共识存储保存集群状态、提供仲裁；HAProxy 按健康检查把写流量只发主库、读流量可分发到从库。边界：本章讲一主两从加三节点 etcd 的拓扑、切换演练与读写分离，不讲 PostgreSQL 调优、分区表与流复制之外的同步方案。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| Patroni | PostgreSQL HA 编排进程，每库一个，负责选主、promote、demote 与复活旧主 |
| etcd | 分布式键值存储，这里承担分布式配置存储与选主仲裁，不存业务数据 |
| WAL | 预写日志，主库先写 WAL 再传送到从库重放，是流复制的数据来源 |
| 复制延迟 | 从库重放落后主库的字节数；延迟越大，切换时可能丢的数据越多 |
| 脑裂 | 网络分区后两个节点都认为自己是主并接受写入，导致数据分叉 |
| patronictl | Patroni 命令行工具，用于 list 查看角色、switchover 手动切换、failover 故障接管 |
| pg_rewind | 旧主回归时把分叉的 WAL 回退到一致位点，不必全量重建数据目录 |
| HAProxy | 负载均衡器，这里按 Patroni REST 的健康检查端点区分主从后端 |

## 二、动手：搭一主两从并演练一次切换

**Step 1｜确认前提：三台 etcd 先组成健康仲裁**

为什么：选主共识依赖多数派，etcd 必须是奇数节点，三节点容忍一台失联；先把 etcd 集群跑健康，再接 Patroni。

```bash
# etcd 三节点初始化，地址用保留段 192.0.2.51/52/53
ETCD_NAME=etcd1
ETCD_INITIAL_CLUSTER="etcd1=http://192.0.2.51:2380,etcd2=http://192.0.2.52:2380,etcd3=http://192.0.2.53:2380"
ETCD_INITIAL_CLUSTER_STATE=new
```

```bash
etcdctl member list -w table
# 预期：三行成员，peer 地址与初始集群清单一致
etcdctl endpoint health --cluster
# 预期：三个端点均返回 healthy
```

偏差排查：成员列表缺节点，先查 2380 端口连通性与防火墙；多数派丢失时 etcd 不可写，Patroni 无法选主。

**Step 2｜装 PostgreSQL，写复制相关参数与 Patroni 配置**

为什么：Patroni 会接管数据库启停，不要再用系统自带的 postgresql 服务常驻；`wal_level`、发送端与热备开关先打开，Patroni 配置指向 etcd 并声明数据目录与复制账号。

```bash
sudo dnf install -y postgresql16-server postgresql16-contrib
sudo /usr/pgsql-16/bin/postgresql-16-setup initdb
```

```conf
# postgresql.conf
listen_addresses = '*'
wal_level = replica
max_wal_senders = 10
hot_standby = on
```

```yaml
# /etc/patroni.yml（pg1，192.0.2.51；其余两台改 name、listen 与 connect_address）
scope: pg-cluster
namespace: /service/
name: pg1
restapi: { listen: 192.0.2.51:8008, connect_address: 192.0.2.51:8008 }
etcd3: { hosts: 192.0.2.51:2379,192.0.2.52:2379,192.0.2.53:2379 }
bootstrap:
  dcs:
    ttl: 30
    loop_wait: 10
    retry_timeout: 10
    maximum_lag_on_failover: 1048576
    postgresql: { use_pg_rewind: true, parameters: { synchronous_commit: "on" } }
postgresql:
  listen: 192.0.2.51:5432
  connect_address: 192.0.2.51:5432
  data_dir: /data/pg
  authentication:
    replication: { username: replicator, password: 复制账号密码 }
    superuser: { username: postgres, password: 超级用户密码 }
```

偏差排查：Patroni 起不来，先看 REST 端口 8008 是否被占、etcd 地址是否可达；数据目录权限属主必须是 postgres 用户。

**Step 3｜启动 Patroni，用 patronictl list 核对一主两从**

为什么：集群是否健康要看角色与延迟，而不是看进程在跑；正常状态是一个 Leader、其余 Replica，lag 接近 0。

```bash
sudo systemctl enable --now patroni
patronictl -c /etc/patroni.yml list
# 预期：list 输出一个 Leader（pg1），pg2、pg3 为 Replica，Lag in MB 为 0
```

偏差排查：某节点一直未加入，先看 Patroni 日志里的复制连接报错；Lag 持续偏大，查从库 IO 与网络带宽，必要时调大 WAL 发送端参数。

**Step 4｜配 HAProxy：写流量只进主，读流量可分从库**

为什么：应用必须连入口而不是某台库 IP；Patroni REST 的 `/primary` 只有主返回 200，`/replica` 从库返回 200，HAProxy 据此分后端，避免把写发给从库。

```conf
# /etc/haproxy/haproxy.cfg
listen pg-primary
  bind *:5433
  option httpchk GET /primary
  http-check expect status 200
  default-server inter 3s fall 2 rise 3
  server pg1 192.0.2.51:5432 check port 8008
  server pg2 192.0.2.52:5432 check port 8008
  server pg3 192.0.2.53:5432 check port 8008
listen pg-replica
  bind *:5434
  option httpchk GET /replica
  http-check expect status 200
  default-server inter 3s fall 2 rise 3
  server pg1 192.0.2.51:5432 check port 8008
  server pg2 192.0.2.52:5432 check port 8008
  server pg3 192.0.2.53:5432 check port 8008
```

```bash
sudo systemctl enable --now haproxy
# 预期：5433 后端只剩主库健康，5434 后端为两个从库
```

偏差排查：健康检查全 DOWN，先从 HAProxy 机器 `curl` 各库 8008 端口的 `/primary` 与 `/replica`；端口不通查防火墙与 Patroni REST 监听地址。

**Step 5｜切换演练、端到端验收、回滚与备份**

为什么：自动切换必须亲手演练一次，记录应用报错时长；验收要在新主写一条数据再读回；备份覆盖基础备份、WAL、配置与 etcd 快照，回滚靠切回主库或还原备份。

```bash
# 手动切换：pg1 交棒给 pg2；预期 pg2 变 Leader、pg1 变 Replica，新主 lag 为 0
patronictl -c /etc/patroni.yml switchover --master pg1 --candidate pg2
# 故障接管：主库不可用时指定 pg3；预期剩余节点选出新主，旧主经 pg_rewind 追平回归
patronictl -c /etc/patroni.yml failover --candidate pg3
# 端到端验收：应用经 5433 写入一条测试记录再读回；预期一致，切换瞬间应用重试不崩溃
# 备份：pg_basebackup 加 WAL 归档，打包 patroni.yml 与 postgresql.conf，etcdctl snapshot save
sudo tar -czf patroni-config-日期.tar.gz /etc/patroni.yml /var/lib/pgsql
# 预期：备份目录有基础备份、WAL 归档、配置包与 etcd 快照四件套
```

回滚：演练切换后想退回原主，再跑一次 switchover 指定原节点；真故障且新主数据有问题时，停掉分歧节点，用基础备份加 WAL 归档按时间点恢复；etcd 状态损坏则从快照恢复。回滚后 `patronictl list` 确认角色唯一、lag 为 0，再做一次写入读回。

偏差排查：切换后应用仍写旧主，先按下一节五因逐条查；旧主无法回归，检查 pg_rewind 是否开启、复制账号权限是否正确。

## 三、判据表

这张表左边是屏幕上真实会出现的现象，中间是最可能的根因，右边是先敲的命令或先查的检查点。

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| list 里出现两个 Leader | 网络分区脑裂，或 etcd 多数派丢失 | `etcdctl endpoint health --cluster`，核对 DCS 锁与各节点 Patroni 日志 |
| 从库 Lag 持续偏大 | 从库 IO 跟不上、网络带宽不足或 WAL 堆积 | 看从库 IO 与网络，查 `pg_stat_replication` 的 replay 位点 |
| HAProxy 主库后端全 DOWN | 8008 健康检查端口不通，或 REST 监听地址错误 | 从 HAProxy 机器 `curl 节点:8008/primary`，查防火墙与监听地址 |
| 切换后应用连旧主写失败 | 连接串写死 IP，或连接池持有旧长连接 | 核对应用入口是否为 5433，查连接池是否重建并带健康检查 |
| 旧主回归一直失败 | 未开 pg_rewind，复制账号权限不足 | 核对 patroni.yml 的 use_pg_rewind，查复制账号与数据目录权限 |
| etcd 不可写 | 三节点丢了两台，多数派无法形成 | `etcdctl member list` 与 endpoint health，恢复离线成员 |
| 切换时丢了最后一段数据 | 用异步复制，从库未确认主库就返回 | 核对 synchronous_commit 与 synchronous_standby_names 设置 |

## 四、五个坑

1. **应用直连某台数据库 IP**：为了调试方便，连接串直接写主库地址。后果是一切换，应用还盯着旧主，新主收不到写入；应用必须连 HAProxy 入口或 VIP，由入口按健康检查分流。
2. **连接池不做健康检查**：连接池长期复用旧连接，不探活。后果是切换后旧连接指向已降为从库的节点，写入被拒；连接池要配空闲探活与失效连接剔除，切换后能重建到新主。
3. **DNS 缓存拖住旧地址**：入口域名解析结果被系统或应用长时间缓存。后果是切换后仍解析到旧主机器；要缩短 TTL，排查时先清本机 DNS 缓存并验证解析结果。
4. **HAProxy 后端未刷新**：健康检查间隔太长或 rise/fall 参数过松。后果是旧主已降级，代理仍把写流量发过去；按 inter、fall、rise 调短检测周期，切换后确认后端列表刷新。
5. **从没做过切换演练**：以为自动切换开箱即用，不在停机窗口演练。后果是真故障时才发现健康检查端口不通、应用无重试、旧主回不来；每季度至少一次 switchover 演练，记录中断时长与失败点。

## 五、检查清单

```text
[ ] etcd 三节点 endpoint health 全 healthy，成员列表完整
[ ] patronictl list 为一主两从，Lag 接近 0，无重复 Leader
[ ] 应用连接串指向 HAProxy 入口（5433 写 / 5434 读），不直连库 IP
[ ] 连接池有健康检查与重建能力，应用带超时与重试，不持有陈旧长连接
[ ] 做过一次 switchover 演练，观察应用中断时长、代理跟随与旧主回归
[ ] 备份含基础备份、WAL 归档、Patroni/PG 配置包与 etcd 快照
[ ] 知道回滚路径：再次 switchover 退回原主，或用基础备份加 WAL 做时间点恢复
[ ] 有复制延迟告警、主库切换告警，旧主可经 pg_rewind 追平回归
```
