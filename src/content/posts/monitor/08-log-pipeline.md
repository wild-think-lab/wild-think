---
title: ClickHouse 做日志存储：表设计、TTL 与物化视图
description: 围绕日志表的分区与索引、MergeTree 家族选择、TTL 冷热分层、物化视图预聚合、批量写入与正文 LIKE 查询踩坑展开。
date: 2023-07-01
tags: [ELK,日志,数据库]
---

### 起因：日志查一个小时要扫全表，存储两周就被写满

选了 ClickHouse 存服务日志之后，初期直接建了一张宽表用默认引擎，把所有字段塞进 String。运行一段时间后，按服务和时间查错误日志越来越慢，分区里堆积大量小片段，两周就写满磁盘。问题不在 ClickHouse 本身，而在表结构、分区策略和写入方式没按日志场景设计。这一篇讲日志表怎么建、TTL 怎么分层、预聚合怎么做；ELK 与 Loki 的选型对比另有专篇，不在此重复。

### 表结构：分区、类型与跳数索引

日志表的主键与排序键通常以时间为主，分区按天或按小时划分，方便 TTL 清理和时间裁剪。低基数字段（服务名、环境、级别）用 `LowCardinality(String)` 压缩效果好；trace_id、request_id 这类高基数字段用普通 String，不要加进排序键。

| 字段 | 建议类型 | 设计理由 |
| --- | --- | --- |
| ts | DateTime64(3) | 毫秒时间戳，作为分区与排序主字段 |
| service / env / level | LowCardinality(String) | 取值有限，字典编码压缩比高 |
| trace_id | String | 高基数，不进排序键，按点查过滤 |
| msg | String | 正文不建跳数索引，靠时间与服务裁剪 |
| code | UInt32 | 错误码用整型，便于聚合与范围过滤 |

```sql
CREATE TABLE logs.service_logs
(
    ts          DateTime64(3),
    service     LowCardinality(String),
    env         LowCardinality(String),
    level       LowCardinality(String),
    trace_id    String,
    msg         String,
    code        UInt32,
    INDEX idx_service service TYPE set(64) GRANULARITY 4
)
ENGINE = MergeTree
PARTITION BY toDate(ts)
ORDER BY (service, env, ts)
TTL toDate(ts) + INTERVAL 30 DAY;
```

跳数索引（如 `INDEX ... TYPE set`）适合低基数枚举字段，加速按服务、级别过滤；高基数的 msg 不适合靠索引，查询时先按时间和服务裁剪再扫正文。

### MergeTree 家族怎么选

默认 `MergeTree` 适合大多数日志场景。副本需求高时用 `ReplicatedMergeTree` 配合 ZooKeeper 或 Keeper；如果需要按时间滚动合并、降低碎片，再评估 `SummingMergeTree` 这类聚合引擎——日志一般保留原始明细，不建议一开始就上聚合引擎。家族选择按副本与合并需求来，不要为了"高级"选更重的引擎；明细还在排查时被需要，聚合表只能看趋势，不能还原单次请求。

### TTL 与冷热分层

日志不是账本，保留期按业务定，到期由 TTL 自动删除。冷热分层通过存储策略把热数据放 SSD、冷数据放 HDD 或对象存储：

```sql
ALTER TABLE logs.service_logs
  MODIFY TTL toDate(ts) + INTERVAL 7 DAY TO VOLUME 'ssd',
             toDate(ts) + INTERVAL 30 DAY TO VOLUME 'cold';
```

`TO VOLUME` 按时间把数据挪到不同卷，配置在存储策略里定义各卷与磁盘；分层前先估算各段保留天数对应的容量，避免冷卷先被写满。删除分区比逐行删便宜，TTL 按天分区正好匹配这个特性；重要日志在删除前要有归档备份，TTL 只负责在线存储生命周期。

### 物化视图做预聚合

明细日志保留全量，但高频统计（错误率、慢请求量、按服务按小时聚合）不用每次扫明细。用物化视图在写入时同步聚合到汇总表：

```sql
CREATE MATERIALIZED VIEW logs.error_hourly
ENGINE = SummingMergeTree
PARTITION BY toDate(hour)
ORDER BY (service, hour)
AS SELECT
    service,
    toStartOfHour(ts) AS hour,
    level,
    count() AS cnt
FROM logs.service_logs
GROUP BY service, hour, level;
```

看板与告警查汇总表，明细只在排障时按 trace_id 或时间窗查；汇总表同样配 TTL，保留期可以比明细更长或更短，按查询需求定。预聚合字段只覆盖真正反复看的指标，不要把所有维度都塞进汇总表，否则写入和存储压力又上去了。

### 写入批量与 async_insert

日志写入量波动大，批量提交比逐条 insert 友好。客户端攒一批再写，或开启 `async_insert` 让服务端缓冲合并；`async_insert` 的批量大小、等待时长按版本与实际压力调，具体默认值以官方文档或 `--help` 为准。

```sql
INSERT INTO logs.service_logs FORMAT JSONEachRow ...
-- 会话级开启异步插入（参数名与取值以当前版本文档为准）
SET async_insert = 1;
```

逐条高频写入会带来大量小片段，加重合并压力；写入前还要控制单批大小，避免一批过大撑爆内存。批量间隔和批大小要在吞吐与延迟之间取舍：告警类日志要求近实时，批量窗口不能太长；审计类日志可以攒大一点换写入效率。

### 查询踩坑：大范围 LIKE

日志查询最常见的慢查询是在大时间范围里对 msg 做 `LIKE '%关键词%'` 或正则。列存对这种模糊匹配无法走索引，必须扫描相关片段，时间范围越大越慢。正确姿势是先按时间、服务、级别裁剪，尽量用结构化字段（code、trace_id）过滤；必须正文检索时缩小时间窗，避免全天全表 LIKE。高频关键词可以在采集侧解析成结构化字段，而不是靠入库后模糊搜；发现某条 LIKE 查询反复出现在慢查询里，就把它提到采集侧做成字段。

### 本章要点

- 日志表按时间分区，服务/环境/级别用 LowCardinality，高基数字段不进排序键
- 跳数索引用于低基数枚举字段，聚合引擎按需选择，默认 MergeTree 覆盖多数场景
- TTL 按保留期自动清理，TO VOLUME 把热冷数据分到不同存储卷，删除前先归档
- 物化视图在写入时预聚合错误与慢请求统计，看板查汇总、排障查明细
- 批量写入并按需开 async_insert，避免小片段堆积；正文 LIKE 必须先按时间与服务裁剪