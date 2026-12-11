---
title: Elasticsearch 集群与查询：分片、refresh 与慢查询
module: 进阶篇
summary: 分片是并行的单位、副本是高可用的单位、refresh 决定"多快能看到"，三个机制解释了 ES 的绝大多数反常现象。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「middleware」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

**ES 是"把 Lucene 索引切成多个分片，再把查询分发到所有分片做归并"的系统。**

```
索引（Index）
  └─ 分片（Shard，一个 Lucene 实例，不可再分）
       └─ 副本（Replica，分片的完整拷贝，用于读负载与容灾）
```

三条硬规则：

```
① 主分片数创建后不能改，只能重建索引 + reindex
② 副本数可随时改，调大后集群自动复制
③ 写请求先到主分片，再同步副本；读可打任意分片/副本
```

### 选主与脑裂

多节点集群启动时要由合格节点选出主节点，负责元数据与分片分配：

```
cluster.initial_master_nodes：首次集群引导时列出有资格选主的节点
discovery.seed_hosts：种子地址，节点据此互相发现
脑裂：网络分区后两侧各自选主，元数据分叉 → 新版 ES 靠法定票数（quorum）避免
```

判据：多节点集群必须明确引导与种子配置；节点掉线后看 `cluster.health` 与选主结果，分区未恢复前不要反复重启节点。

### 分片与副本规划

```
经验：单分片 10~50GB；分片数 ≈ 数据总量 / 30GB 向上取整
单节点分片数（含副本）一般不超过 20~30 个
小索引（<1GB）用 1 分片，不要切成 5 个
```

副本是高可用单位：主分片在某节点丢失，副本可提升为主；副本也分担读负载。单节点集群副本无处可放，必然 yellow。

### refresh 与"写完看不到"

```
写入 → 内存缓冲 + translog → refresh（默认 1s）→ 生成新 segment → 可被搜索
```

刚写入查不到，默认 1 秒才 refresh，不是数据丢了；需要立即可见可显式 `?refresh=true`，代价是频繁小 segment。flush 把内存刷到磁盘并清 translog；merge 后台合并小 segment。

### 集群颜色含义

```
green   全部主副分片就绪
yellow  主分片就绪，副本未分配（单节点常态）
red     有主分片未分配 → 数据不完整
```

yellow 不是故障，是副本没地方放；red 需要立即查主分片丢失原因。

### 写入拒绝 es_rejected_execution

写队列或线程池满时，新写请求被拒绝，返回 `es_rejected_execution`。常见原因：索引跟不上写入速率、分片过多、磁盘水位高、大批量导入未限流。判据：先看写线程池队列与拒绝计数，再判断是容量不足还是突发写入。

一套合格的 ES 集群理解与一套不合格的，差别在选主清楚、分片规划有数、未分配与拒绝可定位：

- 合格：引导与种子配置明确，分片副本按数据量规划，健康颜色与未分配分片可查，写入拒绝按线程池定位。
- 不合格：小索引切 5 分片，改主分片数以为能动态调，yellow 当故障，red 不查 allocation，写入拒绝就加副本。

**底线：主分片数建后不可改；副本可调；引导配置明确；颜色先分 yellow/red；未分配看 allocation explain；写入拒绝先看线程池与水位。**

## 二、动手：本地起一个单节点并观察 refresh

1. 起单节点并看集群健康：

```
$ docker run -d --name es -p 9200:9200 \
  -e discovery.type=single-node \
  -e ES_JAVA_OPTS="-Xms1g -Xmx1g" \
  docker.elastic.co/elasticsearch/elasticsearch:8.13.4

$ curl -s localhost:9200/_cluster/health?pretty
{
  "cluster_name" : "docker-cluster",
  "status" : "yellow",
  "active_shards" : 1,
  "unassigned_shards" : 1
}
```

预期：单节点副本无处分配，`status` 为 yellow；`unassigned_shards` 为副本，不是主分片丢失。

2. 建索引并观察可见性延迟：

```
$ curl -s -XPUT localhost:9200/orders -H 'Content-Type: application/json' -d '{
  "settings": {"number_of_shards": 1, "number_of_replicas": 0, "refresh_interval": "1s"},
  "mappings": {"properties": {"order_id": {"type":"keyword"}, "amount": {"type":"scaled_float","scaling_factor":100}, "ts": {"type":"date"}}}
}'
$ curl -s -XPOST localhost:9200/orders/_doc/1 -H 'Content-Type: application/json' \
  -d '{"order_id":"o1","amount":12.34,"ts":"2026-11-30T10:00:00+08:00"}'
$ curl -s "localhost:9200/orders/_count?pretty"
{ "count" : 0 }
```

```
$ sleep 1
$ curl -s "localhost:9200/orders/_count?pretty"
{ "count" : 1 }
```

预期：第一次 `_count` 为 0，1 秒后变 1，即 refresh 可见性延迟。

3. 查未分配分片原因：

```
$ curl -s localhost:9200/_cat/shards/orders?v
index  shard prirep state      docs
orders 0     p      STARTED    1
orders 0     r      UNASSIGNED

$ curl -s localhost:9200/_cluster/allocation/explain?pretty
{ "unassigned": { "reason": "NODE_LEFT" } }
```

预期：`UNASSIGNED` 分片用 allocation explain 看具体原因；单节点副本未分配属正常，主分片 UNASSIGNED 才是 red。

4. 看写入拒绝与线程池：

```
$ curl -s localhost:9200/_cat/thread_pool/write?v
node_name  active  queue  rejected
es-node-1  2       0      137
```

预期：`rejected` 持续增长即写入被拒；结合队列长度与磁盘水位判断是突发批量还是容量不足。

**演练要求**：引导与种子配置说清；分片副本按数据量规划；健康颜色能区分 yellow/red；未分配分片用 explain 定位；写入拒绝看写线程池；refresh 延迟可复现。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 写入后查不到 | 未 refresh（默认 1s） | refresh_interval 与显式 refresh |
| 集群 yellow | 副本无处分配（单节点） | _cat/shards 的 UNASSIGNED 副本 |
| 集群 red | 主分片丢失（节点掉线/磁盘满） | allocation/explain 与节点状态 |
| 写入被拒 es_rejected_execution | 写队列满或线程池打满 | write 线程池 active/queue/rejected |
| 查询越来越慢 | 分片过多或深度分页 | _cat/shards 与 from+size |
| 磁盘水位告警 | 分片未合并或副本过多 | _cat/allocation 与水位设置 |
| 选主反复抖动 | 引导/种子配置或网络分区 | initial_master_nodes 与 seed_hosts |
| 聚合很慢 | 高基数字段做 terms 聚合 | fielddata 与 doc_values |

## 四、五个坑

1. **默认 5 分片建小索引**
   现象：几百万条数据切成 5 份，分片归并开销大于收益。
   原因：没按数据量估算分片数。
   怎么避免：小索引 1 分片，单分片控制在 10~50GB。

2. **以为主分片数能动态改**
   现象：想调 number_of_shards，发现索引已建不可变。
   原因：主分片数创建后固定。
   怎么避免：建索引前按总量规划，扩容走重建索引加 reindex。

3. **from+size 翻到很深的页**
   现象：协调节点内存暴涨，查询超时。
   原因：每分片都返回前 N 条再排序。
   怎么避免：深分页用 search_after 或 scroll，不用大 from。

4. **text 字段拿来做精确匹配**
   现象：分词后精确值匹配不上。
   原因：text 被分词，精确匹配应用 keyword。
   怎么避免：需要精确匹配与聚合的字段建 keyword 子字段。

5. **多节点集群引导配置缺失**
   现象：节点加入后选主混乱，元数据分叉风险。
   原因：initial_master_nodes 与 seed_hosts 未明确。
   怎么避免：首次引导列出合格主节点，种子地址固定，扩容按法定票数加入。

## 五、检查清单

```
[ ] 分片数按数据量估，小索引 1 分片
[ ] 副本数与高可用要求匹配，单节点副本为 0
[ ] 多节点 initial_master_nodes 与 seed_hosts 配置明确
[ ] 精确匹配/聚合字段用 keyword
[ ] 深度分页用 search_after，不用 from+size
[ ] refresh_interval 按业务可见性要求调整
[ ] 集群颜色与未分配分片有监控
[ ] 未分配主分片用 allocation explain 定位
[ ] 写入拒绝看 write 线程池与磁盘水位
[ ] 生产开启认证，9200 不对公网开放
```
