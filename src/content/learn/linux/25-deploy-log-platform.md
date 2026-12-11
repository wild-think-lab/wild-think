---
title: 第 25 章 · 部署 OpenSearch 日志平台
module: 进阶篇
summary: 搭 OpenSearch 集群，配分片模板、Filebeat 采集与 ISM 保留备份。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **系统**：Rocky Linux 9 / Ubuntu 22.04 及以上，能 `sudo`
- **网络**：能访问软件源（内网源也行）
- **前置章节**：第 2 章（弄一台能随便折腾的机器）、第 6 章（软件包管理）

**两条路线，任选一条**：

- **路线 A（推荐，本章按这条写）**：裸机或虚拟机，用 `dnf`/`apt` 直接装服务，`systemctl` 管理。
- **路线 B（用容器练）**：先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker，用 `docker run` 起同样的服务。**注意：容器里没有 systemd**，凡是 `systemctl` 的步骤要改成 `docker run`/`docker restart`，本章会逐处标注。

> 不会 Docker 不影响学习：路线 A 是主线，路线 B 只是给已有 Docker 的人省事。

## 一、先弄懂它是什么

把日志平台想成一座档案室：采集器把各处送来的单据收齐整理，检索库存放卷宗，看板员按关键词翻查统计，档案室还要有门禁、存放期限和空间预算。OpenSearch 是 Elasticsearch 的开源分叉，承担日志的存储、索引与检索，Dashboards 是配套的可视化与查询界面，采集侧用 Filebeat 或 Data Prepper 把主机、容器的日志送进集群。本章讲 OpenSearch 与 Dashboards 的部署、初始管理员口令、集群发现配置、索引模板与生命周期、采集链路、鉴权证书，以及与 ELK 在许可上的差别。查询语法与面板搭建不是重点，重点是把集群跑稳、把日志按期限留存、把访问管住。

### 日志平台组成与角色

一条日志链路分三段：采集、存储检索、展示。Filebeat 轻量常驻在主机或节点，读日志文件、打标后发到集群；Data Prepper 功能更重，可做解析、过滤、路由与缓冲，适合复杂管道。OpenSearch 节点分主节点、数据节点、协调节点等角色，小集群可混部，规模上来后拆分。Dashboards 负责提交查询、画图表与告警。各段要对齐版本与连接地址：采集器发错端点、版本不兼容，表现为日志进不来或看板查不到。容量按日志量、保留天数与副本份数估算，不能只看单节点磁盘。

### 集群配置与发现

`opensearch.yml` 里 `network.host` 绑定监听地址，`discovery.seed_hosts` 列出可发现的初始节点，`cluster.initial_master_nodes` 用于首次引导选举。单节点用单节点模式起步，三节点集群要互相能连通端口，初始引导完成后移除固定的初始主节点列表。集群名、节点名在各节点配置一致；发现列表写漏节点，新节点加不进集群，脑裂风险也要靠法定票数配置控制。配置改完重启节点，先看节点是否加入同一集群、视图里是否齐全。

### 初始口令与鉴权证书

OpenSearch 默认开启安全插件，首次启动可用 `OPENSEARCH_INITIAL_ADMIN_PASSWORD` 设置管理员口令，口令要满足长度与复杂度要求。传输层与 HTTP 层用证书加密节点间通信与外部访问，自签证书要把信任链加到客户端与采集器。内置账号、角色与权限在 Dashboards 或 API 里管理，按最小权限给业务只读、给运维管理。证书过期、主机名不匹配是常见连接失败原因；口令与证书轮换要有记录，不能用默认口令长期对外暴露。

### 索引模板与生命周期

日志按天或按写入节奏生成索引，索引模板在索引创建前定义分片数、副本数、字段映射与设置，避免每个索引重复配置。生命周期策略（ISM）按天数或大小把索引滚动到热、温、冷阶段，到期删除或冻结，防止日志无限堆积写满磁盘。模板映射错类型，字段会被误当文本或日期，检索过滤失效。上线前先定好保留周期与分片副本规模；分片过多、副本过厚会放大写入与存储成本。

### 日志采集链路

Filebeat 配置日志路径、采集输入、多行合并、字段标顶与输出端点；多容器环境用容器采集器收集标准输出。Data Prepper 在采集与集群之间做解析、过滤、脱敏与缓冲，下游集群抖动时先扛住流量。采集器与集群之间要打通网络与证书信任，回执确认日志送达。采集侧要控制单行大小、多行日志拼接与重复采集；日志量大时分批送，避免打爆集群写入。采集上来的字段命名统一，下游模板与看板才对得上。

### 容量与 ELK 许可差异

OpenSearch 与 Elasticsearch 早期同源，查询与部署思路相近，但许可不同：OpenSearch 走 Apache 2.0 类宽松许可，后续版本的 Elasticsearch 采用更受限的服务端许可，商用与二次分发要核对各自条款。容量上，日志属于可重建数据，可按价值调整副本与保留期；核心检索与面板依赖集群稳定。选型与部署前确认许可合规，生产环境核对版本兼容与安全补丁。不要把两者客户端 API、插件名称直接混用，迁移时逐项验证。

## 二、动手：从单节点到三节点集群

1. 准备单节点并设置初始管理员口令：

单节点先验证组件能起来，再扩成集群；口令通过环境变量注入，不写进配置明文。

```bash
mkdir -p /var/lib/opensearch /var/log/opensearch
export OPENSEARCH_INITIAL_ADMIN_PASSWORD='Admin-Change-2026!'
# 预期：首次启动用该口令初始化 admin；不满足复杂度会初始化失败
```

```yaml
# opensearch.yml
cluster.name: log-cluster
node.name: node-1
network.host: 0.0.0.0
discovery.type: single-node
```

启动后先访问本机 9200 健康端点，再用 admin 登录 Dashboards 核对索引与节点视图。

2. 扩成三节点并对齐发现配置：

各节点集群名一致，发现列表互通，首次引导后清理初始主节点固定项。

```yaml
cluster.name: log-cluster
node.name: node-2
network.host: 0.0.0.0
discovery.seed_hosts: ["node-1", "node-2", "node-3"]
cluster.initial_master_nodes: ["node-1", "node-2", "node-3"]
```

```bash
# 各节点启动后查看集群健康与节点列表
curl -k -u admin 'https://node-1:9200/_cluster/health?pretty'
# 预期：status 为 green 或 yellow，节点数为 3；未加入先看发现列表与端口连通
```

节点起不来先查发现地址、防火墙与证书信任；法定票数配置避免分区时双主。

3. 配索引模板与生命周期策略：

先定映射与分片副本，再按天数滚动删除，控制磁盘占用。

```json
{
  "index_patterns": ["app-*"],
  "template": {
    "settings": { "number_of_shards": 3, "number_of_replicas": 1 },
    "mappings": { "properties": { "@timestamp": { "type": "date" } } }
  }
}
```

```bash
# ISM：热保留 7 天，之后删除；策略绑定到 app-* 索引
# 预期：到期索引自动滚动清理；磁盘增长与保留天数对应
```

模板只对新建索引生效，已存在的错误映射要重建索引；分片副本规模按日志量再调。

4. 接采集器，打通鉴权与采集字段：

Filebeat 指向集群端点，带证书与账号；多行日志按格式合并，字段名与模板对齐。

```yaml
filebeat.inputs:
- type: filestream
  paths: ["/var/log/app/*.log"]
output.opensearch:
  hosts: ["https://node-1:9200"]
  username: "beats_reader"
  ssl.verification_mode: certificate
```

```bash
filebeat test output
# 预期：端点、证书、账号通过；失败先看证书信任与权限角色
```

采集验证：写一条测试日志，在 Dashboards 按时间与字段查到；脱敏与过滤在 Prepper 或采集侧配置，敏感字段不进长期索引。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 集群健康 red 且有未分配分片 | 节点不足、磁盘满或分片无法分配 | _cluster/health 与 unassigned 分片原因 |
| 新节点加不进集群 | 发现列表漏节点或网络端口不通 | 核对 discovery.seed_hosts 与连通性，查节点日志 |
| Dashboards 登录被拒 | 初始口令未设、账号角色错或证书不匹配 | 核对 admin 口令、角色权限与证书信任 |
| 日志写不进集群 | 采集端点错、证书不被信任或账号无写权限 | filebeat test output，查安全插件拒绝日志 |
| 按日期字段过滤失效 | 模板映射把字段误配成文本 | 查索引模板 mapping，必要时重建索引 |
| 磁盘被日志写满 | 未配 ISM 过期删除，保留期过长 | 看索引年龄与 ISM 策略，调滚动与删除天数 |
| 节点间通信报错 | 传输证书过期或主机名不匹配 | 查证书有效期与 SAN，替换并重载信任链 |

## 四、五个坑

1. **用默认口令或开放裸端口**
   现象：管理端点可被匿名访问，日志与配置外泄。
   原因：初始口令未改，安全插件或网络访问控制未收紧。
   怎么避免：首启动设强口令，按角色分权，端点只对内网或受控代理开放。

2. **日志无限累积不配生命周期**
   现象：磁盘很快写满，集群拒绝写入，旧日志无法清理。
   原因：没建 ISM，索引按天增长且无过期策略。
   怎么避免：上线前定保留周期，配滚动与删除策略，监控磁盘水位。

3. **模板映射错类型**
   现象：时间、数值字段不能过滤或聚合，检索结果错乱。
   原因：字段在首次写入时被自动映射成文本。
   怎么避免：先建模板定义类型，新索引套用；错映射的旧索引重建。

4. **采集器与集群证书不互信**
   现象：Filebeat 或 Prepper 连不上集群，报证书链错误。
   原因：自签 CA 没加到采集器信任库，或证书主机名不符。
   怎么避免：统一分发 CA，核对 SAN 与端点域名，轮换时两端同步更新。

5. **把 ELK 与 OpenSearch 许可和插件直接混用**
   现象：插件装不上、接口报错，商用分发存在合规风险。
   原因：两者许可与插件体系已分叉，早期经验不能照搬。
   怎么避免：按所选产品核对许可条款，插件与客户端版本单独验证。

## 五、检查清单

1. [ ] 能说清采集、存储检索、展示三段的组件与职责
2. [ ] 会在 opensearch.yml 配 network.host 与 discovery 列表，单节点起步
3. [ ] 三节点集群节点齐全、健康状态正常，初始引导配置已清理
4. [ ] 用 OPENSEARCH_INITIAL_ADMIN_PASSWORD 设置强口令，按角色分权
5. [ ] 配置传输与 HTTP 证书，客户端与采集器信任链打通
6. [ ] 会写索引模板定义分片、副本与字段映射
7. [ ] 配 ISM 按天数滚动删除，日志保留周期与磁盘预算对齐
8. [ ] Filebeat 或 Prepper 采集路径、多行合并与字段标顶正确
9. [ ] 验证过测试日志能在 Dashboards 按字段检索到
10. [ ] 核对过 OpenSearch 与 ELK 的许可差异，插件版本兼容
