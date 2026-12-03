---
title: Milvus 与 pgvector：向量库到底选哪个
description: 向量库选型：四类方案在数据量、过滤能力、一致性、运维成本上取舍，各给建表或建集合片段与一条查询示例。
date: 2026-08-18
tags: [AI,向量库,选型]
---

### 起因：已有 Postgres 业务库，要不要为向量单独上一套集群

团队起初在 Postgres 存业务数据，RAG 需求上来后沿用现有库加向量扩展，几千到几万条还行；涨到几十万、过滤变复杂后查询变慢，又纠结要不要迁专用库。选型容易被"专用库一定更快"或"现有库最省事"带偏，实际要在规模、过滤、一致性、运维成本四维度对比。本篇覆盖四类方案，各给建表片段与一条查询，讲清适配规模、过滤配合、一致性差别与运维代价，以及选完才后悔的判据。

### 四个对比维度：先明确各自权重

选型前先把四个维度的权重排出来：数据量决定索引方案能否承载，过滤能力决定元数据条件与向量检索能否高效配合，一致性要求决定能否接受最终一致，运维成本决定团队能不能长期扛住。

四类方案在四个维度上的定位差别明显：pgvector 适配中小规模、与业务库同库，过滤复用 SQL 并强依赖索引，事务与业务数据一致，运维成本最低；Milvus 面向大规模分布式分片，标量过滤配合向量检索，集群最终一致、需关注副本，运维成本最高；Qdrant 适配中大规模、可单体可集群，负载过滤较灵活，集群最终一致，组件少于 Milvus；ES kNN 适合已有 ES 栈做关键词加向量混合检索，过滤与全文天然结合，近实时可见，运维沿用现有 ES 体系。

数据量阈值没有绝对数字，要看维度、索引类型和延迟 SLA：小规模用专用库属于过度运维，大规模塞关系库会在索引和过滤上撞墙。过滤能力要结合真实查询：是纯向量相似度，还是必须按租户、时间、类型等标量条件先筛再算相似度，后者对过滤效率要求高。一致性方面，业务数据与向量必须同事务保证不脱节时，同库方案优势明显；独立向量库要接受写入到可检索之间的短暂延迟。运维成本要看团队已有技能：已经熟练 Postgres 就低估 pgvector 迁移收益，已经维护 ES 则 kNN 复用现有栈更现实。

### pgvector：与业务数据同库，SQL 过滤直接复用

pgvector 是 Postgres 扩展，向量和业务表存在一起，能用普通 SQL 做标量过滤，事务一致性和业务数据同源，运维沿用现有数据库体系。适合中小规模、向量与业务记录强绑定、不想新增存储栈的场景。

```sql
-- 安装扩展并建表，向量列指定维度
CREATE EXTENSION vector;
CREATE TABLE docs (
  id bigserial PRIMARY KEY,
  title text,
  tenant_id int,
  embedding vector(1536)
);
-- 建向量索引（ivfflat 或 hnsw，按规模选择）
CREATE INDEX ON docs USING hnsw (embedding vector_cosine_ops);

-- 带标量过滤的相似度查询
SELECT id, title, embedding <=> '{{query_vec}}' AS distance
FROM docs
WHERE tenant_id = 7
ORDER BY embedding <=> '{{query_vec}}'
LIMIT 10;
```

边界要清楚：pgvector 规模上来后索引维护、写入放大和内存占用会成为瓶颈，多副本、分片能力弱于专用系统；跨库一致性需要自己处理。过滤走 SQL 能复用现有权限与约束，但复杂过滤在大表上仍要靠合适的普通索引配合。适合把向量当作业务表的一个附属字段，而不是独立的海量检索系统。

### Milvus：大规模分布式，分片与副本独立扩展

Milvus 是专用分布式向量库，面向海量向量，支持分片、副本和多种索引，标量字段与向量一起建模。适合数据量大、检索延迟要求高、能承担独立集群运维的团队。

```python
# 建集合与 HNSW 索引（示例）
from pymilvus import Collection, CollectionSchema, FieldSchema, DataType
fields = [
    FieldSchema(name="id", dtype=DataType.INT64, is_primary=True),
    FieldSchema(name="tenant_id", dtype=DataType.INT64),
    FieldSchema(name="embedding", dtype=DataType.FLOAT_VECTOR, dim=1536),
]
# 加载集合后建索引：index_type HNSW, M/efConstruction 见运维篇

# 带标量表达式的向量检索
res = coll.search(
    data=[query_vec],
    anns_field="embedding",
    expr="tenant_id == 7",
    limit=10,
    output_fields=["title"],
)
```

取舍：Milvus 能力强但组件多、部署与升级复杂，数据到可检索有短暂延迟，一致性是分布式最终一致；索引参数和容量规划需要专门运维。它把向量检索从业务库剥离，业务库不再承载检索压力，但要多维护一套存储和备份体系。数据规模还没到瓶颈时，上 Milvus 带来的运维负担可能超过性能收益。

### Qdrant 与 ES kNN：各自复用现有栈的路线

Qdrant 是 Rust 写的向量库，单体起步、可扩集群，payload 过滤表达灵活，部署组件比分布式大集群轻，适合中大规模且希望过滤能力较强的团队。

```python
# Qdrant 建集合与 payload 索引（示例）
# client.create_collection("docs", vectors={"size": 1536, "distance": "Cosine"})
# client.create_payload_index("docs", field_name="tenant_id", field_schema="keyword")
# 查询时用 query_points 带 filter 条件
```

ES kNN 适合已经有 Elasticsearch 栈的场景：向量检索和全文检索在同一引擎，混合检索（关键词加向量）天然配合，过滤复用 ES 查询 DSL。代价是向量索引占用大量堆与磁盘，大规模纯向量场景成本不低，且 near real-time 的可见性要接受。

```json
// ES kNN 查询示例：先过滤再向量召回
{
  "query": {
    "bool": {
      "filter": [{ "term": { "tenant_id": 7 } }],
      "knn": {
        "field": "embedding",
        "query_vector": [0.1, 0.2],
        "k": 10,
        "num_candidates": 100
      }
    }
  }
}
```

### 选型判据与常见后悔点

判据回到实际约束：现有技术栈、数据增长预测、过滤复杂度、一致性要求和团队运维能力。先按当前与一年后的规模估算，不要为远期可能的规模现在就背上重集群。

| 后悔信号 | 选型上的根源 | 补救方向 |
| --- | --- | --- |
| 几万条就上专用集群 | 规模误判，运维负担大于收益 | 回落同库方案，延迟到规模瓶颈再迁 |
| 大表过滤慢 | 标量索引与向量索引没配合 | 先补过滤索引，再评估是否换库 |
| 写入后立刻检索不到 | 没接受独立库的最终一致延迟 | 对齐业务可接受延迟，调整刷新策略 |
| 已有 ES 却另起纯向量库 | 没复用混合检索栈 | 评估 kNN 复用现有集群 |
| 业务与向量必须同事务 | 选了独立库又要求强一致 | 回同库方案或补双写一致性校验 |

迁移成本也要计入：换向量库要迁数据、重建索引、回归评测，前期在原型阶段就用目标方案跑通真实数据量级。选型结论写成可复核的记录：规模假设、过滤条件、一致性要求、运维投入，半年后对照实际增长复盘是否需要调整。

### 本章要点

- 对比权重排在数据量、过滤能力、一致性、运维成本四项上，按团队现有技能和真实查询场景定取舍。
- pgvector 与业务同库、SQL 过滤直接复用、事务一致，适合中小规模，大规模受索引与内存瓶颈限制。
- Milvus 面向大规模分布式分片副本，检索能力强但组件多、最终一致，运维投入最高。
- Qdrant 过滤灵活、部署较轻；ES kNN 复用现有栈做关键词加向量混合检索，纯大规模向量成本偏高。
- 几类后悔信号：规模误判上重集群、过滤索引缺失、没接受最终一致延迟、没复用现有栈、强一致需求配了独立库。
- 原型阶段用目标方案跑真实量级，记录规模假设与一致性要求，事后对照增长复盘调整。
