---
title: Elasticsearch 查询为什么慢：profile API 与慢查询日志
description: profile 拆出查询与收集两段耗时，配慢查询日志阈值；计数成本、深分页上限与两种查询上下文的缓存差异。
date: 2025-06-30
tags: [ELK, 性能, 排障, 大数据]
---

### 起因：一个查询要七八秒，先知道慢在哪一段

一个日志检索接口响应要七八秒，前端超时重试两次，后端排队请求越积越多。要定位是查询条件本身重、聚合慢，还是取回文档慢，先不能凭感觉加索引。Elasticsearch 排查慢查询有两个入口：`profile` API 把一次查询在各分片上的耗时拆开；慢查询日志把超过阈值的请求落盘，便于事后复盘。前面文章讲过集群分片、堆内存与变红的运维口径，这一篇只讲查询侧的定位方法。

### profile API：query 与 collector 两段耗时怎么读

在查询体里加 `"profile": true`，返回结果会带 `profile` 段，按分片列出耗时：

```json
GET /orders/_search?human=true
{
  "profile": true,
  "query": {
    "bool": {
      "filter": [{ "term": { "status": "paid" } }],
      "must": [{ "match": { "title": "发票" } }]
    }
  },
  "size": 20
}
```

`profile.shards` 数组里每个分片两项主要耗时：`query[]` 是查询阶段各子句的耗时（type、description、time_in_nanos），`collector[]` 是收集阶段把命中文档汇总起来的耗时。先看分片之间是否均匀：某几个分片明显慢，多半是数据倾斜或热点分片；查询阶段某个子句占大头，就去看这个子句的写法。`human=true` 让纳秒值带上可读单位，读结果不用自己换算。

profile 本身会采样计时，有额外开销，只在复现问题时单次开启，不要挂在高频线上请求上。怎么验证生效：响应里能看到 shard、query、collector 三层结构，各子句耗时相加与分片总耗时对得上；挑出占比最大的子句再决定改索引还是改查询。

### 慢查询日志：阈值怎么配

profile 只能看当下复现的请求，历史慢查询要靠慢查询日志。阈值按索引设置，分查询阶段与取回阶段两档：

```json
PUT /orders/_settings
{
  "index.search.slowlog.threshold.query.warn": "3s",
  "index.search.slowlog.threshold.query.info": "1s",
  "index.search.slowlog.threshold.fetch.warn": "1s",
  "index.search.slowlog.level": "info"
}
```

`threshold.query.*` 控制查询阶段耗时告警，`threshold.fetch.*` 控制取回文档阶段；warn、info、debug、trace 四档逐级放开。级别设到 info 会记录超过 info 阈值的请求，量太大时先看 warn 档。慢日志记录查询体、命中分片数与耗时，定期归档，和应用侧接口耗时日志对照，能分清是 ES 慢还是应用组装慢。怎么验证生效：故意跑一条命中大量文档的查询，超过阈值后在慢日志里能找到对应请求与查询体。

### 计数与命中数：_count 与 track_total_hits 的成本

只需要知道命中多少条时，不要用 `_search` 取回文档：

```json
// 只要数量：_count 不返回文档，开销小
GET /orders/_count
{ "query": { "term": { "status": "paid" } } }

// 检索但不要求精确总数：关闭精确命中数统计
GET /orders/_search
{ "track_total_hits": false, "query": { "match": { "title": "发票" } }, "size": 20 }
```

`track_total_hits` 默认会统计命中总数；明确设为 `false` 后，总数只给到一个近似下限，不需要翻全部命中文档计数的场景可以省下这笔成本。如果业务只翻前几页、不展示精确总条数，关精确统计收益明显；需要精确总数的报表类查询则保留。怎么验证生效：同一条查询对比开关 `track_total_hits` 前后的 profile 耗时，收集阶段统计计数的开销在关闭后下降。

### 深分页与上下文缓存差异

深分页是另一个常见慢点。`from + size` 从协调节点汇聚各分片前 `from + size` 条，`from` 越深要跳过的文档越多；`index.max_result_window` 默认上限是 10000，超过窗口会被直接拒绝。需要翻大量结果时用 `search_after`，以上一页最后一条的排序值作为游标继续取，不要把 `from` 一直往后加。

查询上下文还有一个容易混的点：filter 与 query 的缓存行为不同。

| 写法 | 评分与缓存口径 | 适用场景 |
| --- | --- | --- |
| filter 上下文（filter 子句） | 不算分，结果可被过滤器缓存复用 | 状态、分类、是否存在这类条件 |
| query 上下文（must 子句） | 算相关度分，不走同一种过滤器缓存 | 需要按相关性排序的全文匹配 |

条件只判断是否命中、不参与打分，就放进 filter；把这类条件写成 must 参与评分，既多算相关性，又吃不到缓存。怎么验证生效：把可过滤的条件从 must 移到 filter 后，profile 里该子句耗时下降；深分页改用 search_after 后，不再触发 max_result_window 拒绝。

### 本章要点

- profile 按分片拆 query 与 collector 两段耗时，先看分片是否倾斜，再定位占大头的子句；profile 有开销，只在复现时单次开。
- 慢查询日志分 query 与 fetch 两档阈值，warn 档先看高频慢请求，历史问题靠它复盘。
- 只要数量用 `_count`，不展示精确总数就关 `track_total_hits`，省下全量计数成本。
- 深分页受 `max_result_window` 默认 10000 限制，翻深用 `search_after` 游标，不要加大 from。
- 只判命中的条件放 filter 上下文，不算分且可缓存；需要相关性排序才用 query 上下文。
