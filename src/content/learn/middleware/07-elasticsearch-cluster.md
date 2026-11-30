---
title: Elasticsearch 集群与查询：分片、refresh 与慢查询
module: 进阶篇
summary: 分片是并行的单位、副本是高可用的单位、refresh 决定"多快能看到"，三个机制解释了 ES 的绝大多数反常现象。
minutes: 55
---

## 一、先弄懂它是什么

**ES 是"把 Lucene 索引切成多个分片，再把查询分发到所有分片做归并"的系统。**

```
索引（Index）
  └─ 分片（Shard，一个 Lucene 实例，不可再分）
       └─ 副本（Replica，分片的完整拷贝，用于读负载与容灾）
```

**三条硬规则**：

```
① 主分片数（number_of_shards）**创建后不能改**，只能重建索引 + reindex
② 副本数（number_of_replicas）可以随时改，调大后集群会自动复制
③ 写请求先到主分片，再同步到副本；读请求可以打到任意分片/副本
```

### refresh 与"写完看不到"

```
写入 → 内存缓冲 + translog → refresh（默认 1s）→ 生成新的 segment → 可被搜索
```

**这解释了"刚写入查不到"**：默认 1 秒才 refresh，不是数据丢了。需要立即可见可显式 `?refresh=true`（代价是频繁小 segment）。

```
flush：把内存刷到磁盘并清空 translog（默认 30s / translog 满时）
merge：后台把小 segment 合并成大 segment，控制文件数量
```

### 查询为什么慢：三种典型

```
① 分片过多 → 一次查询打到几百个分片，协调节点归并爆炸
② 深度分页（from + size 很大）→ 每个分片都要返回前 N 条再排序
③ 脚本/正则/通配前缀 → 无法利用倒排索引，逐文档计算
```

**深度分页的正确解法**：`search_after`（游标）或 `scroll`（快照遍历），不用 `from`。

### 分片数怎么估算

```
经验：单分片 10~50GB；分片数 = 数据总量 / 30GB，向上取整
分片数上限参考：单节点不超过 20~30 个分片（含副本）
小索引（< 1GB）用 1 个分片，别切成 5 个
```

**判据**：集群 `_cat/shards` 里出现大量几百 MB 的小分片 → 该重建索引合并。

### 集群颜色与常见原因

```
green  全部主副分片就绪
yellow 主分片就绪，副本未分配（单节点集群的常态）
red    有主分片未分配 → 数据不完整
```

**yellow 不是故障**，是"副本没地方放"；单节点部署必然 yellow，除非把副本设为 0。

## 二、动手：本地起一个单节点并观察 refresh

```bash
docker run -d --name es -p 9200:9200 \
  -e discovery.type=single-node \
  -e ES_JAVA_OPTS="-Xms1g -Xmx1g" \
  -e xpack.security.enabled=false \
  docker.elastic.co/elasticsearch/elasticsearch:8.13.4

# 等 20 秒后
curl -s localhost:9200/_cluster/health?pretty
```

```bash
# 建索引：1 主 0 副（单节点）
curl -s -XPUT localhost:9200/orders -H 'Content-Type: application/json' -d '{
  "settings": {"number_of_shards": 1, "number_of_replicas": 0, "refresh_interval": "1s"},
  "mappings": {"properties": {"order_id": {"type":"keyword"}, "amount": {"type":"scaled_float","scaling_factor":100}, "ts": {"type":"date"}}}
}'

# 写入一条后立刻查（大概率查不到），再等 1 秒查
curl -s -XPOST localhost:9200/orders/_doc/1 -H 'Content-Type: application/json' \
  -d '{"order_id":"o1","amount":12.34,"ts":"2026-11-30T10:00:00+08:00"}'
curl -s "localhost:9200/orders/_count?pretty"
sleep 1
curl -s "localhost:9200/orders/_count?pretty"
```

**观察点**：第一次 `_count` 为 0，1 秒后变 1 —— 这就是 refresh 的可见性延迟。再看 `_cat/shards` 与 `_cat/indices?v`，确认分片与文档数。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 写入后查不到 | 未 refresh（默认 1s） | `refresh_interval` |
| 查询越来越慢 | 分片过多 / 深度分页 | `_cat/shards`、from+size |
| 集群 yellow | 副本无处分配（单节点） | `_cat/shards` UNASSIGNED |
| 集群 red | 主分片丢失（节点掉线/磁盘满） | `_cluster/allocation/explain` |
| 写入被拒 429 | 写队列满（索引跟不上） | `thread_pool.write.queue` |
| 磁盘水位告警 | 分片未合并、副本过多 | `_cat/allocation`、水位设置 |
| 聚合很慢 | 高基数字段做 terms 聚合 | fielddata、doc_values |

## 四、五个坑

1. **默认 5 分片建小索引**：几百万条数据切成 5 份，纯属浪费。
2. **改 number_of_shards**：改不了，只能 reindex，很多人以为能动态调。
3. **用 `from+size` 翻到第 100 页**：协调节点内存直接爆。
4. **把 `text` 字段拿来做精确匹配**：分词后匹配不上，应该用 `keyword`。
5. **生产开 `xpack.security=false`**：等于把数据裸奔在 9200。

## 五、检查清单

```
[ ] 分片数按数据量估，小索引 1 分片
[ ] 需要精确匹配/聚合的字段用 keyword
[ ] 深度分页用 search_after，不用 from+size
[ ] refresh_interval 按业务可见性要求调
[ ] 集群颜色与未分配分片有监控
[ ] 生产开启认证，9200 不对公网开放
```
