---
title: Elasticsearch 集群与查询：分片、refresh 与慢查询（手把手）
module: 进阶篇
summary: 从"索引越建越多，集群天天 yellow，查询越来越慢"讲起，先讲清分片分配与副本恢复、refresh/merge 的开销、慢查询日志怎么开，再动手在单机上把副本调成 green、制造一次未分配分片并修好、开慢日志抓一条烂查询、用 profile 看时间花在哪。
minutes: 145
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：本章接着[第 4 章](/wild-think/learn/middleware/04-search-engine/)装好的引擎做，**不重复安装**。若还没装：

| 系统 | 装法 | 备注 |
| --- | --- | --- |
| Ubuntu / Debian | 官方 apt 源装 OpenSearch 2.x | 见第 4 章完整命令 |
| Rocky / Alma | 官方 yum 源装 OpenSearch 2.x | 同上 |
| CentOS 7 | 建议 Docker | glibc 与 systemd 太旧 |
| 任意 + Docker | `opensearchproject/opensearch:2` | 最省事 |

**多节点集群**需要额外 3 个实例：有 Docker 用 compose（第 C 节），没 Docker 也能用"同机多进程 + 不同端口"模拟（第 C 节给了配置要点）。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 已运行的 9200 | 第 4 章装好的单节点 |
| 密码 | 第 4 章设置的 admin 密码 |
| `vm.max_map_count=262144` | 多节点时必须 |

```bash
curl -k -s -u admin:'Lab-Pass-2026!' https://127.0.0.1:9200/_cluster/health?pretty | head -8
# 预期：能看到 status（green/yellow）、number_of_nodes
```

## 一、先弄懂：三个机制的代价

### 分片分配

| 事实 | 说明 |
| --- | --- |
| 主分片建索引时定死 | 想改只能 reindex 或 split |
| 副本可随时改 | `PUT /索引/_settings` |
| 单节点 + 1 副本 = yellow | 副本没地方放，属正常 |
| 分片太多 | 集群状态更新变慢、查询扇出变大 |

### refresh / merge 的开销

| 动作 | 频率 | 代价 |
| --- | --- | --- |
| refresh | 默认 1s/索引 | 生成新 segment，CPU + IO |
| flush | 自动 | segment 落盘 + 清 translog |
| merge | 后台 | 大量磁盘 IO，可能拖慢查询 |

**所以**：批量导入时把 `refresh_interval` 设 `-1`、副本设 0，导完再改回来，是最常见的提速手段。

### 慢查询分两层

| 层 | 抓什么 | 配置 |
| --- | --- | --- |
| 查询慢日志 | `query` 阶段耗时 | `index.search.slowlog.threshold.query.warn` |
| 取数慢日志 | `fetch` 阶段耗时 | `...threshold.fetch.warn` |

## 二、动手 A：把 yellow 变 green，再制造未分配分片

### 第 1 步：看当前状态与分片

```bash
curl -k -s -u admin:'Lab-Pass-2026!' 'https://127.0.0.1:9200/_cat/indices?v&s=index'
# 预期：health 列可能为 yellow，docs.count 为第 4 章写入的条数

curl -k -s -u admin:'Lab-Pass-2026!' 'https://127.0.0.1:9200/_cat/shards/goods?v'
# 预期：副本分片 state 为 UNASSIGNED
```

### 第 2 步：单节点把副本设为 0（唯一正确做法）

```bash
curl -k -s -u admin:'Lab-Pass-2026!' -H 'Content-Type: application/json' \
  -X PUT 'https://127.0.0.1:9200/goods/_settings' -d '{"index":{"number_of_replicas":0}}'
sleep 3
curl -k -s -u admin:'Lab-Pass-2026!' 'https://127.0.0.1:9200/_cluster/health?pretty' | grep status
# 预期：status 为 green
```

### 第 3 步：故意制造一个未分配分片

```bash
curl -k -s -u admin:'Lab-Pass-2026!' -H 'Content-Type: application/json' \
  -X PUT 'https://127.0.0.1:9200/goods/_settings' -d '{"index":{"number_of_replicas":1}}'
sleep 3
curl -k -s -u admin:'Lab-Pass-2026!' 'https://127.0.0.1:9200/_cluster/allocation/explain?pretty' \
  -H 'Content-Type: application/json' -X GET -d '{"index":"goods","shard":0,"primary":false}' | head -20
# 预期：allocate_explanation 里说明"没有其它节点可以放副本"
```

| `explain` 里的关键词 | 含义 |
| --- | --- |
| `no valid shard copy` | 数据损坏/丢失 |
| `not enough nodes` | 节点数少于副本+1 |
| `disk watermark exceeded` | 磁盘水位超限 |
| `allocation decider` | 被某个决策器拦下 |

### 第 4 步：磁盘水位导致只读（真实高频事故）

```bash
curl -k -s -u admin:'Lab-Pass-2026!' 'https://127.0.0.1:9200/_cat/allocation?v'
# 预期：看 disk.percent；超过 85% 会触发 low watermark，95% 触发 read_only_allow_delete

curl -k -s -u admin:'Lab-Pass-2026!' -H 'Content-Type: application/json' \
  -X PUT 'https://127.0.0.1:9200/_cluster/settings' -d '
{"transient":{"cluster.routing.allocation.disk.watermark.low":"90%","high":"95%","flood_stage":"97%"}}'
# 预期：acknowledged true（临时放宽水位，生产要清理磁盘而不是放宽）
```

恢复副本：

```bash
curl -k -s -u admin:'Lab-Pass-2026!' -H 'Content-Type: application/json' \
  -X PUT 'https://127.0.0.1:9200/goods/_settings' -d '{"index":{"number_of_replicas":0}}'
```

## 三、动手 B：慢日志与 profile

### 第 1 步：给索引开慢日志

```bash
curl -k -s -u admin:'Lab-Pass-2026!' -H 'Content-Type: application/json' \
  -X PUT 'https://127.0.0.1:9200/goods/_settings' -d '
{"index":{"search":{"slowlog":{"threshold":{"query":{"warn":"100ms","info":"50ms"},"fetch":{"warn":"100ms"}}}}}}'
# 预期：acknowledged true
```

### 第 2 步：制造一条"烂查询"

```bash
curl -k -s -u admin:'Lab-Pass-2026!' -H 'Content-Type: application/json' \
  -X POST 'https://127.0.0.1:9200/goods/_search' -d '
{"size":100,"query":{"wildcard":{"title":"*杯*"}},"aggs":{"b":{"terms":{"field":"brand","size":100}}}}' | head -8
# 预期：能返回结果，但这是最差的查法（wildcard 前置通配 + 大聚合）
```

### 第 3 步：用 profile 看时间花在哪

```bash
curl -k -s -u admin:'Lab-Pass-2026!' -H 'Content-Type: application/json' \
  -X POST 'https://127.0.0.1:9200/goods/_search' -d '
{"profile":true,"query":{"match":{"title":"保温杯"}}}' | python3 -c "
import sys, json
d = json.load(sys.stdin)
sh = d['profile']['shards'][0]
q = sh['searches'][0]['query'][0]
print('query_type:', q['query_type'] if 'query_type' in q else q.get('type'))
print('time_in_nanos:', q.get('time_in_nanos'))
for c in q.get('children', [])[:3]:
    print('  child:', c.get('type'), c.get('time_in_nanos'))
" 2>/dev/null || echo "无 python 就直接看原始 JSON 里的 time_in_nanos"
# 预期：打印耗时与子查询耗时（判断是打分慢还是遍历慢）
```

| profile 里看到 | 结论 |
| --- | --- |
| `time_in_nanos` 很大但在少量文档 | 打分/脚本开销 |
| 子查询数量巨大 | 查询扇出太多（分片多） |
| `fetch` 阶段占比高 | 返回字段太多，加 `_source` 过滤 |

### 第 4 步：四条立刻见效的优化

| 优化 | 做法 |
| --- | --- |
| 少返回字段 | `"_source": ["title","price"]` |
| 过滤用 filter | `bool.filter` 替代 `must` |
| 避免前置通配 | 用 ngram 或 keyword 前缀查询 |
| 控制聚合规模 | `terms.size` 调小、加 `shard_size` 限制 |

```bash
curl -k -s -u admin:'Lab-Pass-2026!' -H 'Content-Type: application/json' \
  -X POST 'https://127.0.0.1:9200/goods/_search' -d '
{"_source":["title","price"],"size":2,"query":{"bool":{"filter":[{"term":{"brand":"水冰月"}}]}}}' | head -12
# 预期：返回精简字段，且 _score 为 0（纯过滤，不做相关性打分）
```

## 四、动手 C：多节点集群（选做）

### 第 1 步：Docker Compose 起三节点

```bash
mkdir -p ~/os-cluster && cd ~/os-cluster
cat > docker-compose.yml <<'EOF'
services:
  os01:
    image: opensearchproject/opensearch:2
    environment:
      - cluster.name=lab-cluster
      - node.name=os01
      - discovery.seed_hosts=os01,os02,os03
      - cluster.initial_master_nodes=os01,os02,os03
      - bootstrap.memory_lock=true
      - OPENSEARCH_JAVA_OPTS=-Xms512m -Xmx512m
      - OPENSEARCH_INITIAL_ADMIN_PASSWORD=Lab-Pass-2026!
      - DISABLE_SECURITY_PLUGIN=true
    ulimits: { memlock: { soft: -1, hard: -1 } }
    ports: ["9201:9200"]
  os02:
    image: opensearchproject/opensearch:2
    environment:
      - cluster.name=lab-cluster
      - node.name=os02
      - discovery.seed_hosts=os01,os02,os03
      - cluster.initial_master_nodes=os01,os02,os03
      - OPENSEARCH_JAVA_OPTS=-Xms512m -Xmx512m
      - DISABLE_SECURITY_PLUGIN=true
  os03:
    image: opensearchproject/opensearch:2
    environment:
      - cluster.name=lab-cluster
      - node.name=os03
      - discovery.seed_hosts=os01,os02,os03
      - cluster.initial_master_nodes=os01,os02,os03
      - OPENSEARCH_JAVA_OPTS=-Xms512m -Xmx512m
      - DISABLE_SECURITY_PLUGIN=true
EOF
docker compose up -d
sleep 60
curl -s http://127.0.0.1:9201/_cluster/health?pretty | head -8
# 预期：number_of_nodes 为 3，status 可能 yellow（副本还没分配完，等一会变 green）
```

### 第 2 步：验证副本真正分布（green 的含义）

```bash
curl -s http://127.0.0.1:9201/_cat/nodes?v
curl -s -X PUT 'http://127.0.0.1:9201/goods2' -H 'Content-Type: application/json' -d '
{"settings":{"number_of_shards":2,"number_of_replicas":1}}' > /dev/null
sleep 5
curl -s 'http://127.0.0.1:9201/_cat/shards/goods2?v'
# 预期：4 行（2 主 2 副本），主副本分布在不同节点上
```

### 第 3 步：kill 一个节点看副本顶上

```bash
docker stop os-cluster-os03-1 2>/dev/null || docker compose stop os03
sleep 30
curl -s http://127.0.0.1:9201/_cluster/health?pretty | grep -E 'status|number_of_nodes'
# 预期：number_of_nodes 为 2，status 仍为 green（副本自动提升为主）
```

**没 Docker 怎么做**：在同一台机器起 3 个进程，关键是三处不同——`node.name`、`http.port`、`path.data`，且 `discovery.seed_hosts` 与 `cluster.initial_master_nodes` 写全三个节点地址。内存紧张时把 `-Xms256m -Xmx256m` 写进 `jvm.options`。

| 参数 | 三节点必须一致 | 必须不同 |
| --- | --- | --- |
| `cluster.name` | ✓ | |
| `node.name` | | ✓ |
| `network.host` | ✓ | |
| `http.port` | | ✓ |
| `path.data` | | ✓ |

### 第 4 步：集群该看哪几个指标

| 指标 | 红线 |
| --- | --- |
| `cluster_health_status` | 长期 yellow 说明副本缺失 |
| `unassigned_shards` | > 0 且不下降 |
| `disk.percent` | > 85% 开始限制分配 |
| `search_rate` / `search_latency` | 延迟随数据量线性涨说明索引设计有问题 |
| `thread_pool.search.queue` | 持续 > 0 说明打满 |

```bash
curl -k -s -u admin:'Lab-Pass-2026!' 'https://127.0.0.1:9200/_nodes/stats/thread_pool?pretty' | grep -A3 '"search"' | head -8
# 预期：能看到 queue / rejected，rejected 非 0 就是打满了
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 一直 yellow | 副本无处分配 | `_cat/shards` + `allocation/explain` |
| 索引变只读 | 磁盘水位 flood_stage | `_cat/allocation` |
| 写入变慢 | refresh 太频繁 | `refresh_interval` |
| 查询忽快忽慢 | merge 抢 IO | `_cat/segments`、节点 IO |
| 聚合超时 | `terms` 桶太多 | 限 `size`、加 filter |
| rejected 增长 | 线程池队列满 | 降并发 / 加节点 |

## 六、五个坑

1. **单节点非要 green**
   现象：反复调副本，浪费半天。
   怎么避免：单节点把副本设 0。

2. **磁盘 90% 还继续写**
   现象：索引变只读，写入全挂。
   怎么避免：监控水位 + 定期清理旧索引。

3. **分片数按"以后会大"拍 20**
   现象：小索引一堆分片，查询扇出爆炸。
   怎么避免：按当前数据量估，宁可后续 split。

4. **把 `refresh_interval` 全局设成 `-1`**
   现象：数据"永远搜不到"。
   怎么避免：只在批量导入期间临时设。

5. **不看 profile 就盲目加机器**
   现象：钱花了还是慢。
   怎么避免：先定位是查询、聚合还是取数慢。

## 七、本章要点与练习

**要点**

- 主分片定死、副本可调；单节点设副本 0 才是 green；
- 未分配分片先看 `allocation/explain`，别猜；
- 磁盘水位会把索引打成只读；
- refresh 是"可见性"旋钮，不是越快越好；
- 慢查询分 query/fetch 两层，profile 定位到具体子句。

**练习**

1. 用 `_cat/shards` 记录 `goods` 在副本 0 与 1 时的行数与 state。
2. 把 `refresh_interval` 设成 `30s`，连续写入 100 条，观察何时能搜到。
3. 用 `profile` 对比 `match` 与 `wildcard *x*` 的 `time_in_nanos`。
4. 在 compose 集群里 kill 一个节点，记录 `_cat/shards` 的变化过程。
5. 用 `_cat/allocation` 找到磁盘占用最高的节点，写三条清理策略。
