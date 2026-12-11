---
title: 搜索引擎是什么：倒排索引、近实时与分片
module: 进阶篇
summary: 为什么全文检索不能靠 LIKE、segment 不可变意味着什么、refresh 与 translog 各自的作用，再动手装 OpenSearch 验证"写完了却搜不到"。
minutes: 60
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「middleware」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

搜索引擎是把文本切词、建倒排表、按词反查文档的索引系统。数据库 LIKE 前后通配全表扫描，十万行秒级；搜索引擎关键词到倒排表到文档 ID 再取回正文。正排（doc 到词）用来取回与打分，倒排（词到 doc）用来快速定位。代价：索引占空间与原文同量级甚至更大，写入要分词建表，写慢读快。

### 倒排索引与 LIKE 的本质差别

LIKE 加前后通配符无法走普通 B 树索引，只能逐字扫描全表，数据量一大就是秒级甚至更久。倒排索引预先把文档切成词，每个词挂着出现它的文档列表，查询时按词直接定位候选文档，再取回正文打分。关键词必须命中用倒排；要意思相近也能搜到走向量；两者都要做混合检索，先向量召回再倒排重排。

### 方案定位：倒排、向量与数据库全文

LIKE 逐字包含，适合小表精确匹配，不适合大数据量模糊检索。数据库全文索引（如 PG tsvector）分词加倒排，适合数据就在库里、量不大，不适合海量复杂打分与聚合。Elasticsearch/OpenSearch 分词加倒排加打分加聚合，适合站内搜索、日志检索，不适合强事务与频繁更新。向量库按语义相似 embedding 召回，适合语义召回、RAG，不适合精确关键词与排序可控。

### segment 不可变与后台合并

文档写入先进内存 buffer；refresh（默认 1 秒）把 buffer 内容生成一个新的可被搜索的 segment；segment 一旦生成就不可变，所以更新等于标记旧文档删除加写新文档；删除只是 .del 标记，空间不会立刻释放；后台 merge 把小 segment 合并成大 segment，同时真正清理已删文档。四个推论：写完立刻搜不到，最多等一个 refresh_interval；大量更新会让索引膨胀；refresh 越频繁写入越慢；删了但磁盘没降是正常的，要等 merge 或 force merge。

### refresh 与 translog 各自的作用

refresh 决定新写入何时可被搜索，把内存 buffer 刷成 segment，默认每秒一次；refresh 不等于落盘，机器崩溃时内存 segment 会丢。translog 记录每次写入，用于崩溃恢复，主分片先写 translog，节点重启后靠它重放未落盘的操作。两者分工：refresh 管可见性，translog 管持久性。把 refresh_interval 设成 -1 关闭自动刷新后，必须手动 POST 索引/_refresh 才能搜到。

### 分片与副本的硬约束

索引由若干主分片加每个主分片的副本组成；文档落在哪个分片由 hash(_id) mod 主分片数决定。两个硬约束：主分片数在创建索引时确定，之后不能改，只能 reindex；分片不是越多越好，每个分片都是一个 Lucene 实例，有固定开销（堆内存、文件句柄）。经验值：单分片 10–50GB 比较健康，节点数乘每节点分片数控制在每 GB 堆 20–25 个分片以内；按天滚动的日志索引每天 1 个主分片加 1 副本即可。

### 文本分析与 mapping 避坑

standard 按字符切分，中文会变成单字；ik_max_word 或 smartcn 中文分词按词典切成词；keyword 不分词整体作为一个词，适合 ID、状态、标签；text 分词加小写加去停用词。mapping 里最容易犯的错：把需要精确匹配的字段建成 text，结果 status=已完成被切成两个词，聚合与精确查询全乱。深分页限制：from=10000&size=10 每个分片都要取 10010 条再排序合并，内存与 CPU 爆炸，默认 max_result_window=10000，超过改用 search_after 加排序字段。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 倒排索引 | 词到文档列表的映射，按词直接定位候选文档 |
| segment | 不可变的基础索引单元，refresh 时生成，merge 时合并 |
| refresh | 把内存 buffer 生成可搜索 segment，决定近实时可见性 |
| translog | 记录每次写入用于崩溃恢复，refresh 不等于落盘 |
| 主分片 | 数据分片单元，创建时确定数量，之后不能改 |
| 副本 | 主分片的拷贝，提供高可用与读扩展 |
| analyzer | 文本分词与归一化规则，中文需单独分词插件 |
| 深分页 | from+size 跨多分片取深页，开销大，走 search_after |

合格搜索建模与随手建索引的差别在分词、字段类型、分片规划与生命周期：

- 合格：精确匹配用 keyword、全文用 text、中文配分词插件，分片按数据量估，深分页走 search_after，配快照与生命周期策略。
- 不合格：ID 建成 text，一上来设十几个分片，用搜索当主存储，索引不做生命周期管理，高峰期 force merge。

**底线：关键词命中走倒排；segment 不可变，更新靠标记删除加合并；refresh 管可见性、translog 管持久性；主分片数一次定对；精确字段用 keyword；深分页走 search_after；快照到对象存储并演练恢复。**

## 二、动手：单节点 OpenSearch 验证三件事

1. 起单节点并检查健康：

单节点必须 0 副本，否则副本分片无法分配集群 yellow。

```bash
docker run -d --name os -p 9200:9200 -p 9600:9600 \
  -e "discovery.type=single-node" \
  -e "OPENSEARCH_INITIAL_ADMIN_PASSWORD=Admin123!@#" \
  opensearchproject/opensearch:2

curl -k -u admin:'Admin123!@#' https://127.0.0.1:9200/_cluster/health?pretty
```

健康状态 green 表示单节点 0 副本下分片齐全；yellow 先查 _cat/shards 找 unassigned。

2. 验证一：写完立刻搜不到：

建索引 1 主 0 副本，写一条文档后立刻 count，观察 refresh 前后的差别。

```bash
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

立刻查是 0 条或 1 条不定，等 1 秒再查就是 1 条，这就是 refresh_interval；设成 -1 后必须手动 POST /blog/_refresh 才能搜到。

3. 验证二：更新是新增加标记删除：

重复写同一文档，看 docs.deleted 增长，旧版本只是被标记。

```bash
curl -k -u admin:'Admin123!@#' -X POST "https://127.0.0.1:9200/blog/_doc/1" \
 -H 'Content-Type: application/json' -d '{"title":"Redis 缓存击穿","status":"published"}'
curl -k -u admin:'Admin123!@#' "https://127.0.0.1:9200/blog/_stats?pretty" | grep -E "docs|deleted|segments"
```

跑一次 POST /blog/_forcemerge?max_num_segments=1 才真正回收，生产别在高峰期做。

4. 验证三：深分页报错与 search_after：

from 超过 max_result_window 返回保护报错，正确做法用排序字段加 search_after。

```bash
curl -k -u admin:'Admin123!@#' "https://127.0.0.1:9200/blog/_search?from=10001&size=10"
```

返回 Result window is too large，这不是 bug 是保护；第一次带排序取 10 条，后续用最后一条 sort 值做 search_after。

5. 观察分片与索引：

查看分片分配与索引文档数、体积。

```bash
curl -k -u admin:'Admin123!@#' "https://127.0.0.1:9200/_cat/shards?v"
curl -k -u admin:'Admin123!@#' "https://127.0.0.1:9200/_cat/indices?v&h=index,health,docs.count,store.size"
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 写完查不到 | refresh 未到，或查了别的索引 | _cat/indices 与 refresh_interval 配置 |
| 精确查询不准 | 字段建成 text 被分词 | _mapping 里对应字段是否 keyword |
| 集群 yellow | 副本数大于数据节点数 | _cat/shards 找 unassigned 分片 |
| 写入变慢 | refresh 太频繁或 merge 压力大 | _stats 的 refresh 与 merge 次数 |
| 磁盘只涨不降 | 删除只打标记未合并 | docs.deleted 与 force merge 状态 |
| 查询超时 | 分片过多、深分页或大聚合 | _nodes/stats 的 search 队列与耗时 |

## 四、五个坑

1. **一上来就设 10 个分片**
   现象：单机跑 10 个分片，每个都在抢堆内存，反而更慢。
   原因：分片数超过单机承载，每个 Lucene 实例都有固定开销。
   怎么避免：按数据量与单分片 10–50GB 估分片数，小集群从 1 主分片起步。

2. **把 ID 建成 text**
   现象：order-2026-001 被切成三段，精确查询与聚合全废。
   原因：ID、状态、标签这类需精确匹配字段误用 text 类型。
   怎么避免：mapping 里这类字段用 keyword，全文字段才用 text。

3. **用 ES 当主存储**
   现象：没有事务、更新代价高、恢复慢，删库就真没了。
   原因：把搜索引擎当成唯一数据源。
   怎么避免：主数据留在数据库，ES 只做检索副本，配快照恢复演练。

4. **每天一个索引但不做生命周期管理**
   现象：半年后几千个分片，集群元数据都扛不住。
   原因：日志索引只建不删，没有滚动缩容与过期清理。
   怎么避免：配 ILM/ISM 策略做滚动、缩容、删除。

5. **业务高峰跑 force merge 或 reindex**
   现象：磁盘与 CPU 双爆，线上查询变慢。
   原因：重 IO 重 CPU 操作放在高峰期。
   怎么避免：合并与重建放低峰期，控制并发与批大小。

## 五、检查清单

```text
[ ] 字段类型逐个确认：精确匹配用 keyword，全文用 text，时间用 date
[ ] 中文内容装了分词插件，并验证过切词结果（_analyze）
[ ] 主分片数一次定对（预估 1–3 年数据量 / 单分片 30GB）
[ ] refresh_interval 与业务实时性匹配（日志类可放到 30s）
[ ] 深分页走 search_after，不用 from+size 跨深页
[ ] 有 ILM/ISM 策略：滚动、缩容、删除
[ ] 快照到对象存储，且做过恢复演练
[ ] 知道更新是标记删除加新写，docs.deleted 等 merge 回收
[ ] 副本数不超过数据节点数，单节点练习设 0 副本
[ ] 理解倒排与向量分工，语义召回与关键词命中不混用一套方案
```
