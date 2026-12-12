---
title: 搜索引擎是什么：倒排索引、近实时与分片（手把手）
module: 进阶篇
summary: 从"用 LIKE '%关键词%' 查商品，10 万条就超时"讲起，先讲清倒排索引为什么能秒查、segment 不可变意味着什么、refresh 与 translog 各管什么，再动手装 OpenSearch、建索引与 mapping、演示"写完立刻搜不到"并用 refresh 解释，最后验证分片与 from/size 的深分页上限。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**，搜索引擎对系统参数有硬要求（`vm.max_map_count`），装法差异也大：

| 系统 | 推荐装法 | 版本 | 备注 |
| --- | --- | --- | --- |
| Ubuntu 22.04 / 24.04 / Debian 12 | 官方 apt 源装 OpenSearch | 2.x | 需先导入 GPG key |
| Rocky 9 / Alma 9 | 官方 yum 源装 OpenSearch | 2.x | 需先加 repo 文件 |
| CentOS 7 | **不建议原生装**（glibc 旧、systemd 旧） | — | 用 Docker |
| 任意系统 + Docker | `docker run -d -p 9200:9200 -e discovery.type=single-node -e OPENSEARCH_INITIAL_ADMIN_PASSWORD=... opensearchproject/opensearch:2` | 2.x | **最省事** |
| 想用 Elasticsearch | Docker `elasticsearch:8.13.0` + `xpack.security.enabled=false` | 8.x | 命令与本文 95% 通用 |

**没有 Docker 也能做**：下面给原生 apt/yum 的完整步骤；Docker 只是绕开系统依赖。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 2GB 内存（建议 4GB） | JVM 堆默认吃 1G |
| 端口 9200 | HTTP API |
| root/sudo | 改内核参数 |

### 第 0 步：先把内核参数改对（所有系统都要做）

```bash
sudo sysctl -w vm.max_map_count=262144
echo 'vm.max_map_count=262144' | sudo tee /etc/sysctl.d/99-opensearch.conf
sysctl vm.max_map_count
# 预期：vm.max_map_count = 262144
```

**不改的后果**：启动报 `max virtual memory areas vm.max_map_count [65530] is too low`，服务直接退出。

```bash
free -h | head -2
df -h /var | tail -1
# 预期：内存 ≥ 2G，磁盘留 ≥ 5G（搜索引擎吃磁盘）
```

## 一、先弄懂：为什么 LIKE 不行，倒排为什么行

### LIKE 的代价

```text
SELECT * FROM goods WHERE title LIKE '%保温杯%';
```

| 问题 | 说明 |
| --- | --- |
| 无法用索引 | 前置 `%` 让 B+ 树失效，只能全表扫 |
| 不能分词 | "不锈钢保温杯" 与 "保温杯 不锈钢" 匹配不上 |
| 没有相关性 | 命中的排不出"谁更相关" |

### 倒排索引

```text
文档1：不锈钢保温杯 → 词：不锈钢、保温杯
文档2：保温杯 500ml  → 词：保温杯、500ml

倒排表：
  不锈钢 → [1]
  保温杯 → [1, 2]
  500ml  → [2]
```

查询"保温杯"直接拿到 `[1,2]`，与文档总数无关。

### 近实时的真相

| 概念 | 作用 |
| --- | --- |
| segment | 不可变的索引片段，写入先落内存 buffer |
| refresh（默认 1s） | buffer → 新 segment 并打开搜索，**这之后才能搜到** |
| translog | 每次写先落盘，用于崩溃恢复（保证不丢） |
| flush | segment 落盘 + 清 translog |
| merge | 合并小 segment，删除的文档此时才真正消失 |

**两句话记住**：`refresh` 决定"能不能搜到"，`translog` 决定"会不会丢"。

## 二、动手 A：装起来并确认健康

### 第 1 步：按发行版安装

**Ubuntu / Debian（官方源）**

```bash
sudo apt install -y curl gnupg lsb-release
curl -fsSL https://artifacts.opensearch.org/publickeys/opensearch.pgp | sudo gpg --dearmor -o /usr/share/keyrings/opensearch-keyring
echo "deb [signed-by=/usr/share/keyrings/opensearch-keyring] https://artifacts.opensearch.org/releases/bundle/opensearch/2.x/apt stable main" | sudo tee /etc/apt/sources.list.d/opensearch-2.x.list
sudo apt update
sudo apt install -y opensearch
sudo systemctl enable --now opensearch
systemctl is-active opensearch
# 预期：active
```

**Rocky / Alma**

```bash
sudo tee /etc/yum.repos.d/opensearch-2.x.repo > /dev/null <<'EOF'
[opensearch-2.x]
name=OpenSearch 2.x
baseurl=https://artifacts.opensearch.org/releases/bundle/opensearch/2.x/yum
enabled=1
gpgcheck=1
gpgkey=https://artifacts.opensearch.org/publickeys/opensearch.pgp
EOF
sudo dnf install -y opensearch
sudo systemctl enable --now opensearch
systemctl is-active opensearch
# 预期：active
```

**Docker 路线**

```bash
docker run -d --name os01 -p 9200:9200 -p 9600:9600 \
  -e discovery.type=single-node \
  -e OPENSEARCH_INITIAL_ADMIN_PASSWORD='Lab-Pass-2026!' \
  opensearchproject/opensearch:2
sleep 40
docker logs --tail 5 os01
# 预期：出现 "Node 'os01' initialized"
```

### 第 2 步：连通性验证

```bash
curl -k -s https://127.0.0.1:9200 | head -12
# 预期：JSON 里含 cluster_name、version.number（2.x）、tagline
```

```bash
curl -k -s -u admin:'Lab-Pass-2026!' https://127.0.0.1:9200/_cluster/health?pretty
# 预期：status 为 green 或 yellow（单节点单副本时 yellow 属正常）
```

| 报错 | 原因 | 处置 |
| --- | --- | --- |
| `Connection refused` | 服务未起 | `journalctl -u opensearch -n 50` |
| 证书错误 | 自签证书 | 加 `-k`（实验环境） |
| 401 | 开了安全插件 | 用 `-u admin:密码` |
| 启动即退 | `max_map_count` 太低 | 回到第 0 步 |

### 第 3 步：测试中文分词（默认分词器切单字）

```bash
curl -k -s -u admin:'Lab-Pass-2026!' -H 'Content-Type: application/json' \
  -X POST https://127.0.0.1:9200/_analyze -d '
{"analyzer":"standard","text":"不锈钢保温杯"}' | head -30
# 预期：token 被切成单个汉字（不、锈、钢、保、温、杯）——说明默认分词不适合中文
```

**要中文分词得装 IK 插件**（独立步骤，版本必须与引擎严格对应）：

```bash
# 示例（OpenSearch 2.x，在插件目录解压）
# /usr/share/opensearch/bin/opensearch-plugin install https://github.com/.../analysis-ik-2.x.zip
echo "IK 插件需与 2.x 主版本匹配，装完重启并建索引时指定 analyzer: ik_max_word"
# 预期：打印说明（本章后续用 standard 分词，不影响原理实验）
```

## 三、动手 B：建索引、写文档、验证"近实时"

### 第 1 步：建一个显式 mapping 的索引

```bash
curl -k -s -u admin:'Lab-Pass-2026!' -H 'Content-Type: application/json' \
  -X PUT https://127.0.0.1:9200/goods -d '
{
  "settings": { "number_of_shards": 2, "number_of_replicas": 1 },
  "mappings": {
    "properties": {
      "title":   { "type": "text" },
      "brand":   { "type": "keyword" },
      "price":   { "type": "double" },
      "created": { "type": "date" }
    }
  }
}'
# 预期：{"acknowledged":true,"shards_acknowledged":true,"index":"goods"}
```

| 类型 | 用途 | 例子 |
| --- | --- | --- |
| `text` | 要分词的全文 | 标题、描述 |
| `keyword` | 精确匹配/聚合/排序 | 品牌、状态、ID |
| `double/long` | 数值范围 | 价格、库存 |
| `date` | 时间范围 | 创建时间 |

### 第 2 步：写入后立刻搜（会搜不到）

```bash
curl -k -s -u admin:'Lab-Pass-2026!' -H 'Content-Type: application/json' \
  -X POST 'https://127.0.0.1:9200/goods/_doc/1?refresh=false' -d '
{"title":"不锈钢保温杯 500ml","brand":"水冰月","price":89.5,"created":"2026-12-12T10:00:00Z"}'
# 预期：result 为 created

curl -k -s -u admin:'Lab-Pass-2026!' 'https://127.0.0.1:9200/goods/_count' 
# 预期：count 可能为 0 —— 这就是"写完却搜不到"
```

### 第 3 步：等 1 秒（refresh 周期）或强制 refresh

```bash
sleep 1.2
curl -k -s -u admin:'Lab-Pass-2026!' 'https://127.0.0.1:9200/goods/_count'
# 预期：count 为 1（refresh 之后可见）

curl -k -s -u admin:'Lab-Pass-2026!' -X POST 'https://127.0.0.1:9200/goods/_refresh'
curl -k -s -u admin:'Lab-Pass-2026!' 'https://127.0.0.1:9200/goods/_count?refresh=true'
# 预期：refresh 成功；带 refresh=true 的查询强制立即可见
```

| 写法 | 语义 |
| --- | --- |
| 默认 | 1 秒内可见 |
| `?refresh=true` | 写完立即刷新（**性能差，慎用**） |
| `?refresh=wait_for` | 等到下次刷新再返回 |

### 第 4 步：检索与相关性排序

```bash
curl -k -s -u admin:'Lab-Pass-2026!' -H 'Content-Type: application/json' \
  -X POST 'https://127.0.0.1:9200/goods/_search?refresh=true' -d '
{"query":{"match":{"title":"保温杯"}},"size":3}' | head -30
# 预期：hits.total.value 为 1，_score 大于 0

curl -k -s -u admin:'Lab-Pass-2026!' -H 'Content-Type: application/json' \
  -X POST 'https://127.0.0.1:9200/goods/_search' -d '
{"query":{"bool":{"must":[{"match":{"title":"保温杯"}}],"filter":[{"range":{"price":{"lte":100}}}]}}}' | head -20
# 预期：filter 不参与打分（_score 为 0），但能过滤
```

**must 与 filter 的区别**：`must` 参与打分（慢），`filter` 只判断是/否（可缓存，快）。能用 filter 就别用 must。

```bash
curl -k -s -u admin:'Lab-Pass-2026!' -H 'Content-Type: application/json' \
  -X POST 'https://127.0.0.1:9200/goods/_search' -d '
{"query":{"term":{"brand":"水冰月"}}}' | head -12
# 预期：term 精确匹配 keyword 字段能命中；用 term 查 text 字段常查不到（分词后对不上）
```

## 四、动手 C：分片、深分页与写入调优

### 第 1 步：看分片怎么分布

```bash
curl -k -s -u admin:'Lab-Pass-2026!' 'https://127.0.0.1:9200/_cat/shards/goods?v'
# 预期：2 个主分片 + 2 个副本（单节点时副本 unassigned → 集群 yellow）
```

| 概念 | 说明 |
| --- | --- |
| 主分片 | 数据真正切几份，**建索引时定死，不能改** |
| 副本 | 每份的拷贝，可随时调整 |
| 分片过多 | 元数据开销大、查询变慢 |
| 经验值 | 单分片 10–50GB，节点数 × 每节点分片数 ≤ 千级 |

### 第 2 步：验证深分页上限

```bash
curl -k -s -u admin:'Lab-Pass-2026!' -H 'Content-Type: application/json' \
  -X POST 'https://127.0.0.1:9200/goods/_search' -d '{"from":10000,"size":10}' | head -12
# 预期：报错 Result window is too large（from+size 默认上限 10000）
```

| 需求 | 做法 |
| --- | --- |
| 前 100 页 | `from/size` |
| 深翻页/导出 | `search_after` + 排序字段 |
| 全量遍历 | `scroll`（适合离线） |
| 跳页到第 5000 页 | 换设计（不要真给用户这个入口） |

```bash
curl -k -s -u admin:'Lab-Pass-2026!' -H 'Content-Type: application/json' \
  -X POST 'https://127.0.0.1:9200/goods/_search' -d '
{"size":2,"sort":[{"created":"asc"},{"_id":"asc"}],"search_after":["2026-12-12T10:00:00Z","1"]}' | head -16
# 预期：正常返回（search_after 不受 10000 限制）
```

### 第 3 步：批量写入与刷新策略

```bash
curl -k -s -u admin:'Lab-Pass-2026!' -H 'Content-Type: application/x-ndjson' \
  -X POST 'https://127.0.0.1:9200/goods/_bulk?refresh=false' --data-binary '
{"index":{"_id":"2"}}
{"title":"保温杯 750ml 大容量","brand":"水野亚美","price":129,"created":"2026-12-11T09:00:00Z"}
{"index":{"_id":"3"}}
{"title":"玻璃水杯 300ml","brand":"火野丽","price":29,"created":"2026-12-10T09:00:00Z"}
' | head -8
# 预期：items 里两条 status 为 201

sleep 1.2
curl -k -s -u admin:'Lab-Pass-2026!' 'https://127.0.0.1:9200/goods/_count'
# 预期：count 为 3
```

| 调优项 | 建议 |
| --- | --- |
| 批量大小 | 每批 500–5000 条 或 5–15MB |
| 刷盘间隔 | 大批导入时 `refresh_interval: -1`，导完再改回 `1s` |
| 副本 | 导入期间设 0，完成后再设回 1 |
| 字段 | 不需要检索的别设 `text`，用 `keyword` 或 `enabled:false` |

### 第 4 步：删除与"删除为什么不立刻释放空间"

```bash
curl -k -s -u admin:'Lab-Pass-2026!' -X DELETE 'https://127.0.0.1:9200/goods/_doc/3'
curl -k -s -u admin:'Lab-Pass-2026!' 'https://127.0.0.1:9200/goods/_count'
# 预期：deleted；count 变 2（逻辑删除）

curl -k -s -u admin:'Lab-Pass-2026!' -X POST 'https://127.0.0.1:9200/goods/_forcemerge?only_expunge_deletes=true'
# 预期：merge 后磁盘空间才真正回收
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 写完立刻搜不到 | 还没 refresh | 加 `refresh=true` 验证 |
| 重启后数据没了 | translog 目录被清/盘满 | 检查 `path.data` 与磁盘 |
| 中文搜不到 | 默认分词切单字 | 装 IK / 换分词器 |
| `term` 查 text 查不到 | text 被分词 | 对 keyword 用 term |
| 集群 yellow | 副本未分配（单节点） | 正常；多节点查副本 |
| 集群 red | 有主分片未分配 | `_cat/shards` 看 UNASSIGNED |
| 深分页报错 | from+size > 10000 | `search_after` |
| 磁盘不降 | 逻辑删除未 merge | `_forcemerge` |

## 六、五个坑

1. **用 `text` 存 ID/品牌又用 `term` 查**
   现象：明明有数据查不到。
   怎么避免：精确字段用 `keyword`。

2. **把 refresh 设成 `true` 图"实时"**
   现象：写入吞吐掉一个量级。
   怎么避免：接受 1 秒延迟，或写后 `wait_for`。

3. **分片数拍脑袋设 32**
   现象：小数据量索引一堆分片，查询更慢。
   怎么避免：按数据量估，10–50GB/分片。

4. **用搜索引擎当主库**
   现象：数据丢了找不回、事务不支持。
   怎么避免：DB 为主，搜索引擎是从库。

5. **不设 mapping 靠动态推断**
   现象：`price` 变成 text，范围查询失效。
   怎么避免：建索引时就写显式 mapping。

## 七、本章要点与练习

**要点**

- 倒排索引让检索与文档总量解耦，LIKE 做不到；
- segment 不可变：refresh 管可见性，translog 管不丢；
- `text` 分词、`keyword` 精确，选错类型就查不到；
- `filter` 比 `must` 快，能过滤就别打分；
- 主分片建索引时定死，深分页用 `search_after`。

**练习**

1. 用 `_analyze` 对比 `standard` 与 `ik_max_word`（装了插件的话）对"不锈钢保温杯"的分词结果。
2. 把 `refresh_interval` 改成 `-1`，批量写入 100 条，再手动 `_refresh`，比较耗时。
3. 对同一查询分别用 `term` 与 `match` 查 `title`，解释结果差异。
4. 建一个 1 主 0 副的索引，观察 `_cluster/health` 从 yellow 变 green。
5. 用 `search_after` 翻到第 3 页，写出完整请求体与排序条件。
