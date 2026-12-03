---
title: ELK 检索调优实验：mapping、分片与查询三处下手
description: 同一批百万条日志做对照实验，从字段映射、分片数量、查询上下文三处调优，用 profile 定位耗时并落成模板。
date: 2025-06-23
tags: [实验,ELK,索引]
---

### 目标：同一批 100 万条日志，三种改法各测一次耗时

这个实验不搭日志平台（采集与栈搭建另文记录），只做检索调优对照：准备同一批约 100 万条结构化日志，固定几条典型查询（按状态码过滤、按路径关键词聚合、按时间段范围查询），先跑基线记录耗时，再分别从 mapping 字段类型、分片数量、查询写法三处改法各测一轮，最后把有效结论固化成索引模板。通过判据是：同一查询在改动后耗时可重复地下降，且 `profile` 能指出去掉的是哪一段开销；改完之后不能出现聚合拿不到字段或结果不一致的问题。实验基于 Elasticsearch 常见版本，字段能力与默认值以官方文档为准。

### 实验环境与基线查询

单机起一个 ES 节点，分配足够堆内存，单索引灌入同样的日志样本。基线先确认数据量、分片数和基线查询耗时：

```bash
# 确认索引文档数与分片设置
curl -s "http://127.0.0.1:9200/logs-*" | jq '.[].settings.index | {number_of_shards, number_of_replicas}'
curl -s "http://127.0.0.1:9200/_count?q=status:500" | jq .count

# 基线查询：状态码过滤 + 接口路径聚合
curl -s "http://127.0.0.1:9200/logs-2025-06-23/_search" -H 'Content-Type: application/json' -d'
{
  "size": 0,
  "query": { "range": { "@timestamp": { "gte": "now-1h" } } },
  "aggs": { "by_path": { "terms": { "field": "path.keyword", "size": 20 } } }
}'
```

基线记录三项：查询总耗时 `took`、命中数、聚合桶数。后续每轮改动前后各跑多次取稳定值，避免首轮冷缓存造成的偶然低值。注意样本量太小时分片与缓存差异看不出来，100 万条量级才能反映 fan-out 与聚合开销。

### mapping：text 与 keyword，doc_values 与 fielddata

第一个调优点是字段类型。`text` 字段会被分词，适合全文检索，分词后的词项进倒排索引；`keyword` 不分词，整体作为一个精确值，适合过滤、排序和聚合。日志里的状态码、接口路径、主机名这类要做 terms 聚合或精确匹配的字段，应该用 `keyword`；如果误建成 `text`，聚合时要走 `.keyword` 子字段，或者被迫加载 fielddata。

`doc_values` 是为排序、聚合、字段取值准备的列存结构，keyword、数值、日期字段默认开启，落盘存储、不占堆内存。`fielddata` 是 text 字段在内存里加载的反向结构，默认关闭；一旦为了聚合打开它，数据堆在节点堆内存上，量大时容易触发 circuit breaker 并拖慢查询。实验做法：把路径字段从默认 text 改为同时声明 text 与 keyword，聚合只走 keyword，对比聚合耗时和堆占用。

```json
{
  "mappings": {
    "properties": {
      "path": {
        "type": "text",
        "fields": { "keyword": { "type": "keyword", "ignore_above": 256 } }
      },
      "status": { "type": "keyword" },
      "@timestamp": { "type": "date" },
      "latency_ms": { "type": "integer" }
    }
  }
}
```

### 分片数对查询的影响，profile 看耗时分布

第二个调优点是分片数量。搜索请求会 fan-out 到每个分片并行执行，分片过多时协调节点要汇总更多分片结果，小分片各自的元数据与查询开销叠加；分片过少则单分片过大，并发能力受限。实验用同样数据分别建 1 分片、5 分片、10 分片三个索引，跑同一条聚合查询，对比 `took` 和分片层面耗时。

定位瓶颈用 `profile`：在查询里加 `"profile": true`，返回结果会列出每次查询、聚合在每个分片上的时间分解，能看出时间花在词项查找、聚合收集还是结果排序上。若大部分时间耗在聚合阶段，优先检查字段类型与 fielddata；若分片等待时间长且分片数很多，再考虑收敛分片。

```bash
curl -s "http://127.0.0.1:9200/logs-2025-06-23/_search" -H 'Content-Type: application/json' -d'
{
  "profile": true,
  "size": 0,
  "query": { "term": { "status": "500" } },
  "aggs": { "by_path": { "terms": { "field": "path.keyword" } } }
}' | jq '.profile.shards | length, [.[].aggregations[].breakdown]'
```

### filter 与 query 的缓存差异

第三个调优点是查询写法。`query` 上下文要计算相关性评分，结果不直接进查询缓存；`filter` 上下文只判断是或否，不打分，命中结果可以被节点查询缓存复用，重复过滤条件命中缓存时明显更快。日志查询里状态码、来源主机、时间段这些固定条件，应放进 `filter`；只有需要按相关度排序的场景才用 `query`。实验对比同一条条件分别写在 `query` 与 `filter` 里的重复查询耗时，观察缓存命中后第二轮的下降幅度。

```json
{
  "size": 0,
  "query": {
    "bool": {
      "filter": [
        { "term": { "status": "500" } },
        { "range": { "@timestamp": { "gte": "now-1h" } } }
      ]
    }
  },
  "aggs": { "by_path": { "terms": { "field": "path.keyword", "size": 20 } } }
}
```

### 结论落成索引模板

把验证有效的写进索引模板：可聚合字段用 keyword，长文本保留 text 子字段；数值与日期类型显式声明；按数据量规划主分片数，避免单日索引碎片过多；查询模板里固定条件走 `filter`。模板上线后用新一天的索引复核聚合与过滤行为，再回看 `profile` 确认没有退回 fielddata 或过度 fan-out。

| 调优点 | 改动前常见写法 | 预期收益 |
| --- | --- | --- |
| 字段类型 | 路径、状态码全默认 text，聚合走 fielddata | 聚合走 keyword，堆内存压力下降，结果可排序可聚合 |
| 分片数量 | 单日索引分片过多或过少 | fan-out 汇总开销收敛，分片并行度与单分片大小匹配 |
| 查询上下文 | 固定条件写在 query 里参与打分 | filter 条件可被缓存复用，重复查询耗时下降 |
| 耗时定位 | 只看总 took 猜瓶颈 | profile 拆出查询与聚合分段耗时，定位到具体阶段 |

### 本章要点

- 实验要固定同一份样本和同一组查询，每轮改动前后多次取稳定值，排除冷缓存偶然值
- text 用于全文检索，keyword 用于过滤与聚合；fielddata 占堆内存且默认关闭，不要为聚合随便打开
- doc_values 是落盘列存，排序聚合优先用默认开启它的字段类型
- 分片过多会放大 fan-out 汇总开销，分片过少限制并发，用 profile 看时间落在查询还是聚合阶段
- 固定条件放进 filter 上下文以复用查询缓存，需要相关度打分的条件才留在 query
