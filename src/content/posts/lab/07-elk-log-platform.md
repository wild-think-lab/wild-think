---
title: 实验报告：ELK 日志平台搭建与检索实战
description: ELK 四组件分工，Filebeat 采 Nginx、grok 解析、索引模式与 KQL、写入观测和保留期。
date: 2022-11-17
tags: [ELK,日志,实验]
---

### 起因：日志散在各台机器，出问题要逐台翻文件

应用一多，Nginx 访问日志分散在各台主机上，定位"哪个接口变慢、哪些 IP 在报错"只能逐台 grep。把日志集中到 ELK，目标是搭建一条采集到检索的链路：采集端轻量转发，中间层解析字段，存储层建索引，界面层按时间与条件检索。本文只讲搭建与检索实战，不展开 mapping 调优与查询耗时分析，也不覆盖集群红黄绿运维；那两部分分别在查询调优实验和 ES 运维文章里。

### 四个组件的分工

链路自上而下：Filebeat 跑在应用机上，负责读取本地日志、轻量解析后转发；Logstash 做集中过滤，用 grok 把一行日志拆成结构化字段，处理类型转换与丢弃噪声；Elasticsearch 存储索引并提供检索；Kibana 建索引模式、写 KQL 并做时间直方图与聚合。单机实验可以把 ES、Logstash、Kibana 放一台，Filebeat 放应用机；ES 堆内存设成物理内存一半以内、不超过 31G，剩余留给文件系统缓存。

```bash
curl -s localhost:9200/_cluster/health | jq '.status'
curl -s localhost:9200/_cat/indices?v
```

`_cat/indices` 看索引是否创建、文档数与主分片；写入停滞先确认 Filebeat 到 Logstash、Logstash 到 ES 两段链路。

### Filebeat 采集 Nginx 日志

Filebeat 配置里指定日志路径、采集起始位置与转发输出。`paths` 用通配符覆盖访问日志，`json.keys_under_root` 只在日志本身是 JSON 时开；普通 Nginx 文本行交给 Logstash grok 拆分。`fields` 可补环境、服务名等静态标签，便于多服务汇总。

```yaml
# /etc/filebeat/filebeat.yml
filebeat.inputs:
- type: log
  enabled: true
  paths:
    - /var/log/nginx/*access*.log
  fields:
    service: web
    env: test
  fields_under_root: true

output.logstash:
  hosts: ["192.168.1.30:5044"]
```

启动后用 `filebeat test output` 验证连通，`filebeat test config` 校验配置语法；日志能读到但 ES 没新文档时，按 Filebeat、Logstash、ES 顺序逐段查。

Filebeat 自身有轻量内存队列与注册文件，记录已读偏移；调试阶段可临时把 sincedb 指到空位置从头读，正式环境不要每次清空偏移，否则日志重复入库。多台应用机统一配置模板，只在 `fields` 里区分主机与服务名；采集路径按日志滚动规则用通配符覆盖，新增日志文件不需要改采集端配置。

### Logstash grok 解析与 _grokparsefailure

grok 把消息里的 IP、时间、方法、路径、状态码、字节数、UA 拆成字段。最常见问题是打不上标签：事件带 `_grokparsefailure`，说明正则没匹配上整行。先拿一条真实日志在 Grok Debugger 里调通，再写进配置；时间字段用 date 插件转成 `@timestamp`，数值字段用 mutate 转成 float 或 integer，最后删掉原始 message 避免冗余。

```ruby
filter {
  grok {
    match => { "message" => '%{IPORHOST:client_ip} - - \[%{HTTPDATE:ts}\] "%{WORD:method} %{URIPATH:path}[^"]*" %{INT:status:int} %{INT:bytes:int}' }
  }
  date { match => ["ts", "dd/MMM/yyyy:HH:mm:ss Z"] target => "@timestamp" }
  mutate { convert => { "request_time" => "float" } remove_field => ["message", "ts"] }
}
```

排查 `_grokparsefailure`：对照真实日志格式核对空格、引号与字段顺序，特殊字符转义；grok 回溯开销大时给正则加锚点、减少不必要的 `%{DATA}`，避免 Logstash CPU 被正则吃满。

### Kibana 索引模式与 KQL 检索

Kibana 里先建 Data View（索引模式）匹配 `nginx-*`，时间字段选 `@timestamp`，否则时间范围过滤不生效。KQL 用字段名加值做过滤：状态码、路径、客户端 IP 可直接组合；范围比较用 `status >= 500`，字符串精确匹配加引号，多个条件用 `and` 连接。先按时间直方图看趋势，再按 path 聚合定位接口。

检索顺序建议固定：先圈时间范围，再过滤状态码或慢请求阈值，最后按路径、IP 聚合下钻；不要一上来全文关键词搜，既慢又容易命中噪声。字段在 Discover 表里可标记可过滤，路径、方法这类 keyword 字段能直接加过滤条件，UA 等 text 字段只适合文本匹配。拿到故障时间点后，再用同一时间窗去应用日志按 traceId 串联，日志平台负责定位入口与时间，不替代链路追踪。

```
status >= 500
request_time > 0.5
path: "/api/v1/orders" and status: 502 and client_ip: "203.0.113.5"
```

| 排查点 | 命令/界面操作 | 判定方式 |
| --- | --- | --- |
| 索引写入 | `_cat/indices?v` | 索引文档数随日志增长 |
| 解析失败 | 过滤 `_grokparsefailure` | 失败事件归零或定位格式差异 |
| 时间字段 | Data View 选 `@timestamp` | 直方图能按时间聚合 |
| 慢接口 | KQL 加 `request_time > 0.5` | 时间直方图定位拐点 |
| 错误链路 | 状态码加路径加 IP | 拿到时间窗去应用日志串联 |

### 保留期与写入观测

日志索引按天滚动，用 ILM 策略设置热阶段写入、到期删除；保留天数按合规与容量权衡，过期索引自动清理，避免磁盘到水位后索引转只读。日常用 `_cat/indices` 看文档量与大小，用 `_count` 对比采集日志行数；字段类型在建模板时定好，状态码用 integer 才能做范围查询，路径与方法用 keyword 做精确过滤聚合，UA 用 text 支持全文检索。

单机实验不追求副本与分片规模，一个主分片即可；上线前再按日志日增量估算分片大小与数量。采集端到中间层的队列要能扛住短暂峰值，避免 Logstash 卡顿直接反压 Filebeat；新接入一种日志格式时，先小流量验证 grok 与字段类型，再全量放开，防止脏字段污染既有索引。

### 搭建验证清单

实验收尾逐项确认：Filebeat 配置语法与输出连通正常；Logstash 无 grok 失败事件；ES 出现按天命名的 `nginx-*` 索引；Kibana 索引模式时间字段正确；三条典型 KQL（5xx 接口、慢请求拐点、单次故障链路）能返回结果；ILM 策略已绑定到模板或输出索引。出问题时先看链路哪一段断流，再看字段类型与解析标签，不要一上来调查询语法。

### 本章要点

- Filebeat 轻量采集转发，Logstash 过滤解析，ES 存储检索，Kibana 展示聚合，单机可合并部署。
- Filebeat 配置日志路径与静态标签，输出到 Logstash；用 test config 与 test output 先验证。
- grok 未匹配会打 `_grokparsefailure`，用真实日志在 Debugger 调通，date 转时间、mutate 转数值。
- Kibana 索引模式选对 `@timestamp`，KQL 支持范围、精确匹配与多条件组合。
- `_cat/indices` 与 `_count` 观测写入量，ILM 按天滚动并到期清理。
- 字段类型先于写入定好：keyword 过滤聚合、integer/float 范围计算、text 全文检索。
