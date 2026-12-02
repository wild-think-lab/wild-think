---
title: Elasticsearch 别名与重建索引：怎么做到不停机切换
description: 读写别名分开挂，原子实现不停机切换，异步迁移索引；字段映射改不动只能建新索引，旧索引留作回滚窗口。
date: 2023-09-14
tags: [ELK, 运维, 排障, 大数据]
---

### 起因：要改字段类型，老索引原地改不动

一个业务索引里某个字段当初建成了文本类型，后来既要按它精确过滤又要按它聚合，这时候才发现字段类型不对。Elasticsearch 已经写入的字段不能原地改类型，改分词方式、改数值类型都一样：必须新建一个 mapping 正确的索引，把老数据迁过去，再把流量切到新索引。难点不在建新索引，而在切换过程不停写、能回滚，并且切换之后老数据还在。前面讲过集群分片、堆内存与变红的运维口径，这一篇只讲索引重建与别名切换这一条链路。

### 别名模型：写别名与读别名分开挂

先约定两个别名：一个给写入用，一个给查询用。应用配置里只写别名，不写真索引名，这样底层换索引时应用配置不用动。

```json
PUT /orders_v1
{
  "mappings": {
    "properties": {
      "order_id": { "type": "keyword" },
      "amount": { "type": "long" }
    }
  }
}

POST /_aliases
{
  "actions": [
    { "add": { "index": "orders_v1", "alias": "orders_write", "is_write_index": true } },
    { "add": { "index": "orders_v1", "alias": "orders_read" } }
  ]
}
```

`is_write_index: true` 标明这个别名当前写向哪个索引；别名指向多个索引时，只能有一个写索引。应用写入走 `orders_write`，查询走 `orders_read`，两个别名分开的好处是迁移期间可以先让读流量逐步验证新索引，写入路径最后再切。怎么验证生效：向写别名写入一条文档，能在对应索引里按 `order_id` 查到；读别名检索能命中老索引数据。

### 原子切换：_aliases 里 remove 与 add 一次完成

切换不是先删旧别名再加新别名，那样中间会出现别名短暂指向空的窗口。`_aliases` 的多个 actions 在一次请求里原子执行：要么全部生效，要么全部不生效。

```json
POST /_aliases
{
  "actions": [
    { "remove": { "index": "orders_v1", "alias": "orders_read" } },
    { "add": { "index": "orders_v2", "alias": "orders_read" } },
    { "remove": { "index": "orders_v1", "alias": "orders_write" } },
    { "add": { "index": "orders_v2", "alias": "orders_write", "is_write_index": true } }
  ]
}
```

切换顺序上，通常先把读别名切到新索引观察检索结果与耗时，确认无误后再切写别名。回滚也是同一个接口：把 actions 反过来再发一次，别名指回旧索引即可，前提是旧索引还没删。怎么验证生效：切换后查询 `GET /_alias/orders_read` 返回的索引是新索引；写入一条测试文档，确认落在新索引而不是老索引。

### 重建索引：异步 reindex 与任务跟踪

数据迁移用 `_reindex`，量大时不要同步等待返回，异步发起之后按任务 ID 跟踪进度：

```json
POST /_reindex?wait_for_completion=false
{
  "source": {
    "index": "orders_v1",
    "size": 1000
  },
  "dest": {
    "index": "orders_v2",
    "refresh": false
  }
}
```

请求返回里带一个 `task` 标识，拿它查任务状态：

```bash
# 按任务 ID 查看进度，status 里有 total、created、updated 与 failures
GET /_tasks/<task_id>
# 任务结束后核对失败条数
GET /orders_v2/_count
```

`refresh: false` 在迁移期间关闭目标索引的刷新节奏，减少每次批量写入后的刷新开销，迁移完成后再让索引按默认节奏刷新。任务状态里的 `failures` 数组不为空时，要逐条看失败原因，常见是 mapping 不兼容或字段格式脏数据，修完再补迁这一部分。怎么验证生效：任务状态走完，目标索引文档数与老索引对账一致，`failures` 为空或已逐条补迁。

### 提速、保留与回滚边界

迁移阶段还可以用 `requests_per_second` 限流，避免 reindex 把集群带宽和磁盘 IO 占满影响线上检索；限流值按集群余量定，不要一上来不限速全量灌。

| 阶段 | 推荐做法 | 别这么用 |
| --- | --- | --- |
| mapping 变更 | 新建索引定义正确字段，reindex 迁数据 | 试图对已存在字段改类型或改分词 |
| 流量切换 | 别名原子 remove/add，先读后写 | 先删别名再加别名，留空窗期 |
| 大批量迁移 | 异步任务 + 限流 + 失败逐条补迁 | 同步等待全量返回，卡住发布窗口 |
| 旧索引处置 | 保留一段时间，对账与回滚确认后再删 | 切换当天就删老索引，出问题无法回退 |

旧索引保留多久按业务定：至少覆盖一次完整对账周期，确认新索引检索、聚合、写入都稳定，再走删除。这段时间老索引占一份磁盘，属于为可回滚付的成本。怎么验证生效：新索引读写观察期内指标平稳，旧索引仍可被别名指回；删除动作单独走变更，不放在切换脚本里自动执行。

### 本章要点

- 已写入字段的类型与分词不能原地改，必须建新索引迁移，别名把应用与索引名解耦。
- 写别名与读别名分开挂，迁移时先切读流量验证，最后再切写路径。
- `_aliases` 的 remove/add 在一次请求里原子完成，避免别名指向空的窗口；回滚也是反向发同样的 actions。
- `_reindex` 用 `wait_for_completion=false` 异步发起，按任务 ID 跟踪 total、created 与 failures。
- 迁移期 `refresh: false` 提速、`requests_per_second` 限流，失败条目逐条补迁而不是重跑全量。
- 旧索引保留到对账与观察期结束再删，切换当天删老索引等于放弃回滚路径。
