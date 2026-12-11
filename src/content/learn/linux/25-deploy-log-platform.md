---
title: 第 25 章 · 部署 OpenSearch 日志平台：从单机到能查（手把手）
module: 进阶篇
summary: 先改内核参数起一个单机 OpenSearch，再建索引模板、灌日志、写查询，最后配 Filebeat 采集与 ISM 自动清理，每步给预期与报错。
minutes: 100
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 机器要求

| 项目 | 最低 | 说明 |
| --- | --- | --- |
| 内存 | 4 GB | 2 GB 时 JVM 堆只能给 512 MB，查询容易 OOM |
| 磁盘 | 40 GB | 日志是只增不减的，必须配保留策略 |
| 端口 | 9200（HTTP）、9600（性能） | 5601 是 Dashboards，可选 |
| 内核参数 | `vm.max_map_count ≥ 262144` | 不改起不来 |

```bash
free -h
df -h /
sysctl vm.max_map_count
# 预期：内存 ≥ 3.7Gi，根分区 ≥ 40G
```

### 放大内核参数（必须做）

```bash
sudo sysctl -w vm.max_map_count=262144
echo 'vm.max_map_count=262144' | sudo tee /etc/sysctl.d/99-opensearch.conf
sudo sysctl --system
sysctl vm.max_map_count
# 预期：vm.max_map_count = 262144
```

**不改会怎样**：容器启动后日志里刷 `max virtual memory areas vm.max_map_count [65530] is too low`，节点直接退出。

### 用 Docker 起（本章路线）

```bash
docker version
docker run --rm hello-world
# 预期：Hello from Docker!
```

没装 Docker：Ubuntu `apt install -y docker.io`；Rocky `dnf install -y docker-ce`，然后 `systemctl enable --now docker`。

- **前置章节**：[第 6 章](/wild-think/learn/linux/06-package-management/)、[第 13 章](/wild-think/learn/linux/13-deploy-web/)（端口与反向代理）。
- **说明**：实验关掉安全插件图省事，**生产必须开 TLS 与账号**，本章末尾会说明差异。

## 一、先弄懂：日志平台的三段链路

```
产生日志(应用/系统) → 采集(Filebeat) → 存储与检索(OpenSearch) → 展示(Dashboards)
```

### 为什么不用 `grep` 查日志

- 日志分散在 20 台机器，`ssh` 一台台 grep 不现实；
- 需要按时间范围、服务名、关键字组合过滤；
- 需要保留 7–30 天给事后复盘。

OpenSearch 是 Elasticsearch 7.10 的分支（Apache 2.0 许可），API 与 ES 7 基本兼容。

### 三个核心概念

| 概念 | 类比 | 说明 |
| --- | --- | --- |
| index（索引） | 一张表 | 日志一般按天分索引：`log-app-2026.12.11` |
| mapping（映射） | 表结构 | 字段类型，日志常用 `keyword`（精确）与 `text`（分词） |
| shard / replica | 分片/副本 | 单机只能 1 分片 0 副本，副本要等第二个节点 |

### 索引模板与 ISM

- **index template**：新索引自动套用分片数、副本数、mapping，不用每天手建；
- **ISM（Index State Management）**：按天数自动 hot → warm → delete，防止磁盘被写满。

**没有 ISM 的日志平台一定会磁盘满**，这不是"以后再说"的事。

## 二、动手 A：起单机 OpenSearch

### 第 1 步：启动容器

```bash
docker run -d --name opensearch \
  -p 9200:9200 -p 9600:9600 \
  -e discovery.type=single-node \
  -e DISABLE_SECURITY_PLUGIN=true \
  -e OPENSEARCH_JAVA_OPTS="-Xms1g -Xmx1g" \
  -v /data/opensearch:/usr/share/opensearch/data \
  opensearchproject/opensearch:2.11.0

docker logs -f opensearch
# 预期：几十秒后出现 "o.o.n.Node : [opensearch] started"
#       以及 "[9200] published address ..."
```

`DISABLE_SECURITY_PLUGIN=true` 只用于实验；2.12+ 版本必须设 `OPENSEARCH_INITIAL_ADMIN_PASSWORD`，本章固定 2.11.0 避开这个变化。

### 第 2 步：健康检查

```bash
curl -sS http://127.0.0.1:9200 | head -20
# 预期：JSON 里有 "cluster_name"、"version" : { "number" : "2.11.0" ... }

curl -sS "http://127.0.0.1:9200/_cluster/health?pretty"
# 预期："status" : "green"（单节点、0 副本才是 green）
```

**出了错怎么办**：

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| 容器启动即退出 | `vm.max_map_count` 太小 | 回前置条件改内核参数 |
| `status: yellow` | 有副本分片但只有一个节点 | 模板里 `replicas: 0`，或加节点 |
| `curl: connection refused` | 还在启动 / 端口没映射 | `docker logs opensearch` 等到 started |
| 内存 OOM 被杀 | 堆给太大 | `-Xms1g -Xmx1g`，别超过物理内存一半 |

### 第 3 步：建索引模板

```bash
curl -sS -X PUT "http://127.0.0.1:9200/_index_template/logs-template" \
  -H 'Content-Type: application/json' -d '
{
  "index_patterns": ["log-*"],
  "template": {
    "settings": {
      "number_of_shards": 1,
      "number_of_replicas": 0,
      "refresh_interval": "5s"
    },
    "mappings": {
      "properties": {
        "@timestamp": {"type": "date"},
        "host":       {"type": "keyword"},
        "service":    {"type": "keyword"},
        "level":      {"type": "keyword"},
        "message":    {"type": "text"}
      }
    }
  }
}'
# 预期：{"acknowledged":true}
```

**`keyword` 与 `text` 的区别**：`keyword` 精确匹配、可聚合；`text` 会分词，适合全文搜索。日志里 `host`、`level` 必须是 `keyword`，否则 `terms` 聚合会报错。

### 第 4 步：灌几条日志并查询

```bash
curl -sS -X POST "http://127.0.0.1:9200/log-app-2026.12.11/_bulk?refresh=true" \
  -H 'Content-Type: application/x-ndjson' --data-binary $'
{"index":{}}
{"@timestamp":"2026-12-11T10:00:01Z","host":"web-01","service":"nginx","level":"INFO","message":"GET /index.html 200"}
{"index":{}}
{"@timestamp":"2026-12-11T10:00:05Z","host":"web-01","service":"nginx","level":"ERROR","message":"upstream timed out"}
{"index":{}}
{"@timestamp":"2026-12-11T10:00:09Z","host":"db-01","service":"mysql","level":"ERROR","message":"deadlock found"}
'
# 预期：{"took":..,"errors":false,...}
```

查询：

```bash
curl -sS "http://127.0.0.1:9200/log-app-2026.12.11/_search?pretty" -H 'Content-Type: application/json' -d '
{
  "size": 10,
  "query": {"bool": {"must": [
    {"match": {"message": "deadlock"}},
    {"term": {"level": "ERROR"}}
  ]}},
  "sort": [{"@timestamp": "desc"}]
}'
# 预期：hits.total.value = 1，_source 里是 db-01 那条
```

聚合（按主机数错误数）：

```bash
curl -sS "http://127.0.0.1:9200/log-app-2026.12.11/_search?pretty" -H 'Content-Type: application/json' -d '
{
  "size": 0,
  "query": {"term": {"level": "ERROR"}},
  "aggs": {"by_host": {"terms": {"field": "host"}}}
}'
# 预期：buckets 里 web-01:1、db-01:1
```

## 三、动手 B：Filebeat 采集与 ISM 清理

### 第 1 步：装 Filebeat 并指到 OpenSearch

```bash
# Ubuntu / Debian
curl -fsSL https://artifacts.elastic.co/GPG-KEY-elasticsearch | sudo gpg --dearmor -o /usr/share/keyrings/elastic.gpg
echo "deb [signed-by=/usr/share/keyrings/elastic.gpg] https://artifacts.elastic.co/packages/8.x/apt stable main" \
  | sudo tee /etc/apt/sources.list.d/elastic-8.x.list
sudo apt update && sudo apt install -y filebeat

# Rocky / Alma
sudo rpm --import https://artifacts.elastic.co/GPG-KEY-elasticsearch
cat <<'EOF' | sudo tee /etc/yum.repos.d/elastic.repo
[elastic-8.x]
name=Elastic repository for 8.x packages
baseurl=https://artifacts.elastic.co/packages/8.x/yum
gpgcheck=1
gpgkey=https://artifacts.elastic.co/GPG-KEY-elasticsearch
enabled=1
EOF
sudo dnf install -y filebeat
```

改 `/etc/filebeat/filebeat.yml`：

```yaml
filebeat.inputs:
- type: filestream
  id: nginx-logs
  paths:
    - /var/log/nginx/*.log

output.elasticsearch:
  hosts: ["http://127.0.0.1:9200"]
  index: "log-nginx-%{+yyyy.MM.dd}"

setup.ilm.enabled: false
setup.template.name: "log-nginx"
setup.template.pattern: "log-nginx-*"
```

```bash
sudo filebeat test config
# 预期：Config OK

sudo filebeat test output
# 预期：elasticsearch: http://127.0.0.1:9200...  talk to server... OK

sudo systemctl enable --now filebeat
sudo systemctl status filebeat --no-pager | head -5
# 预期：active (running)
```

```bash
sleep 10
curl -sS "http://127.0.0.1:9200/_cat/indices/log-nginx-*?v"
# 预期：出现 log-nginx-2026.12.11 索引，docs.count 大于 0
```

**采集不到数据**：先确认 `paths` 里的文件真的有新写入（`tail -f`），再 `journalctl -u filebeat -n 50` 看报错。Filebeat 默认从文件末尾读，旧内容不会补采。

### 第 2 步：配 ISM 自动删除 7 天前索引

```bash
curl -sS -X PUT "http://127.0.0.1:9200/_plugins/_ism/policies/log-retention" \
  -H 'Content-Type: application/json' -d '
{
  "policy": {
    "description": "日志保留 7 天",
    "default_state": "hot",
    "states": [
      {
        "name": "hot",
        "actions": [],
        "transitions": [{"state_name": "delete", "conditions": {"min_index_age": "7d"}}]
      },
      {
        "name": "delete",
        "actions": [{"delete": {}}],
        "transitions": []
      }
    ],
    "ism_template": [{"index_patterns": ["log-*"], "priority": 100}]
  }
}'
# 预期：{"_id":"log-retention","_version":1,"result":"created"}
```

```bash
curl -sS "http://127.0.0.1:9200/_plugins/_ism/explain/log-app-2026.12.11?pretty"
# 预期：policy_id 为 log-retention，state 为 hot
```

**测试删除别等 7 天**：把 `min_index_age` 临时改成 `1m`，建一个 `log-test-000001` 索引，等两分钟看它是否消失，再改回来。

### 第 3 步：快照备份（可选但强烈建议）

```bash
# 允许快照写到容器内的备份目录
curl -sS -X PUT "http://127.0.0.1:9200/_snapshot/backup" \
  -H 'Content-Type: application/json' -d '
{"type":"fs","settings":{"location":"/usr/share/opensearch/backup","compress":true}}'
# 预期：{"acknowledged":true}

# 宿主机上确保目录存在且容器可写
mkdir -p /data/opensearch-backup
docker exec opensearch mkdir -p /usr/share/opensearch/backup

curl -sS -X PUT "http://127.0.0.1:9200/_snapshot/backup/snap-20261211?wait_for_completion=true"
# 预期：{"snapshot":{"snapshot":"snap-20261211","state":"SUCCESS",...}}
```

### 第 4 步：Dashboards（可选）

```bash
docker run -d --name opensearch-dashboards \
  -p 5601:5601 \
  -e 'OPENSEARCH_HOSTS=["http://<宿主机IP>:9200"]' \
  -e DISABLE_SECURITY_DASHBOARDS_PLUGIN=true \
  opensearchproject/opensearch-dashboards:2.11.0
# 浏览器打开 http://<IP>:5601，创建 index pattern: log-*
```

**容器访问宿主机**：Linux 用宿主机内网 IP 或 `--network host`，别写 `127.0.0.1`（那是容器自己）。

## 四、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 容器启动即退出 | `vm.max_map_count` 太小 | `docker logs opensearch` 里的 max_map_count 报错 |
| 集群 `yellow` | 单节点有副本 | 模板 `replicas: 0` |
| `curl` 9200 拒绝 | 没起完 / 端口未映射 | `docker ps`，等到 "started" |
| 写入报 `mapper_parsing_exception` | 字段类型冲突（同名字段先 text 后 keyword） | `GET 索引/_mapping` |
| 聚合报 `Fielddata is disabled` | 对 `text` 字段做聚合 | 改用 `keyword` 子字段 |
| Filebeat 无数据 | 路径错 / 权限 / 从末尾读 | `filebeat test config`、`journalctl -u filebeat` |
| 磁盘持续增长 | ISM 没配 / 策略没匹配 | `_plugins/_ism/explain/<index>` |
| 查询很慢 | 分片太少 / 一次拉太多 | 加 `size` 限制，按时间范围过滤 |

## 五、五个坑

1. **不改 `vm.max_map_count`**
   现象：容器起来几秒就退出，日志刷 "too low"。
   原因：OpenSearch 用 mmap 读索引，默认值不够。
   怎么避免：装之前就写进 `/etc/sysctl.d/`，重启也生效。

2. **日志索引无限增长**
   现象：几个月后磁盘 100%，集群 red。
   原因：只建索引不删。
   怎么避免：ISM 从第一天就配，按天分索引 + 7/30 天删除。

3. **所有字段都用 text**
   现象：按 `level` 聚合报错，按 `host` 精确查不到。
   原因：`text` 会分词，不适合精确匹配与聚合。
   怎么避免：`host/service/level` 用 `keyword`，`message` 用 `text`。

4. **单节点还设副本**
   现象：集群一直 yellow，以为坏了。
   原因：副本分片没地方放。
   怎么避免：单节点模板 `replicas: 0`；上生产再加节点并调回 1。

5. **生产照抄 `DISABLE_SECURITY_PLUGIN`**
   现象：9200 裸奔在公网，任何人可读可删。
   原因：实验配置带进了生产。
   怎么避免：生产开 TLS + 账号 + 安全组白名单，最少也要绑内网。

## 六、本章要点与练习

**要点**

- 链路：采集 → 存储检索 → 展示；
- 先改 `vm.max_map_count`，否则容器起不来；
- 索引模板统一分片/mapping，`keyword` 与 `text` 别用错；
- ISM 是防磁盘满的必需品；
- 快照仓库要先在 `opensearch.yml` 里声明路径（或用 API 的 fs 类型 + 目录挂载）。

**练习**

1. 建一个 `log-test-000001` 索引，把 ISM 的 `min_index_age` 改成 `1m`，验证自动删除。
2. 用 `_cat/indices?v` 观察索引文档数与大小，估算每天 10 GB 日志需要多少磁盘。
3. 把 `message` 字段改成 `keyword`，观察全文搜索是否失效，再改回来。
4. 配 Filebeat 采集 `/var/log/syslog`（Ubuntu）或 `/var/log/messages`（Rocky），在 Dashboards 里做一张按 host 的错误数柱状图。
5. 做一次快照 → 删索引 → 从快照恢复，记录完整命令。
