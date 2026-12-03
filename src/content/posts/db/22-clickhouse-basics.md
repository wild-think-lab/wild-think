---
title: ClickHouse 表引擎与分区：MergeTree 家族怎么选
description: MergeTree 家族不是一堆同义选项。理清 Replacing、Summing、Aggregating、Collapsing 各引擎的去重与聚合语义，再看排序键与主键索引、分区键取舍、TTL 组合、FINAL 代价以及物化视图与目标表的搭配。
date: 2024-06-25
tags: [数据库,大数据,存储]
---

### 起因：一张日志表，选错引擎后更新和聚合都很痛

早期把所有宽表都建成最普通的 `MergeTree`，写入没问题，但业务上同一主键会有多条版本记录，查询时要自己去重；按天聚合又每次全表扫。换成另一张表后才发现，ClickHouse 的表引擎不是简单的存储格式选择，而是直接决定了**合并时怎么做去重、求和或折叠**。引擎选错，后面无论查询怎么写都在补引擎没做的事。这一篇聚焦 MergeTree 家族的语义与分区、排序设计，不展开引擎选型对比与运维参数。

### MergeTree 家族各引擎的语义与适用

基础 `MergeTree` 只负责有序存储、分区与后台合并，不做去重或聚合；家族其余引擎在合并（merge）阶段对相同排序键的行做处理：

| 引擎 | 合并时的处理 | 典型场景 |
| --- | --- | --- |
| MergeTree | 不合并业务行，仅整理数据片段 | 明细日志、事件流，按查询模式自行聚合 |
| ReplacingMergeTree | 相同排序键保留版本列最大的一行 | 带版本号的状态表，写入多次后只留最新 |
| SummingMergeTree | 相同排序键对指定数值列求和 | 计数器、用量类指标，明细可丢弃 |
| AggregatingMergeTree | 保存聚合函数的中间状态 | 物化视图预聚合，配合 -State/-Merge 函数 |
| CollapsingMergeTree | 按 sign 列把成对的插入与撤销行折叠 | 业务上有撤销、回写事件的流数据 |

要点：**这些去重与折叠只在后台 merge 时发生**，未合并的 part 里重复行依然存在；查询是否看到重复，取决于引擎、是否使用 `FINAL` 以及聚合方式。选型前先确认业务是"只留最新"还是"累加求和"，别指望引擎替你做它语义之外的事。

### ORDER BY 与主键索引的关系

ClickHouse 靠排序键组织物理数据并构建稀疏主键索引。`ORDER BY` 既决定数据按什么顺序写，也决定主键索引的前缀；查询条件命中排序键前缀才能有效剪枝。多数表 `PRIMARY KEY` 默认等于 `ORDER BY`，也可以单独指定 `PRIMARY KEY` 让主键更短、把不进索引的列留在排序键里。

```sql
-- 常用过滤条件是 service、level，时间由分区裁剪
CREATE TABLE events_local (
    ts      DateTime,
    service LowCardinality(String),
    level   LowCardinality(String),
    msg     String
) ENGINE = MergeTree
PARTITION BY toYYYYMMDD(ts)
ORDER BY (service, level, ts);
```

排序键最前面放最常用来过滤、基数适中的列；把 `user_id` 这种高基数字段放最前面，索引前缀几乎失去裁剪意义。排序键一旦在大量数据上建好再改，代价很高，设计前先把主要查询条件列出来。

### 分区键：过多与过少的代价

分区是数据在磁盘上的粗粒度切分，查询可以按分区裁剪。常见按天 `toYYYYMMDD` 或按月 `toYYYYMM`。分区设计要在粒度之间平衡：

- **分区过多**：每个分区产生一批 part，元数据与文件数量膨胀，后台 merge 压力大，查询要打开大量分区，管理成本上升。
- **分区过少**：单分区数据量过大，裁剪粒度粗，查询仍要扫描大量数据，TTL 清理与备份也变重。

经验上分区数量控制在百到千这个量级，具体取决于数据保留周期与单日写入量；保留 30 天的按天分区、保留一年的可考虑按月。分区键要和时间字段绑定，避免用高基数业务字段做分区。

### TTL 与 MergeTree 的组合

TTL 是表级的保留策略，配合 MergeTree 在后台异步清理过期数据，比定时批量删除友好。可以按表整体设置，也可以对单列单独设 TTL：

```sql
ALTER TABLE events_local
MODIFY TTL ts + INTERVAL 30 DAY;
```

TTL 到期后数据由后台任务清理，不会在到期瞬间立刻全部删除；监控清理进度与磁盘水位，避免写入速度长期超过清理速度导致堆积。引擎的去重/聚合语义与 TTL 互不冲突，过期数据同样参与正常合并流程。

### FINAL 的正确用法与代价

用了 ReplacingMergeTree、CollapsingMergeTree 等引擎后，未合并的重复行会被查询直接看到。`FINAL` 修饰符会在查询时强制按引擎语义处理重复行，得到"去重后"的结果：

```sql
-- FINAL 强制合并去重后再聚合（额外开销明显，慎用）
SELECT service, count() FROM events_local FINAL
WHERE ts > now() - INTERVAL 1 DAY
GROUP BY service;
```

`FINAL` 的代价是查询时要在内存里归并排序键、等待合并，数据量大时显著拖慢查询并增加内存压力。它适合小范围、低频次的核对查询；高频线上查询应通过预聚合表或物化视图拿到已经去重/汇总好的数据，而不是每次都 `FINAL`。是否必须用、影响多大，以对应版本文档与实际执行计划为准。

### 物化视图与目标表怎么搭配

物化视图在写入时把数据按定义聚合后写入目标表，查询打在目标表上，避免每次扫描明细。目标表通常用 SummingMergeTree 或 AggregatingMergeTree，聚合状态用对应的 `-State` 函数保存：

```sql
CREATE MATERIALIZED VIEW mv_service_daily
ENGINE = SummingMergeTree
PARTITION BY toYYYYMMDD(day)
ORDER BY (service, day)
AS SELECT
    toDate(ts) AS day,
    service,
    count() AS cnt
FROM events_local
GROUP BY day, service;
```

两个容易踩的点：物化视图只处理建表之后新写入的数据，历史数据需要手动 `INSERT SELECT` 回填；AggregatingMergeTree 目标表里存的是聚合状态，查询时要用 `-Merge` 函数还原。视图、目标表与原始表的保留周期要对齐，避免明细已过期而汇总表长期堆积。

### 本章要点

- 基础 MergeTree 不做去重聚合；Replacing 留最新、Summing 求和、Aggregating 存状态、Collapsing 折叠成对事件，按业务语义选型。
- 去重与折叠只在后台 merge 时发生，未合并 part 的重复行仍可能被查到。
- `ORDER BY` 决定物理排序与稀疏主键前缀，常用过滤、基数适中的列放前面，高基数字段不宜置顶。
- 分区粒度要平衡：过多压垮元数据与 merge，过少裁剪无力；按时间分区，数量控制在合理区间。
- TTL 后台异步清理过期数据，监控清理进度与磁盘水位；`FINAL` 有明显查询代价，高频查询走预聚合表。
- 物化视图只处理新写入，历史需回填；Aggregating 目标表配合 -State/-Merge 函数，视图与明细表保留周期对齐。
