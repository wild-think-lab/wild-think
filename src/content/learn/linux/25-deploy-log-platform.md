---
title: 第 25 章 · 部署 OpenSearch 日志平台
module: 进阶篇
summary: 搭 OpenSearch 集群，配分片模板、Filebeat 采集与 ISM 保留备份。
minutes: 50
---

## 一、先弄懂它是什么

把日志平台想成公司的收发室加档案库：每台机器产生的纸质单据先由收集员（Filebeat）收拢、登记，再送进档案库（OpenSearch）按日期分柜，值班人员在查询台（Dashboards）按关键词秒级翻找；老档案到期由清理员（ISM）按规则销毁。

一句话定义：OpenSearch 是分叉自 Elasticsearch 7.10 的搜索型存储，配套 Dashboards 做查询展示，Filebeat 做轻量采集，三段链路把分散在各机的文本日志变成可检索的数据。边界：本章讲单节点与多节点部署、索引模板、采集链路与保留策略，不讲日志增强加工的 Logstash/Vector 深度配置，也不把它当业务数据库用。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 集群 Cluster | 一组协同工作的 OpenSearch 节点，`cluster.name` 必须全集群一致 |
| 索引 Index | 日志的水平分区，类似一张按天滚动的表，写入前先建模板 |
| 分片 Shard | 索引的物理切分单位；单分片经验界 10–30GB，建索引后主分片数定死 |
| 副本 Replica | 分片的冗余拷贝，用于高可用与读扩展；单节点必须设 0，否则永远 unassigned |
| 主节点选举 | 集群由候选主节点投票选出一个 active 主节点，负责元数据与集群状态 |
| discovery.seed_hosts | 多节点启动时用来互相发现的种子节点地址清单，填候选主节点即可 |
| Filebeat | 部署在各机的轻量采集器，读日志文件、解析后发到 OpenSearch |
| ISM | 索引状态管理，按索引年龄执行转存、收缩、删除等保留动作 |

## 二、动手：从单节点到三节点集群

**Step 1｜确认前提：内核参数、内存与端口先调好**

为什么：OpenSearch 依赖较大的内存映射区，内核参数没调会起不来；先把 `vm.max_map_count`、堆内存口径与 9200 端口核对清楚。

```bash
sudo sysctl -w vm.max_map_count=262144
# 预期：写入成功；永久生效需在 /etc/sysctl.conf 追加同名条目
free -h
# 预期：可用内存能分配出 2G 以上堆；堆 Xms 与 Xmx 相等，且不超物理内存一半
ss -lntu | grep 9200
# 预期：无输出，9200 没被别的服务占住
```

偏差排查：启动日志报 max_map_count 不足，先跑上面的 sysctl；进程被 OOM 杀掉，先把堆调小或加内存，不要盲目给大堆。

**Step 2｜起一个单节点，先跑通采集与查询**

为什么：小团队先用单节点验证链路；单节点模式下副本必须为 0，否则分片永远分配不出去，集群一直 yellow。

```yaml
# docker-compose.yml（开发或小规模使用）
services:
  opensearch:
    image: registry.example.com/opensearchproject/opensearch:2.17.1
    environment:
      - discovery.type=single-node
      - OPENSEARCH_INITIAL_ADMIN_PASSWORD=换成强密码
      - "OPENSEARCH_JAVA_OPTS=-Xms2g -Xmx2g"
    ulimits: { memlock: { soft: -1, hard: -1 }, nofile: { soft: 65536, hard: 65536 } }
    volumes: ["./data:/usr/share/opensearch/data"]
    ports: ["9200:9200"]
```

```bash
docker compose up -d
# 预期：容器运行；curl -k -u admin:密码 https://127.0.0.1:9200 返回集群名与版本号
```

偏差排查：容器反复重启，先看 ulimits 是否生效；密码策略不符会导致初始化失败，按报错调强密码长度与字符集。

**Step 3｜扩成三节点：配种子发现与首次选举**

为什么：生产最小形态三个节点，既是数据节点又是候选主节点；节点靠 `discovery.seed_hosts` 互相发现，首次启动用 `cluster.initial_master_nodes` 完成选主，之后必须删掉，否则重启会引发脑裂。

```yaml
# /etc/opensearch/opensearch.yml（三台，node.name 分别为 node-1/2/3）
cluster.name: logs
node.name: node-1
discovery.seed_hosts: ["192.0.2.31", "192.0.2.32", "192.0.2.33"]
cluster.initial_master_nodes: ["node-1", "node-2", "node-3"]
network.host: 192.0.2.31
http.port: 9200
```

```bash
# 三台依次启动后，查看集群健康与节点列表
curl -k -u admin:密码 https://192.0.2.31:9200/_cluster/health?pretty
# 预期：status 为 green（副本可分配时），number_of_nodes 为 3
curl -k -u admin:密码 https://192.0.2.31:9200/_cat/nodes?v
# 预期：三行节点，其中一行 node.role 含 m，即当前 active 主节点
```

偏差排查：节点加入不了集群，先核对 `cluster.name` 三台一致、种子地址可达、9300 传输端口放行；首次选主完成后记得从配置移除 `cluster.initial_master_nodes` 并重启。

**Step 4｜建索引模板，接 Filebeat 采集结构化日志**

为什么：分片数在索引创建时定死，模板先定好分片、副本与刷新间隔，避免事后改不动；日志是 JSON 就用 ndjson 直解，别用正则硬切。单分片控制在 10–30GB，分片过多会拖慢集群状态更新。

```json
PUT _index_template/logs
{ "index_patterns": ["logs-*"], "template": { "settings": { "number_of_shards": 3, "number_of_replicas": 1, "refresh_interval": "30s" } } }
```

```yaml
# /etc/filebeat/filebeat.yml
filebeat.inputs:
  - type: filestream
    paths: ["/var/log/app/*.log"]
    parsers:
      - ndjson:
          target: ""
          add_error_key: true
output.elasticsearch:
  hosts: ["https://192.0.2.31:9200"]
  username: "ingest"
  password: "${ES_PWD}"
```

```bash
sudo systemctl enable --now filebeat
# 预期：filebeat 运行；OpenSearch 出现 logs- 开头的新索引，文档数随写入增长
```

偏差排查：日志写进去却搜不到，先等 refresh_interval（30s）过一轮；采集端积压，看 filebeat 队列与 OpenSearch 写入线程池是否打满。

**Step 5｜配 ISM 保留策略，做验收、回滚与备份**

为什么：日志全留磁盘迟早满，ISM 按索引年龄自动删旧；验收要端到端灌一条日志并在 Dashboards 查到；备份要覆盖索引快照、配置文件与模板策略，回滚靠快照还原索引。

ISM 保留策略与端到端验收：

```json
PUT _plugins/_ism/policies/logs_30d
{ "policy": { "states": [ { "name": "hot", "actions": [], "transitions": [ { "state_name": "delete", "conditions": { "min_index_age": "30d" } } ] } ] } }
```

```bash
# 往应用日志写一条带 trace_id 的测试行，再到 Dashboards 按 trace_id 检索
# 预期：Dashboards 发现页选中 logs-* 索引，能查到该测试行，时间与字段解析正确
# 备份：注册快照仓库定期快照索引；打包各节点与 Filebeat 配置、模板和 ISM 策略导出
sudo tar -czf opensearch-config-日期.tar.gz /etc/opensearch /etc/filebeat
# 预期：备份目录有快照仓库数据与配置包；恢复时先还原配置，再从快照恢复索引
```

回滚：改模板或策略失败时，先还原上一版配置包，用快照把索引恢复到备份时间点；单节点改多节点失败，保留单节点数据目录，按 Step 3 重新对齐种子地址与选举配置。回滚后重跑一次灌入与查询，确认链路通。

偏差排查：快照一直 FAILED，先查仓库路径权限与磁盘空间；恢复后文档对不上，多半是快照只覆盖了部分索引。

## 三、判据表

这张表左边是屏幕上真实会出现的现象，中间是最可能的根因，右边是先敲的命令或先查的检查点。

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 启动报 max_map_count 不足 | 内核内存映射参数没调 | `sysctl vm.max_map_count`，写入 262144 后重启进程 |
| 集群 status 一直 yellow | 单节点设了 1 副本，副本无处分配 | 索引设置看 number_of_replicas，单节点改为 0 |
| 新节点加不进集群 | cluster.name 不一致，或种子地址、传输端口不通 | 核对 opensearch.yml 的 cluster.name，`ss -lntu` 查 9300 |
| 写入后立刻搜不到 | 还没到 refresh 间隔，文档未进入可见段 | 等 refresh_interval 过后再查，必要时手动 refresh |
| 查询拖慢甚至节点 OOM | 分片过多，或查询拉全量聚合无时间范围 | `_cat/shards` 看分片大小与数量，查询先限定时间范围 |
| Filebeat 有积压不发送 | OpenSearch 写入线程池打满，或凭据错误 | 看 filebeat 日志与 OpenSearch 线程池，核对 ingest 账号密码 |
| 磁盘只涨不降 | 没配 ISM，旧索引一直保留 | ISM 策略页看绑定状态，核对 min_index_age 与删除动作 |

## 四、五个坑

1. **堆内存给得过大**：觉得内存大就把堆设到物理机一半以上。后果是超过 32G 失去指针压缩，超过物理内存一半还会被 swap 拖垮 GC；堆应 Xms 等于 Xmx、不超物理一半，剩下的留给文件缓存。
2. **分片越多越快**：一个索引劈成几十上百分片，以为并行就快。后果是每分片都有固定开销，集群状态更新变慢、归并开销变大；分片按节点数与单分片 10–30GB 经验界估算，不要堆分片。
3. **单节点照样设副本**：照搬生产配置给单节点设 1 副本。后果是副本永远 unassigned，集群长期 yellow，白占资源还误报故障；单节点 number_of_replicas 必须为 0。
4. **日志无节流直接灌**：突发报错把日志量顶到峰值，采集端不做缓冲与限流。后果是队列打满后采集端丢日志，平台反而看不到故障现场；采集端要留队列监控，写入侧配线程池与背压。
5. **只备节点目录不做快照**：把 data 目录拷一份就当备份。后果是文件级拷贝不一致，恢复时索引损坏；正式备份必须走快照仓库导出索引，配置、模板与 ISM 策略单独打包，并做过一次恢复演练。

## 五、检查清单

```text
[ ] vm.max_map_count 已调，堆 Xms 等于 Xmx 且不超物理内存一半
[ ] 容量按 日日志量 × 保留天数 × 副本数 估算过，磁盘留有水位告警
[ ] 单节点副本为 0；三节点种子地址一致，initial_master_nodes 首次后已移除
[ ] 索引模板定好分片、副本与 refresh_interval，单分片落在 10–30GB 区间
[ ] Filebeat 链路通：结构化日志用 ndjson 解析，测试行能在 Dashboards 查到
[ ] ISM 保留策略已绑定旧索引，到期自动删除，磁盘不会只涨不降
[ ] 备份含索引快照与配置、模板、策略导出，做过一次快照恢复演练
[ ] 知道回滚路径：还原配置包加从快照恢复索引，多节点选举配置可重新对齐
```
