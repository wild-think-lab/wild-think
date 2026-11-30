---
title: 搜索引擎是什么：倒排索引、近实时与分片
module: 进阶篇
summary: 为什么全文检索不能靠 LIKE、segment 不可变意味着什么、refresh 与 translog 各自的作用，再动手装 OpenSearch 验证"写完了却搜不到"。
minutes: 60
---

## 一、先弄懂它是什么

**搜索引擎 = 把"文本切词 → 建倒排表 → 按词反查文档"的索引系统。**

```
数据库的做法：`WHERE content LIKE '%关键词%'` → 全表扫描，10 万行就要秒级
搜索引擎的做法：关键词 → 倒排表 → 文档 ID 列表 → 取回正文
```

**倒排索引长这样**：

```
"缓存"   → [doc1, doc7, doc19]
"穿透"   → [doc1, doc3]
"雪崩"   → [doc1]
```

原文顺序索引（正排：doc → 词）用来取回与打分；倒排（词 → doc）用来快速定位。**这就是"为什么能秒级"的全部秘密。**

**代价同样明确**：索引本身要占空间（通常与原文同量级甚至更大），写入要分词与建表，所以"写慢、读快"。

### 与数据库全文索引、与向量库的区别

| 方案 | 匹配方式 | 适合 | 不适合 |
| --- | --- | --- | --- |
| `LIKE` / `%...%` | 逐字包含 | 小表、精确匹配 | 大数据量、模糊检索 |
| 数据库全文索引（如 PG tsvector） | 分词 + 倒排 | 数据就在库里、量不大 | 海量、复杂打分与聚合 |
| Elasticsearch / OpenSearch | 分词 + 倒排 + 打分 + 聚合 | 站内搜索、日志检索 | 强事务、频繁更新 |
| 向量库（Milvus/pgvector） | 语义相似（embedding） | 语义召回、RAG | 精确关键词、排序可控性 |

**判据**：要"关键词必须命中"→ 倒排；要"意思相近也能搜到"→ 向量；两者都要 → 混合检索（先向量召回，再倒排重排）。

### Lucene 的核心机制（理解 ES 的前提）

```
① 文档写入 → 先进内存 buffer
② refresh（默认 1 秒）→ buffer 里的内容生成一个新的 segment（可被搜索）
③ segment 一旦生成就不可变 —— 所以"更新"= 标记旧文档删除 + 写新文档
④ 删除只是 .del 标记，空间不会立刻释放
⑤ 后台 merge 把小 segment 合并成大 segment（同时真正清理已删文档）
⑥ translog 记录每次写入，用于崩溃恢复（refresh 不等于落盘）
```

**四个直接推论**：

```
① 写完立刻搜不到，最多等 1 秒（refresh_interval）
② 大量更新会让索引膨胀（旧文档要等 merge 才真正消失）
③ refresh 越频繁，写入越慢（每次都要生成新 segment）
④ "删了但磁盘没降" 是正常的，要等 merge 或 force merge
```

### 分片与副本

```
索引 = 若干主分片 + 每个主分片的副本
文档落在哪个分片：hash(_id) mod 主分片数
```

**两个硬约束**：

```
① 主分片数在创建索引时确定，之后不能改（只能 reindex）
② 分片不是越多越好：每个分片都是一个 Lucene 实例，有固定开销（堆内存、文件句柄）
```

**经验值**：

```
单分片 10–50GB 比较健康
节点数 × 每节点分片数 控制在"每 GB 堆 20–25 个分片"以内
按天滚动的日志索引：每天 1 个主分片 + 1 副本即可
```

### 为什么有"写放大"和"深分页限制"

```
写：一条文档 → 内存 buffer + translog + segment + 副本同步（主写成功后转发副本）
读深分页：from=10000&size=10 → 每个分片都要取 10010 条再排序合并 → 内存与 CPU 爆炸
```

**所以默认 `max_result_window=10000`**，超过要改用 `search_after` + 排序字段（或 PIT 快照）。

### 文本分析（analyzer）：中文必须单独处理

```
standard  按字符切分，中文会变成单字（"数据库" → "数""据""库"）
ik_max_word / smartcn  中文分词，按词典切成词
keyword   不分词，整体作为一个词（适合 ID、状态、标签）
text      分词 + 小写 + 去停用词
```

**mapping 里最容易犯的错**：把需要精确匹配的字段建成 `text`，结果 `status=已完成` 被切成两个词，聚合与精确查询全乱。

## 二、动手：单节点 OpenSearch 验证三件事

```bash
docker run -d --name os -p 9200:9200 -p 9600:9600 \
  -e "discovery.type=single-node" \
  -e "OPENSEARCH_INITIAL_ADMIN_PASSWORD=Admin123!@#" \
  opensearchproject/opensearch:2
```

```bash
curl -k -u admin:'Admin123!@#' https://127.0.0.1:9200/_cluster/health?pretty
```

### 验证一：写完立刻搜不到

```bash
# 建索引（1 主 0 副本，单节点必须 0 副本否则 yellow）
curl -k -u admin:'Admin123!@#' -X PUT "https://127.0.0.1:9200/blog" \
 -H 'Content-Type: application/json' -d '{
   "settings": {"number_of_shards": 1, "number_of_replicas": 0},
   "mappings": {"properties": {
     "title": {"type": "text"},
     "status": {"type": "keyword"},
     "created_at": {"type": "date"}
   }}
 }'

curl -k -u admin:'Admin123!@#' -X POST "https://127.0.0.1:9200/blog/_doc/1" \
 -H 'Content-Type: application/json' -d '{"title":"Redis 缓存穿透","status":"draft"}'

curl -k -u admin:'Admin123!@#' "https://127.0.0.1:9200/blog/_count?pretty"
```

**立刻查是 0 条或 1 条不定**，等 1 秒再查就是 1 条——这就是 `refresh_interval`。把 `refresh_interval` 设成 `-1`（关闭自动刷新）后，必须手动 `POST /blog/_refresh` 才能搜到。

### 验证二：更新是"新增 + 标记删除"

```bash
curl -k -u admin:'Admin123!@#' -X POST "https://127.0.0.1:9200/blog/_doc/1" \
 -H 'Content-Type: application/json' -d '{"title":"Redis 缓存击穿","status":"published"}'
curl -k -u admin:'Admin123!@#' "https://127.0.0.1:9200/blog/_stats?pretty" | grep -E "docs|deleted|segments"
```

看 `docs.deleted` 增长——**旧版本没消失，只是被标记**。跑一次 `POST /blog/_forcemerge?max_num_segments=1` 才会真正回收（生产别在高峰期做）。

### 验证三：深分页报错

```bash
curl -k -u admin:'Admin123!@#' "https://127.0.0.1:9200/blog/_search?from=10001&size=10"
```

返回 `Result window is too large`——这不是 bug，是保护。正确做法：

```bash
# 第一次
curl ... -d '{"size":10,"sort":[{"created_at":"asc"},{"_id":"asc"}]}'
# 后续用最后一条的 sort 值做 search_after
curl ... -d '{"size":10,"search_after":["2026-11-30T10:00:00","1"],"sort":[{"created_at":"asc"},{"_id":"asc"}]}'
```

### 观察分片

```bash
curl -k -u admin:'Admin123!@#' "https://127.0.0.1:9200/_cat/shards?v"
curl -k -u admin:'Admin123!@#' "https://127.0.0.1:9200/_cat/indices?v&h=index,health,docs.count,store.size"
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 写完查不到 | refresh 未到 / 查了别的索引 | `_cat/indices`、refresh_interval |
| 精确查询不准 | 字段建成 `text` 被分词 | `_mapping` 里是否 `keyword` |
| 集群 yellow | 副本数 > 数据节点数 | `_cat/shards` 找 unassigned |
| 写入变慢 | refresh 太频繁 / merge 压力 | `_stats` 的 refresh/merge 次数 |
| 磁盘只涨不降 | 删除只打标记 | `docs.deleted` 与 force merge |
| 查询超时 | 分片过多 / 深分页 / 大聚合 | `_nodes/stats` 的 search 队列与耗时 |

## 四、五个坑

1. **一上来就设 10 个分片**：单机跑 10 个分片，每个都在抢堆内存，反而更慢。
2. **把 ID 建成 text**：`order-2026-001` 被切成三段，精确查询与聚合全废。
3. **用 ES 当主存储**：没有事务、更新代价高、恢复慢，删库就真没了。
4. **每天一个索引但不做生命周期管理**：半年后几千个分片，集群元数据都扛不住。
5. **在业务高峰跑 force merge / reindex**：磁盘与 CPU 双爆。

## 五、检查清单

```
[ ] 字段类型逐个确认：精确匹配用 keyword，全文用 text，时间用 date
[ ] 中文内容装了分词插件，并验证过切词结果（_analyze）
[ ] 主分片数一次定对（预估 1–3 年数据量 / 单分片 30GB）
[ ] refresh_interval 与业务实时性匹配（日志类可放到 30s）
[ ] 深分页走 search_after，不用 from+size
[ ] 有 ILM/ISM 策略：滚动、缩容、删除
[ ] 快照（snapshot）到对象存储，且做过恢复演练
```
